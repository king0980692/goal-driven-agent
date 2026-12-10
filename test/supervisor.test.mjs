import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createHc, LOCAL } from '../src/hc.mjs';
import { parseProbe } from '../src/machines.mjs';
import { testResults, normalizeObjective, parsePlan, renderPlan, validateTasks } from '../src/plan.mjs';
import { createWorkspaces } from '../src/herdr-workspace.mjs';
import { nextNudge, retryDelayMinutes, runError, settledReport, waitingReport } from '../src/pi-supervisor-extension.mjs';
import { BEST, scoreOfLine, createEngine, projectKeyOf, withEffort, INTEGRATION, withModel } from '../src/supervisor-engine.mjs';

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

// The stand-in worker does what the prompt asks unless the task description carries a MODE_ marker.
const agentScript = `#!/bin/sh
# The task text is the last argument; flags such as --model come before it.
for prompt; do :; done
id=$(printf '%s' "$prompt" | sed -n '1s/.*task \\([^:]*\\):.*/\\1/p')
branch=$(git rev-parse --abbrev-ref HEAD)
case "$prompt" in *MODE_SILENT*) exit 0 ;; esac
case "$prompt" in *MODE_SLOW*) sleep 3 ;; esac
case "$prompt" in *MODE_LONG*) sleep 6 ;; esac
case "$prompt" in *MODE_SHARED*) echo weights > "$PSV_SHARED/$id/model.bin"; echo done > "$id.txt" ;; *MODE_BIG*) head -c 2000000 /dev/zero > big.bin; echo done > "$id.txt" ;; *MODE_PARTIAL*) echo part > part.txt ;; *MODE_WRONG*) echo wrong > wrong.txt ;; *MODE_BLOCKED*) echo "no credentials" > BLOCKED.md; echo x > "$id.txt" ;; *) echo done > "$id.txt" ;; esac
case "$prompt" in *MODE_EXP_NEG*) mkdir -p experiments; printf '{"hypothesis":"h","outcome":"negative","baseline_metrics":{"acc":0.8},"metrics":{"acc":0.7},"reproduction_command":"sh run.sh","conclusion":"worse than the baseline"}' > "experiments/$id.json" ;; esac
case "$prompt" in *MODE_SCORE_*) printf '%s' "$prompt" | sed -n 's/.*MODE_SCORE_\\([0-9.]*\\).*/\\1/p' | head -1 > score.txt ;; esac
case "$prompt" in *MODE_DELIVER*) cp score.txt out.txt ;; esac
case "$prompt" in *MODE_NOSCORE*) rm -f score.txt ;; esac
case "$prompt" in *MODE_EXP_SAME*) mkdir -p experiments; printf '{"hypothesis":"h","outcome":"negative","metrics":{"acc":0.8},"reproduction_command":"sh run.sh","conclusion":"no change","same_score_reason":"the tuned setting chose no correction"}' > "experiments/$id.json" ;; esac
case "$prompt" in *MODE_EXP_BROKEN*) mkdir -p experiments; printf '{"outcome":"great"}' > "experiments/$id.json" ;; esac
git add -A
git -c user.name=worker -c user.email=worker@localhost commit -qm "work on $id"
case "$prompt" in *MODE_BLOCK*) sleep 30 ;; esac
case "$prompt" in *MODE_UNPUSHED*) exit 0 ;; esac
git push -q origin "HEAD:refs/heads/$branch"
`;

// Implements the hc surface the engine uses by running everything on this host.
function localHc() {
  const terminals = new Map();
  return {
    started: [],
    machines: async () => [],
    exec: (_machine, line) => new Promise(resolve => execFile('/bin/sh', ['-c', line], (error, stdout, stderr) =>
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }))),
    async start({ machine, name, cwd, argv }) {
      const address = `t${terminals.size + 1}`;
      // A terminal listed in quits stands for an agent that exits at once, before doing anything.
      if (this.quits?.has(address)) terminals.set(address, Promise.resolve());
      else {
        const child = spawn(argv[0], argv.slice(1), { cwd, stdio: 'ignore' });
        terminals.set(address, new Promise(resolve => child.on('exit', resolve)));
      }
      this.started.push({ machine, name, cwd, argv });
      return { address };
    },
    async wait(terminal) {
      if (!terminals.has(terminal)) throw Object.assign(new Error('no terminal'), { code: 'HC_ERROR' });
      await terminals.get(terminal);
      return { ended: true, reason: 'exit' };
    },
    quits: new Set(),
    async get(terminal) { return this.quits.has(terminal) ? { state: 'finished', exit_code: 2 } : { state: 'live' }; },
    screens: {},
    pressed: [],
    async read(terminal) { return this.screens[terminal]?.shift() ?? ''; },
    async keys(terminal, keys) { this.pressed.push([terminal, ...keys]); },
    kill: async () => {},
  };
}

function fixture(t, { machines, budgets, workspaces, minFreeGb, tiers, shared, maxFileMb, local: localMode, now, alert } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'psv-test-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'project');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  writeFileSync(join(repo, 'README.md'), 'fixture\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'initial');
  const agent = join(root, 'agent.sh');
  writeFileSync(agent, agentScript);
  chmodSync(agent, 0o755);
  const hc = localHc();
  const local = { name: LOCAL, usable: true, slots: 4, cpus: 8, agents: ['fake'], tags: ['macos', 'fake'] };
  const open = () => createEngine({
    repo, hc, workspaces, discover: async () => machines ?? [local], ...(now ? { now } : {}),
    config: { workRoot: join(root, 'work'), startupMs: 0, agents: { fake: [agent], other: [agent] }, prefer: ['fake', 'other'], budgets, minFreeGb, tiers, maxFileMb, local: localMode, ...(alert ? { alert } : {}),
      ...(shared ? { shared: { machine: LOCAL, root: join(root, 'shared') } } : {}) },
  });
  return { root, repo, hc, open };
}

const taskOf = (id, extra = {}) => ({ id, title: `Make ${id}`, description: `Create ${id}.txt`, verify: `test -f ${id}.txt`, ...extra });
const statusOf = (result, id) => result.tasks.find(row => row.id === id).status;

test('plan.md round-trips and rejects plans that cannot run', () => {
  const tasks = validateTasks([taskOf('T1', { needs: ['GPU'] }), taskOf('T2', { depends: ['T1'], agent: 'claude' })]);
  const text = renderPlan({ goal: 'Ship it', tasks: tasks.map(row => ({ ...row, status: 'pending' })) });
  const parsed = parsePlan(text);
  assert.equal(parsed.goal, 'Ship it');
  assert.deepEqual(validateTasks(parsed.tasks), tasks);
  assert.deepEqual(tasks[0].needs, ['gpu']);
  assert.throws(() => validateTasks([taskOf('A', { depends: ['B'] }), taskOf('B', { depends: ['A'] })]), /cycle/u);
  assert.throws(() => validateTasks([taskOf('A', { depends: ['missing'] })]), /unknown task/u);
  assert.throws(() => validateTasks([{ ...taskOf('A'), verify: '' }]), /Verify command/u);
  assert.throws(() => validateTasks([taskOf('A'), taskOf('A')]), /unique/u);
});

test('a verified task is merged into the integration branch and the user branch is untouched', async t => {
  const { repo, hc, open } = fixture(t);
  const engine = await open();
  const head = git(repo, 'rev-parse', 'main');
  await engine.writePlan({ goal: 'Two files', tasks: [taskOf('T1'), taskOf('T2', { depends: ['T1'] })] });

  const first = await engine.dispatch();
  assert.deepEqual(first.dispatched.map(row => row.taskId), ['T1'], 'T2 waits for its dependency');
  assert.match(hc.started[0].argv.at(-1), /acceptance command: test -f T1\.txt/u);
  await assert.rejects(engine.dispatch({ taskId: 'T2' }), { code: 'NOT_READY' });

  const collected = await engine.collect();
  assert.equal(collected.settled[0].outcome, 'done');
  assert.equal(statusOf(collected, 'T1'), 'done');
  await engine.dispatch();
  const done = await engine.collect();
  assert.equal(done.complete, true);

  assert.equal(git(repo, 'show', `${INTEGRATION}:T1.txt`), 'done');
  assert.equal(git(repo, 'show', `${INTEGRATION}:T2.txt`), 'done');
  assert.equal(git(repo, 'rev-parse', 'main'), head);
  assert.equal(git(repo, 'status', '--porcelain', '--untracked-files=all'), '?? plan.md');
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /### T2 — Make T2\n\n- 狀態: 完成/u);
});

test('a worker that reports nothing, the wrong thing, or a blocker does not complete its task', async t => {
  const { repo, open } = fixture(t, { budgets: { maxAttempts: 1 } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [
    taskOf('silent', { description: 'MODE_SILENT' }), taskOf('mistake', { description: 'MODE_WRONG' }),
    taskOf('blocked', { description: 'MODE_BLOCKED' }),
  ] });
  await engine.dispatch();
  const reasons = {};
  for (let round = 0; round < 3 && Object.keys(reasons).length < 3; round++) {
    for (const row of (await engine.collect()).settled) reasons[row.taskId] = row;
  }
  assert.match(reasons.silent.reason, /pushed no commits/u);
  assert.match(reasons.mistake.reason, /acceptance command exited 1/u);
  assert.match(reasons.blocked.reason, /blocked: no credentials/u);
  assert.ok(Object.values(reasons).every(row => row.outcome === 'failed' && row.taskStatus === 'failed'));
  assert.equal(git(repo, 'rev-parse', INTEGRATION), git(repo, 'rev-parse', 'main'), 'nothing unverified was merged');
});

test('failures are retried, then replanned, then the supervisor stops', async t => {
  const { open } = fixture(t, { budgets: { maxAttempts: 2, maxReplans: 1 } });
  const engine = await open();
  const bad = taskOf('T1', { description: 'MODE_WRONG' });
  await engine.writePlan({ goal: 'g', tasks: [bad] });
  const attempt = async () => { await engine.dispatch(); return (await engine.collect()).settled[0]; };

  assert.equal((await attempt()).taskStatus, 'pending', 'first failure leaves a retry');
  const second = await attempt();
  assert.equal(second.taskStatus, 'failed');
  assert.deepEqual((await engine.dispatch()).dispatched, [], 'a task without attempts left is not dispatched');

  const replanned = await engine.writePlan({ tasks: [bad] });
  assert.equal(replanned.budgets.replansUsed, 1);
  assert.equal(statusOf(replanned, 'T1'), 'pending');
  await attempt();
  await attempt();
  const stopped = await engine.writePlan({ tasks: [bad] });
  assert.match(stopped.stopped, /rewritten 1 times/u);
  await assert.rejects(engine.dispatch(), { code: 'STOPPED' });
  await assert.rejects(engine.writePlan({ tasks: [bad] }), { code: 'STOPPED' });

  const resumed = await engine.resume();
  assert.equal(resumed.stopped, undefined);
  assert.equal(statusOf(resumed, 'T1'), 'pending');
});

test('the dispatch budget stops new workers', async t => {
  const { open } = fixture(t, { budgets: { maxDispatches: 1 } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1'), taskOf('T2')] });
  const result = await engine.dispatch();
  assert.equal(result.dispatched.length, 1);
  assert.match(result.skipped[0].reason, /dispatch budget/u);
  await engine.collect();
  await assert.rejects(engine.dispatch(), { code: 'STOPPED' });
});

test('a hand edit made while collect waits on a worker is taken in, not overwritten', async t => {
  const { repo, open } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SLOW' })] });
  await engine.dispatch();
  const collecting = engine.collect({ waitSeconds: 30 });
  await new Promise(resolve => setTimeout(resolve, 500));
  writeFileSync(join(repo, 'plan.md'), readFileSync(join(repo, 'plan.md'), 'utf8') +
    '\n### T2 — Added by hand\n\n- 驗收: `test -f T2.txt`\n\nCreate T2.txt\n');
  await collecting;
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /### T2 — Added by hand/u);
  assert.deepEqual((await engine.status()).tasks.map(row => [row.id, row.status]), [['T1', 'done'], ['T2', 'pending']]);
});

test('until the baseline is accepted, only it and the tasks it depends on are dispatched', async t => {
  const { open } = fixture(t);
  const engine = await open();
  assert.throws(() => validateTasks([taskOf('A', { kind: 'baseline' }), taskOf('B', { kind: 'baseline' })]), /at most one baseline/u);
  const planned = await engine.writePlan({ goal: 'g', tasks: [
    taskOf('prep'), taskOf('base', { kind: 'baseline', depends: ['prep'] }), taskOf('free'), taskOf('tune', { depends: ['base'] })] });
  assert.match(planned.baseline, /not accepted yet/u);
  assert.deepEqual(planned.tasks.filter(row => row.ready).map(row => row.id), ['prep'], 'a task that depends on nothing still waits for the baseline');
  assert.match(readFileSync(join(engine.repo, 'plan.md'), 'utf8'), /- 類型: baseline/u);
  assert.deepEqual((await engine.dispatch()).dispatched.map(row => row.taskId), ['prep']);
  await engine.collect({ waitSeconds: 30 });
  await assert.rejects(engine.dispatch({ taskId: 'free' }), /waits for the baseline base/u);
  assert.deepEqual((await engine.dispatch()).dispatched.map(row => row.taskId), ['base']);
  const accepted = await engine.collect({ waitSeconds: 30 });
  assert.equal(accepted.baseline.taskId, 'base');
  assert.equal(accepted.baseline.commit, git(engine.repo, 'rev-parse', INTEGRATION));
  assert.deepEqual((await engine.dispatch()).dispatched.map(row => row.taskId).sort(), ['free', 'tune']);
  await engine.collect({ waitSeconds: 30 });
  // A later plan that names the accepted baseline again does not build it again.
  const again = await (await open()).writePlan({ tasks: [taskOf('prep'), taskOf('base', { kind: 'baseline', depends: ['prep'] }), taskOf('more', { depends: ['base'] })] });
  assert.equal(statusOf(again, 'base'), 'done');
  assert.deepEqual(again.tasks.filter(row => row.ready).map(row => row.id), ['more']);
});

test('a negative experiment is done, its evidence is on the trunk, its code is not, and only tasks needing its code wait', async t => {
  const { open, repo } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [
    taskOf('exp', { kind: 'experiment', description: 'Create exp.txt MODE_EXP_NEG' }),
    taskOf('compare', { depends: ['exp'], verify: 'test -f experiments/exp.json && test ! -f exp.txt && test -f compare.txt' }),
    taskOf('uses', { dependsMerged: ['exp'] })] });
  await engine.dispatch();
  const collected = await engine.collect({ waitSeconds: 30 });
  assert.deepEqual([collected.settled[0].outcome, collected.settled[0].experiment, collected.settled[0].integrated], ['done', 'negative', false]);
  assert.equal(statusOf(collected, 'exp'), 'done');
  const evidence = JSON.parse(git(repo, 'show', `${INTEGRATION}:experiments/exp.json`));
  assert.equal(evidence.outcome, 'negative');
  assert.equal(evidence.engine.integrated, false);
  assert.equal(evidence.engine.candidate_commit, git(repo, 'rev-parse', 'psv/candidates/exp'));
  assert.equal(git(repo, 'show', 'psv/candidates/exp:exp.txt'), 'done', 'the code is kept on its own branch');
  assert.throws(() => git(repo, 'show', `${INTEGRATION}:exp.txt`), 'the code is not on the trunk');
  assert.deepEqual(collected.tasks.filter(row => row.ready).map(row => row.id), ['compare']);
  assert.match(collected.tasks.find(row => row.id === 'uses').blocked, /finished without being merged/u);
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /- 結果: negative（程式未合併）/u);

  // After a restart the outcome is still known, and the task that needs only the evidence completes.
  const restarted = await open();
  assert.equal((await restarted.status()).tasks.find(row => row.id === 'exp').experiment, 'negative');
  await restarted.dispatch();
  assert.equal(statusOf(await restarted.collect({ waitSeconds: 30 }), 'compare'), 'done');
});

test('an experiment without valid evidence is a failed attempt, not a result', async t => {
  const { open, repo } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('none', { kind: 'experiment' }), taskOf('bad', { kind: 'experiment', description: 'Create bad.txt MODE_EXP_BROKEN' })] });
  await engine.dispatch();
  let settled = [];
  while (settled.length < 2) settled = [...settled, ...(await engine.collect({ waitSeconds: 30 })).settled];
  const reason = id => settled.find(row => row.taskId === id);
  assert.equal(reason('none').outcome, 'failed');
  assert.match(reason('none').reason, /experiments\/none\.json is missing/u);
  assert.match(reason('bad').reason, /"outcome" as one of positive, negative, inconclusive/u);
  assert.throws(() => git(repo, 'show', `${INTEGRATION}:experiments/bad.json`));
  await engine.dispatch();
  await engine.collect({ waitSeconds: 30 });
  await engine.collect({ waitSeconds: 30 });
});

test('the engine scores every merged result, merges experiments only when they improve, and keeps the best one', async t => {
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1 } });
  const engine = await open();
  const objective = { command: 'cat score.txt', metric: 'acc', direction: 'maximize', minImprovement: 0.01, regressionTolerance: 0.05, protocol: 'p1' };
  const one = async (id, extra) => {
    const planned = await engine.status();
    await engine.writePlan({ tasks: [...planned.tasks.map(({ id, title, verify, depends, kind }) => ({ id, title, verify, depends, kind, description: 'kept' })), taskOf(id, extra)] });
    await engine.dispatch({ taskId: id });
    return (await engine.collect({ waitSeconds: 30 })).settled[0];
  };
  await engine.writePlan({ goal: 'g', objective, tasks: [taskOf('early'), taskOf('base', { kind: 'baseline', depends: ['early'], description: 'Create base.txt MODE_SCORE_0.80' })] });
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /## 指標\n\n- 名稱: acc\n- 方向: maximize\n- 指令: `cat score.txt`\n- 協定: p1/u);
  assert.deepEqual(parsePlan(readFileSync(join(repo, 'plan.md'), 'utf8')).objective.command, 'cat score.txt');
  await engine.dispatch();
  assert.equal((await engine.collect({ waitSeconds: 30 })).settled[0].outcome, 'done', 'groundwork before the first score may leave the command failing');
  await engine.dispatch();
  const based = await engine.collect({ waitSeconds: 30 });
  assert.equal(based.settled[0].score, 0.8);
  assert.deepEqual([based.scores.baseline, based.scores.integration, based.scores.best.score], [0.8, 0.8, 0.8]);

  // The worker calls its result negative, but the engine measures an improvement: its code is merged.
  const better = await one('up', { kind: 'experiment', description: 'Create up.txt MODE_EXP_NEG MODE_SCORE_0.90' });
  assert.deepEqual([better.experiment, better.integrated, better.score], ['positive', true, 0.9]);
  const bestCommit = git(repo, 'rev-parse', INTEGRATION);
  assert.equal(git(repo, 'rev-parse', BEST), bestCommit);
  assert.equal(JSON.parse(git(repo, 'show', `${INTEGRATION}:experiments/up.json`)).engine.verified_score, 0.9);

  // Better than the baseline but not than the trunk by the minimum: evidence only, the best result stays.
  const close = await one('close', { kind: 'experiment', description: 'Create close.txt MODE_EXP_NEG MODE_SCORE_0.905' });
  assert.deepEqual([close.outcome, close.experiment, close.integrated], ['done', 'negative', false]);
  assert.equal(git(repo, 'show', `${INTEGRATION}:score.txt`), '0.90');
  assert.equal(JSON.parse(git(repo, 'show', `${INTEGRATION}:experiments/close.json`)).engine.integration_score, 0.9);

  // An ordinary task may lower the score within the tolerance: merged, the trunk's score follows, the best does not.
  const feature = await one('feature', { description: 'Create feature.txt MODE_SCORE_0.88' });
  assert.deepEqual([feature.outcome, feature.score], ['done', 0.88]);
  const broken = await one('broken', { description: 'Create broken.txt MODE_SCORE_0.50' });
  assert.match(broken.reason, /acc would go from 0\.88 to 0\.5, a regression beyond the allowed 0\.05/u);
  const unscored = await one('unscored', { description: 'Create unscored.txt MODE_NOSCORE' });
  assert.match(unscored.reason, /score command \(cat score\.txt\) exited/u);

  const after = await (await open()).status();
  assert.deepEqual([after.scores.baseline, after.scores.integration, after.scores.best.score, after.scores.best.taskId], [0.8, 0.88, 0.9, 'up']);
  assert.equal(after.scores.best.commit, bestCommit);
  assert.equal(git(repo, 'rev-parse', BEST), bestCommit, 'the best result is still reachable after a restart');
  assert.equal(git(repo, 'show', `${BEST}:score.txt`), '0.90');
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /> acc（越高越好，協定 p1）：psv\/integration 0\.88 · 最佳 0\.9（up，分支 psv\/best）/u);

  // Under a new protocol the old scores are not compared: an experiment cannot be shown to improve until there is a score.
  await engine.writePlan({ objective: { ...objective, protocol: 'p2' }, tasks: (await engine.status()).tasks.map(({ id, title, verify, depends, kind }) => ({ id, title, verify, depends, kind, description: 'kept' })) });
  assert.equal((await engine.status()).scores.note, 'no verified score yet under this protocol');
  assert.throws(() => normalizeObjective({ command: 'x', direction: 'up' }), /maximize or minimize/u);
});

test('the objective needs a real threshold, and a merge that changes the score must bring the regenerated deliverable', async t => {
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1 } });
  const engine = await open();
  const objective = { command: 'cat score.txt', direction: 'maximize', deliverable: 'out.txt' };
  const base = taskOf('base', { kind: 'baseline', description: 'Create base.txt MODE_SCORE_0.80 MODE_DELIVER' });
  await assert.rejects(engine.writePlan({ goal: 'g', objective, tasks: [base] }), /minImprovement greater than 0/u);
  await assert.rejects(engine.writePlan({ goal: 'g', objective: { ...objective, minImprovement: 0 }, tasks: [base] }), /minImprovement greater than 0/u);
  assert.throws(() => normalizeObjective({ ...objective, deliverable: '../out.txt' }), /inside the repository/u);
  await engine.writePlan({ goal: 'g', objective: { ...objective, minImprovement: 0.01 }, tasks: [base,
    taskOf('stale', { kind: 'experiment', depends: ['base'], description: 'Create stale.txt MODE_EXP_NEG MODE_SCORE_0.90' }),
    taskOf('noise', { kind: 'experiment', depends: ['base'], description: 'Create noise.txt MODE_EXP_NEG MODE_SCORE_0.805' })] });
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /- 最小改善: 0\.01\n- 成果: `out\.txt`/u);
  assert.equal(parsePlan(readFileSync(join(repo, 'plan.md'), 'utf8')).objective.deliverable, 'out.txt');
  await engine.dispatch();
  await engine.collect({ waitSeconds: 30 });
  const { dispatched } = await engine.dispatch();
  assert.equal(dispatched.length, 2);
  let settled = [];
  while (settled.length < 2) settled = [...settled, ...(await engine.collect({ waitSeconds: 30 })).settled];
  const of = id => settled.find(row => row.taskId === id);
  assert.match(of('stale').reason, /changed from 0\.8 to 0\.9, but out\.txt is the same as on the integration branch/u);
  assert.deepEqual([of('noise').outcome, of('noise').experiment, of('noise').integrated], ['done', 'negative', false], 'a gain inside the threshold is not merged, and needs no new deliverable');
  assert.equal(git(repo, 'show', `${INTEGRATION}:out.txt`), '0.80');

  const planned = (await engine.status()).tasks.map(({ id, title, verify, depends, kind }) => ({ id, title, verify, depends, kind, description: 'kept' }));
  await engine.writePlan({ tasks: [...planned.filter(row => row.id !== 'stale'), taskOf('fresh', { kind: 'experiment', depends: ['base'], description: 'Create fresh.txt MODE_EXP_NEG MODE_SCORE_0.90 MODE_DELIVER' })] });
  await engine.dispatch({ taskId: 'fresh' });
  const fresh = (await engine.collect({ waitSeconds: 30 })).settled[0];
  assert.deepEqual([fresh.experiment, fresh.integrated], ['positive', true]);
  assert.deepEqual([git(repo, 'show', `${BEST}:score.txt`), git(repo, 'show', `${BEST}:out.txt`)], ['0.90', '0.90'], 'the best commit holds the deliverable its code produces');
});

test('a new run in the same folder does not meet what an earlier run left on the machines', async t => {
  const { open, repo, root, hc } = fixture(t, { shared: true });
  const first = await open();
  await first.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SHARED' })] });
  await first.dispatch();
  assert.equal((await first.collect({ waitSeconds: 30 })).complete, true);
  assert.equal((await open()).projectKey, first.projectKey, 'the same run keeps its name across restarts');
  assert.ok(existsSync(join(root, 'shared', first.projectKey, 'T1', 'model.bin')));

  // The folder is started over without `reset`: the run's records and branches go, what it left elsewhere stays.
  rmSync(join(repo, '.pi-supervisor'), { recursive: true });
  rmSync(join(repo, 'plan.md'));
  for (const ref of git(repo, 'for-each-ref', '--format=%(refname)', 'refs/heads/psv/').split('\n')) git(repo, 'update-ref', '-d', ref);
  const second = await open();
  assert.notEqual(second.projectKey, first.projectKey);
  await second.writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  await second.dispatch();
  assert.equal((await second.collect({ waitSeconds: 30 })).complete, true);
  assert.ok(!existsSync(join(root, 'shared', second.projectKey, 'T1', 'model.bin')), 'the earlier run\'s results are not in the new shared folder');
  assert.ok(hc.started.at(-1).cwd.includes(second.projectKey));

  // A run recorded before keys carried the run ID keeps its old name.
  const statePath = join(repo, '.pi-supervisor', 'state.json');
  const { key, ...old } = JSON.parse(readFileSync(statePath, 'utf8'));
  writeFileSync(statePath, JSON.stringify(old));
  assert.equal((await open()).projectKey, projectKeyOf(repo));
});

test('work in flight survives a supervisor restart', async t => {
  const { repo, open } = fixture(t);
  await (await open()).writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  await (await open()).dispatch();
  const restarted = await open();
  assert.equal((await restarted.status()).running.length, 1);
  const collected = await restarted.collect();
  assert.equal(collected.complete, true);
  assert.equal(git(repo, 'show', `${INTEGRATION}:T1.txt`), 'done');
});

test('tasks go only to machines with the required traits, and remote machines need a shared remote', async t => {
  const machines = [
    { name: LOCAL, usable: true, slots: 1, cpus: 8, agents: ['fake'], tags: ['macos', 'fake'] },
    { name: 'gpu-box', usable: true, slots: 1, cpus: 32, agents: ['fake'], tags: ['linux', 'gpu', 'fake'] },
  ];
  const { open } = fixture(t, { machines });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('train', { needs: ['gpu'] }), taskOf('a'), taskOf('b')] });
  const result = await engine.dispatch();
  assert.deepEqual(result.dispatched.map(row => [row.taskId, row.machine]), [['a', LOCAL]]);
  const reasons = Object.fromEntries(result.skipped.map(row => [row.taskId, row.reason]));
  assert.match(reasons.train, /local: lacks gpu/u);
  assert.match(reasons.train, /gpu-box: the repository has no origin remote and this machine has no ssh address/u);
  assert.match(reasons.b, /local: busy/u);
});

test('startup dialogs are answered and a signed-out agent is replaced without using an attempt', async t => {
  const machines = [{ name: LOCAL, usable: true, slots: 2, cpus: 8, agents: ['fake', 'other'], tags: [] }];
  const { hc, open } = fixture(t, { machines });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1'), taskOf('T2')] });
  hc.screens.t1 = ['Sign in with ChatGPT to use Codex'];
  hc.screens.t2 = ['❯ No, exit\n  Yes, I trust this folder and its repository'];
  const result = await engine.dispatch();
  assert.deepEqual(result.dispatched.map(row => [row.taskId, row.agent, row.terminal]), [['T1', 'other', 't2'], ['T2', 'other', 't3']]);
  assert.deepEqual(hc.pressed, [['t2', 'down', 'enter']]);
  assert.deepEqual(result.unusableAgents, { 'local/fake': 'is not signed in' });
  assert.equal(result.tasks[0].attemptsUsed, 1);
  assert.equal(result.budgets.dispatchesUsed, 2);
});

test('a worker stopped at a question is left running until it has been stuck too long', async t => {
  const { hc, open } = fixture(t, { budgets: { blockedMinutes: 5 } });
  let clock = 1_000_000;
  const engine = await createEngine({ repo: (await open()).repo, hc, now: () => clock, discover: async () => [
    { name: LOCAL, usable: true, slots: 1, cpus: 8, agents: ['fake'], tags: [] }],
  config: { workRoot: join(tmpdir(), 'unused'), startupMs: 0, agents: { fake: ['/bin/sleep', '30', '--'] }, prefer: ['fake'] } });
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  hc.wait = async () => ({ ended: true, reason: 'status', status: 'blocked', exit_code: null });
  hc.exec = async () => ({ code: 0, stdout: '/tmp/psv-unused-worktree', stderr: '' });
  hc.start = async () => ({ address: 't1' });
  await engine.dispatch();
  assert.deepEqual((await engine.collect()).settled, [], 'a fresh question does not end the attempt');
  clock += 4 * 60_000;
  assert.deepEqual((await engine.collect()).settled, []);
  clock += 2 * 60_000;
  const settled = (await engine.collect()).settled;
  assert.equal(settled[0].outcome, 'failed');
});

test('with a prefer list, workers use only the agents on it', async t => {
  const { hc, open } = fixture(t, {});
  const engine = await createEngine({ repo: (await open()).repo, hc, discover: async () => [
    { name: LOCAL, usable: true, slots: 1, cpus: 8, agents: ['claude', 'pi-bolt'], tags: [] }],
  config: { workRoot: join(tmpdir(), 'unused'), startupMs: 0, agents: { 'pi-bolt': ['/bin/sleep', '30', '--'] }, prefer: ['pi-bolt'] } });
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  assert.deepEqual((await engine.machines())[0].agents, ['pi-bolt']);
  const refused = await engine.dispatch({ taskId: 'T1', agent: 'claude' });
  assert.equal(refused.dispatched.length, 0);
  assert.match(JSON.stringify(refused.skipped), /not one the operator allows/u);
});

test('an existing or hand-edited plan.md is continued', async t => {
  const { repo, open } = fixture(t);
  writeFileSync(join(repo, 'plan.md'), renderPlan({ goal: 'Existing goal', tasks: [
    { ...validateTasks([taskOf('T1')])[0], status: 'done' }, { ...validateTasks([taskOf('T2')])[0], status: 'pending' },
  ] }));
  const engine = await open();
  const adopted = await engine.status();
  assert.equal(adopted.goal, 'Existing goal');
  assert.deepEqual(adopted.tasks.map(row => [row.id, row.status]), [['T1', 'done'], ['T2', 'pending']]);

  const edited = readFileSync(join(repo, 'plan.md'), 'utf8') + '\n### T3 — Added by hand\n\n- verify: `test -f T3.txt`\n\nCreate T3.txt\n';
  writeFileSync(join(repo, 'plan.md'), edited);
  assert.deepEqual((await engine.status()).tasks.map(row => row.id), ['T1', 'T2', 'T3']);

  writeFileSync(join(repo, 'plan.md'), '## Tasks\n\n### broken heading without separator\n');
  const warned = await engine.status();
  assert.match(warned.warning, /plan\.md\.rejected/u);
  assert.ok(existsSync(join(repo, 'plan.md.rejected')));
  assert.deepEqual(warned.tasks.map(row => row.id), ['T1', 'T2', 'T3'], 'the last good plan stays in force');
});

test('with an objective, a finished plan is not complete until enough budget is used or enough experiments in a row earn no merge', async t => {
  const objective = { command: 'cat score.txt', metric: 'acc', direction: 'maximize', minImprovement: 0.01, protocol: 'p1' };
  const run = async budgets => {
    const { open, repo } = fixture(t, { budgets: { maxAttempts: 1, ...budgets } });
    const engine = await open();
    const add = async (id, extra) => {
      const planned = await engine.status();
      await engine.writePlan({ goal: 'g', objective, tasks: [...planned.tasks.map(({ id, title, verify, depends, kind }) => ({ id, title, verify, depends, kind, description: 'kept' })), taskOf(id, extra)] });
      await engine.dispatch({ taskId: id });
      await engine.collect({ waitSeconds: 30 });
      return engine.status();
    };
    return { add, repo };
  };
  // Two experiments in a row without a merge end the run; one does not, and a merge starts the count again.
  const streak = await run({ maxStaleExperiments: 2 });
  const based = await streak.add('base', { kind: 'baseline', description: 'Create base.txt MODE_SCORE_0.80' });
  assert.equal(based.complete, false);
  assert.match(based.explore, /0 experiment\(s\) in a row ended without a merge.*plan_write/u);
  assert.match(nextNudge(based, {}), /plan_write/u, 'the Supervisor is sent back to add experiments');
  assert.match(readFileSync(join(streak.repo, 'plan.md'), 'utf8'), /> 尚未結束：.*連續 0\/2 個實驗未合併/u);
  assert.equal((await streak.add('flat', { kind: 'experiment', depends: ['base'], description: 'Create flat.txt MODE_EXP_NEG MODE_SCORE_0.801' })).complete, false);
  assert.equal((await streak.add('up', { kind: 'experiment', depends: ['base'], description: 'Create up.txt MODE_EXP_NEG MODE_SCORE_0.90' })).complete, false);
  assert.equal((await streak.add('flat2', { kind: 'experiment', depends: ['base'], description: 'Create flat2.txt MODE_EXP_NEG MODE_SCORE_0.901' })).complete, false);
  const ended = await streak.add('flat3', { kind: 'experiment', depends: ['base'], description: 'Create flat3.txt MODE_EXP_NEG MODE_SCORE_0.901' });
  assert.deepEqual([ended.complete, ended.explore], [true, undefined]);
  // Half of the dispatch budget used ends it too.
  const spent = await run({ maxDispatches: 4 });
  assert.equal((await spent.add('base', { kind: 'baseline', description: 'Create base.txt MODE_SCORE_0.80' })).complete, false);
  assert.equal((await spent.add('flat', { kind: 'experiment', depends: ['base'], description: 'Create flat.txt MODE_EXP_NEG MODE_SCORE_0.801' })).complete, true);
  // Without an objective nothing changes: a finished plan is complete.
  const plain = fixture(t);
  const engine = await plain.open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('one')] });
  await engine.dispatch();
  assert.equal((await engine.collect({ waitSeconds: 30 })).complete, true);
});

test('an experiment that scores exactly the integration branch is refused as not measured, unless its evidence says why', async t => {
  const { open, hc } = fixture(t, { budgets: { maxAttempts: 1 } });
  const engine = await open();
  const objective = { command: 'cat score.txt', metric: 'acc', direction: 'maximize', minImprovement: 0.01, protocol: 'p1' };
  const add = async (id, extra) => {
    const planned = await engine.status();
    await engine.writePlan({ goal: 'g', objective, tasks: [...planned.tasks.map(({ id, title, verify, depends, kind }) => ({ id, title, verify, depends, kind, description: 'kept' })), taskOf(id, extra)] });
    await engine.dispatch({ taskId: id });
    return (await engine.collect({ waitSeconds: 30 })).settled[0];
  };
  await add('base', { kind: 'baseline', description: 'Create base.txt MODE_SCORE_0.80' });
  const off = await add('off', { kind: 'experiment', depends: ['base'], description: 'Create off.txt MODE_EXP_NEG MODE_SCORE_0.80' });
  assert.equal(off.outcome, 'failed');
  assert.match(off.reason, /exactly the integration branch's score.*did not run the candidate.*same_score_reason/su);
  assert.match(hc.started.at(-1).argv.at(-1), /Leave the candidate switched on by default/u);
  const same = await add('same', { kind: 'experiment', depends: ['base'], description: 'Create same.txt MODE_EXP_SAME MODE_SCORE_0.80' });
  assert.deepEqual([same.outcome, same.experiment, same.integrated], ['done', 'negative', false]);
});

test('a machine out of reach stops its workers\' clock, and one lost for good gives its task to another machine', async t => {
  const machines = [
    { name: 'm1', usable: true, slots: 1, cpus: 16, agents: ['fake'], tags: ['linux', 'fake'] },
    { name: 'm2', usable: true, slots: 1, cpus: 8, agents: ['fake'], tags: ['linux', 'fake'] },
  ];
  let clock = Date.now();
  const { open, hc, repo, root } = fixture(t, { machines, now: () => clock });
  // Remote machines reach the repository through a shared origin.
  execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
  git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(repo, 'push', '-q', 'origin', 'main');
  const states = { m1: 'connected', m2: 'connected' };
  hc.machines = async () => Object.entries(states).map(([name, state]) => ({ name, state }));
  const killed = [];
  hc.kill = async terminal => { killed.push(terminal); };
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_LONG' })] });
  const first = (await engine.dispatch()).dispatched[0];
  assert.equal(first.machine, 'm1');

  // m1 drops out: its worker is not taken as finished, and the time it is away is not counted.
  states.m1 = 'disconnected';
  assert.deepEqual((await engine.collect({ waitSeconds: 1 })).settled, []);
  const watching = new AbortController();
  setTimeout(() => watching.abort(), 300);
  assert.equal((await engine.watch({ signal: watching.signal })).reason, 'aborted', 'a worker out of reach is not news');
  clock += 8 * 60_000;
  const away = await engine.status();
  assert.match(away.running[0].offline, /m1 out of reach for 8 minutes; this time is not counted/u);
  assert.deepEqual([away.running[0].minutes, away.budgets.minutesUsed], [0, 0]);

  // Past offlineMinutes the attempt is dropped without counting, and the task goes to m2 at once.
  clock += 5 * 60_000;
  const lost = await engine.collect({ waitSeconds: 1 });
  assert.equal(lost.settled[0].outcome, 'lost');
  assert.match(lost.settled[0].reason, /m1 could not be reached for 13 minutes.*not counted/u);
  assert.deepEqual(lost.redispatched.map(row => [row.taskId, row.machine]), [['T1', 'm2']]);
  assert.equal(lost.tasks[0].attemptsUsed, 1, 'only the new attempt counts');
  assert.deepEqual(lost.abandoned.map(row => [row.machine, row.terminal]), [['m1', first.terminal]]);
  assert.ok(!killed.includes(first.terminal), 'a worker on a machine out of reach cannot be stopped yet');

  // m1 is back: the abandoned worker is stopped, so it never runs beside the retry.
  states.m1 = 'connected';
  const done = await engine.collect({ waitSeconds: 30 });
  assert.ok(killed.includes(first.terminal));
  assert.equal(done.abandoned, undefined);
  assert.equal(done.tasks[0].status, 'done');
  assert.equal(git(repo, 'show', `${INTEGRATION}:T1.txt`), 'done');
  const journal = readFileSync(join(repo, '.pi-supervisor', 'journal.jsonl'), 'utf8');
  for (const type of ['machine_offline', 'orphan_stopped']) assert.match(journal, new RegExp(`"type":"${type}"`, 'u'));
});

test('a task lost with its machine that no other machine can take alerts a person', async t => {
  const machines = [{ name: 'm1', usable: true, slots: 1, cpus: 16, agents: ['fake'], tags: ['linux', 'fake'] }];
  let clock = Date.now();
  const { open, hc, repo, root } = fixture(t, { machines, now: () => clock,
    alert: { command: 'printf "%s" "$PSV_ALERT" > "$PSV_REPO/../alert.txt"' } });
  execFileSync('git', ['init', '-q', '--bare', join(root, 'origin.git')]);
  git(repo, 'remote', 'add', 'origin', join(root, 'origin.git'));
  git(repo, 'push', '-q', 'origin', 'main');
  const states = { m1: 'connected' };
  hc.machines = async () => Object.entries(states).map(([name, state]) => ({ name, state }));
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_LONG' })] });
  await engine.dispatch();
  states.m1 = 'disconnected';
  await engine.collect({ waitSeconds: 1 });
  clock += 11 * 60_000;
  const lost = await engine.collect({ waitSeconds: 1 });
  assert.deepEqual([lost.settled[0].outcome, lost.redispatched, lost.tasks[0].status], ['lost', undefined, 'pending']);
  assert.match(readFileSync(join(root, 'alert.txt'), 'utf8'), /^project: T1 was lost with its machine and no other machine can take it now: .*m1: offline: hc reports it disconnected/u);
  assert.match(readFileSync(join(repo, '.pi-supervisor', 'journal.jsonl'), 'utf8'), /"type":"alert","key":"unplaced-T1"/u);
});

test('what the engine settled by itself is spelled out for the Supervisor', () => {
  const text = settledReport({ settled: [
    { taskId: 'T1', attempt: 2, machine: 'leon', outcome: 'lost', reason: 'leon could not be reached for 10 minutes', taskStatus: 'pending' },
    { taskId: 'E1', attempt: 1, machine: 'gx10', outcome: 'done', experiment: 'negative', integrated: false, score: 0.3 },
  ], redispatched: [{ taskId: 'T1', machine: 'gx10', agent: 'claude', tier: 'medium' }] });
  assert.equal(text, ['- T1 attempt 2 on leon: lost: leon could not be reached for 10 minutes [task now pending]',
    '- E1 attempt 1 on gx10: done (experiment negative, code not merged), score 0.3', '- T1 placed again on gx10 (claude, medium)'].join('\n'));
  assert.equal(settledReport({ settled: [] }), '');
});

test('an idle supervisor is sent back to work until the goal is complete, stopped, or stuck', () => {
  const base = { goal: 'g', complete: false, running: [], budgets: { dispatchesUsed: 0, replansUsed: 0 },
    tasks: [{ id: 'T1', status: 'pending', attemptsUsed: 0, ready: true }] };
  assert.equal(nextNudge({ ...base, goal: '' }, {}), undefined);
  assert.equal(nextNudge({ ...base, complete: true }, {}), undefined);
  assert.equal(nextNudge({ ...base, stopped: 'budget' }, {}), undefined);
  const memory = {};
  assert.match(nextNudge(base, memory), /dispatch/u);
  assert.match(nextNudge(base, memory), /dispatch/u);
  assert.match(nextNudge(base, memory), /dispatch/u);
  assert.equal(nextNudge(base, memory), undefined, 'three idle rounds without progress end the nudging');
  const waiting = { ...base, running: [{ taskId: 'T1' }], tasks: [{ id: 'T1', status: 'running', attemptsUsed: 1 }] };
  assert.equal(nextNudge(waiting, {}), undefined, 'running workers wake it themselves; it is not told to poll collect');
  const more = { ...waiting, tasks: [...waiting.tasks, { id: 'T2', status: 'pending', attemptsUsed: 0, ready: true }] };
  assert.match(nextNudge(more, {}), /dispatch/u);
});

test('watch returns when a worker stops, when one runs past its limit, and when called off, without settling anything', async t => {
  const { open } = fixture(t, { budgets: { attemptMinutes: 0.01 } });
  const engine = await open();
  assert.deepEqual(await engine.watch(), { reason: 'idle' });

  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SLOW' })] });
  await engine.dispatch();
  const started = Date.now();
  assert.deepEqual(await engine.watch(), { reason: 'overdue' }, 'a 0.6 second limit passes before the 3 second worker ends');
  assert.ok(Date.now() - started < 2900);
  assert.equal((await engine.status()).running.length, 1, 'watch settles nothing');

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  assert.deepEqual(await engine.watch({ signal: controller.signal }), { reason: 'overdue' }, 'an overdue worker is reported before waiting');
});

test('watch wakes when a worker exits, well before its time limit', async t => {
  const { open } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SLOW' })] });
  await engine.dispatch();
  const controller = new AbortController();
  const called = engine.watch({ signal: controller.signal });
  assert.deepEqual(await called, { reason: 'ended' });
  assert.equal((await engine.collect({ waitSeconds: 1 })).complete, true);

  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1'), taskOf('T2', { description: 'Create T2.txt MODE_SLOW' })] });
  await engine.dispatch();
  const off = new AbortController();
  const waiting = engine.watch({ signal: off.signal });
  setTimeout(() => off.abort(), 200);
  assert.deepEqual(await waiting, { reason: 'aborted' });
});

test('a Supervisor waiting for workers reports itself as working, with what it waits for', () => {
  const text = waitingReport({ running: [{ taskId: 'a' }, { taskId: 'b' }], tasks: [{ status: 'done' }, { status: 'running' }, { status: 'running' }] });
  const found = /^\x1b\]7501;state=working:app=pi:msg=([A-Za-z0-9+/=]+):progress=33\x1b\\$/u.exec(text);
  assert.ok(found, JSON.stringify(text));
  assert.equal(Buffer.from(found[1], 'base64').toString(), '等待 2 個 Worker：a、b（1/3 完成）');
});

test('the score is read from a bare number, or the one number on a labelled last line', () => {
  assert.equal(scoreOfLine('0.81452'), 0.81452);
  assert.equal(scoreOfLine('OOF accuracy: 0.81452'), 0.81452);
  assert.equal(scoreOfLine('rmse=1.5e-3'), 0.0015);
  assert.equal(scoreOfLine('loss -0.25'), -0.25);
  assert.equal(scoreOfLine('fold 5: 0.81'), undefined, 'two numbers are ambiguous');
  assert.equal(scoreOfLine('accuracy 81.4%'), undefined, 'a percentage is on another scale');
  assert.equal(scoreOfLine('done'), undefined);
  assert.equal(scoreOfLine(''), undefined);
});

test('the regression command: a merge that makes a test fail that passed before is refused, a rename is not', async t => {
  assert.deepEqual([...testResults('ok 1 - a\n    not ok 2 - b\nok 3 - c # SKIP\nPASS d\nFAIL: e\nok 4 - b').passed], ['a', 'd']);
  assert.deepEqual(testResults('✔ AC-01 lists products (12.5ms)\n  ✖ AC-02 adds to cart (3ms)\nℹ pass 1\n✖ failing tests:\n✖ AC-02 adds to cart (3ms)'),
    { passed: new Set(['AC-01 lists products']), failed: new Set(['AC-02 adds to cart', 'failing tests:']) });
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1 } });
  const engine = await open();
  // Every committed .txt file is a test; a file named BROKEN-<x>.txt makes test <x>.txt fail.
  const regression = { command: 'for f in *.txt; do case $f in BROKEN-*) echo "not ok - ${f#BROKEN-}";; *) echo "ok - $f";; esac; done' };
  const add = async (id, extra = {}) => {
    const planned = await engine.status();
    await engine.writePlan({ goal: 'g', regression, tasks: [...planned.tasks.map(({ id, title, verify, depends }) => ({ id, title, verify, depends, description: 'kept' })), taskOf(id, extra)] });
    await engine.dispatch({ taskId: id });
    return (await engine.collect({ waitSeconds: 30 })).settled[0];
  };
  assert.equal((await add('base')).outcome, 'done');
  assert.equal((await add('a')).outcome, 'done');
  assert.deepEqual([(await engine.status()).regression.passing, (await engine.status()).regression.recordedBy], [2, 'a']);
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /## 回歸\n\n- 指令: `for f in/u);
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /> 回歸：psv\/integration 上 2 個測試通過（a 合併後）/u);
  assert.deepEqual(parsePlan(readFileSync(join(repo, 'plan.md'), 'utf8')).regression, regression);
  const breaks = await add('BROKEN-a');
  assert.equal(breaks.outcome, 'failed');
  assert.match(breaks.reason, /breaks tests that passed on the integration branch.*now failing: a\.txt/u);
  assert.equal(git(repo, 'show', `${INTEGRATION}:a.txt`), 'done');
  assert.throws(() => git(repo, 'show', `${INTEGRATION}:BROKEN-a.txt`), 'nothing was merged');
  // A test renamed (a.txt gone, more passing than before) is not a regression.
  const renamed = await add('c', { description: 'Create c.txt; the fixture cannot delete, so this only adds' });
  assert.equal(renamed.outcome, 'done');
  assert.equal((await engine.status()).regression.passing, 3);
});

test('on a project that already has passing tests, the first merge cannot break them either', async t => {
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1 } });
  writeFileSync(join(repo, 'old.txt'), 'done\n');
  git(repo, 'add', '-A');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@localhost', 'commit', '-qm', 'existing work');
  const engine = await open();
  const regression = { command: 'for f in *.txt; do case $f in BROKEN-*) echo "not ok - ${f#BROKEN-}";; *) echo "ok - $f";; esac; done' };
  await engine.writePlan({ goal: 'g', regression, tasks: [taskOf('BROKEN-old')] });
  await engine.dispatch();
  const first = (await engine.collect({ waitSeconds: 30 })).settled[0];
  assert.equal(first.outcome, 'failed');
  assert.match(first.reason, /now failing: old\.txt/u);
});

test('a task whose acceptance command already passes before any work is not dispatched, unless it is a refactor', async t => {
  const { open, hc } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('dep'), taskOf('ui', { depends: ['dep'], verify: 'test -f dep.txt' })] });
  await engine.dispatch();
  await engine.collect({ waitSeconds: 30 });
  const lazy = await engine.dispatch();
  assert.deepEqual(lazy.dispatched, []);
  assert.match(lazy.skipped[0].reason, /already passes on psv\/integration, before any work/u);
  assert.match(lazy.tasks.find(row => row.id === 'ui').note, /not dispatched/u);
  const started = hc.started.length;
  // Fixed: it now checks what the task owns.
  await engine.writePlan({ tasks: [taskOf('dep'), taskOf('ui', { depends: ['dep'], verify: 'test -f dep.txt && test -f ui.txt' })] });
  assert.equal((await engine.dispatch()).dispatched.length, 1);
  assert.equal(hc.started.length, started + 1);
  await engine.collect({ waitSeconds: 30 });
  // A refactor may pass before it starts.
  await engine.writePlan({ tasks: [taskOf('dep'), taskOf('ui'), taskOf('tidy', { kind: 'refactor', depends: ['ui'], verify: 'test -f ui.txt' })] });
  assert.equal((await engine.dispatch()).dispatched[0].taskId, 'tidy');
  await engine.collect({ waitSeconds: 30 });
});

test('a finished run whose tests fail only on the user\'s machine is sent back to fix them, and completes once they pass there', async t => {
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1 } });
  // Passes on the workers' machines; on the user's machine (PSV_TEST_AT_HOME set) only once fixed.txt exists.
  const regression = { command: 'if [ -z "$PSV_TEST_AT_HOME" ] || [ -f fixed.txt ]; then echo "ok - starts"; else echo "not ok - starts"; fi' };
  t.after(() => { delete process.env.PSV_TEST_AT_HOME; });
  let engine = await open();
  await engine.writePlan({ goal: 'g', regression, tasks: [taskOf('one')] });
  await engine.dispatch();
  assert.equal((await engine.collect({ waitSeconds: 30 })).complete, true, 'a run that ran only here needs no check here');
  // As if the task had run on another machine.
  const file = join(repo, '.pi-supervisor', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  for (const attempt of state.attempts) attempt.machine = 'remote';
  writeFileSync(file, JSON.stringify(state));
  process.env.PSV_TEST_AT_HOME = '1';
  engine = await open();
  const away = await engine.collect({ waitSeconds: 1 });
  assert.equal(away.complete, false);
  assert.match(away.home, /does not work on this machine.*1 test\(s\) that pass on the workers' machines fail here: starts/su);
  assert.equal(nextNudge(away, {}), away.home, 'the Supervisor is sent back with it');
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /> 尚未結束：本機（.*）有 1 個在 Worker 機器上通過的測試失敗/u);
  await engine.writePlan({ regression, tasks: [taskOf('one'), taskOf('fixed', { kind: 'refactor' })] });
  assert.equal((await engine.dispatch()).dispatched[0].taskId, 'fixed');
  const fixed = await engine.collect({ waitSeconds: 30 });
  assert.equal(fixed.settled[0].outcome, 'done');
  assert.deepEqual([fixed.complete, fixed.home, fixed.homeWarning], [true, undefined, undefined]);
  const checks = readFileSync(join(repo, '.pi-supervisor', 'journal.jsonl'), 'utf8').split('\n').filter(line => line.includes('"home_check"')).map(line => JSON.parse(line));
  assert.deepEqual(checks.map(entry => entry.failing), [1, 0]);
});

test('a run still failing on the user\'s machine after maxHomeChecks checks completes with a warning', async t => {
  const { open, repo } = fixture(t, { budgets: { maxAttempts: 1, maxHomeChecks: 1 } });
  const regression = { command: 'if [ -z "$PSV_TEST_AT_HOME" ]; then echo "ok - starts"; else echo "not ok - starts"; fi' };
  t.after(() => { delete process.env.PSV_TEST_AT_HOME; });
  let engine = await open();
  await engine.writePlan({ goal: 'g', regression, tasks: [taskOf('one')] });
  await engine.dispatch();
  await engine.collect({ waitSeconds: 30 });
  const file = join(repo, '.pi-supervisor', 'state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  for (const attempt of state.attempts) attempt.machine = 'remote';
  writeFileSync(file, JSON.stringify(state));
  process.env.PSV_TEST_AT_HOME = '1';
  engine = await open();
  const ended = await engine.collect({ waitSeconds: 1 });
  assert.deepEqual([ended.complete, ended.home], [true, undefined]);
  assert.match(ended.homeWarning, /1 test\(s\) that pass on the workers' machines still fail: starts/u);
});

test('a run that ended because the model could not be reached is told apart and retried with growing pauses, without end', () => {
  const failed = { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'Connection error.: connect ECONNREFUSED 127.0.0.1:3427' };
  assert.match(runError([{ role: 'user', content: 'go' }, failed]), /ECONNREFUSED/u);
  assert.equal(runError([failed, { role: 'assistant', content: [], stopReason: 'stop' }]), undefined, 'a later answer means it recovered');
  assert.equal(runError([{ role: 'assistant', stopReason: 'aborted' }]), undefined);
  assert.equal(runError(undefined), undefined);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(retryDelayMinutes), [1, 2, 5, 10, 15, 15, 15]);
});

test('machine probes become tags', () => {
  const probe = parseProbe('os=darwin\narch=arm64\ncpus=10\nmem_gb=32\ngpu=\nagents= claude pi\ngit=yes\n');
  assert.deepEqual(probe, { os: 'macos', arch: 'aarch64', cpus: 10, memGb: 32, gpu: '', agents: ['claude', 'pi'], git: true, tools: [], path: '' });
  assert.equal(parseProbe('path=/a:/b=c\n').path, '/a:/b=c');
  assert.equal(parseProbe('os=linux\narch=x86_64\ngpu=NVIDIA RTX 4090\ngit=no\n').gpu, 'NVIDIA RTX 4090');
});

const hcBinary = (() => { try { return execFileSync('/bin/sh', ['-c', 'command -v hc'], { encoding: 'utf8' }).trim(); } catch { return ''; } })();

test('end to end through the installed hc on this machine', { skip: !hcBinary && 'hc is not installed' }, async t => {
  const { repo, root } = fixture(t);
  const engine = await createEngine({ repo, hc: createHc({ binary: hcBinary }),
    discover: async () => [{ name: LOCAL, usable: true, slots: 2, cpus: 8, agents: ['fake'], tags: ['fake'] }],
    config: { workRoot: join(root, 'work'), startupMs: 200, agents: { fake: [join(root, 'agent.sh')] }, prefer: ['fake'] } });
  await engine.writePlan({ goal: 'Real terminals', tasks: [taskOf('T1'), taskOf('T2')] });
  const dispatched = await engine.dispatch();
  assert.equal(dispatched.dispatched.length, 2);
  let result;
  for (let round = 0; round < 5 && !result?.complete; round++) result = await engine.collect({ waitSeconds: 30 });
  assert.equal(result.complete, true);
  assert.equal(git(repo, 'show', `${INTEGRATION}:T2.txt`), 'done');
});

test('the project workspace is sent the plan progress, and a failed send does not hold up dispatching', async t => {
  const sent = [];
  const workspaces = {
    open: async ({ machine }) => [{ machine: { name: machine.name }, id: 'w2', checkout: '/work/p/repo', group: 'w1' }],
    publish: async (views, text) => {
      sent.push({ views, text });
      if (sent.length === 1) throw new Error('machine unreachable');
    },
    close: async () => {},
  };
  const { open } = fixture(t, { workspaces });
  const engine = await open();
  await engine.writePlan({ goal: 'Two files', tasks: [taskOf('T1'), taskOf('T2', { depends: ['T1'] })] });
  assert.equal(sent.length, 0, 'nothing is shown before a task has a workspace');

  const first = await engine.dispatch();
  assert.deepEqual(first.dispatched.map(row => row.taskId), ['T1']);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].views[0].checkout, '/work/p/repo');
  assert.match(sent[0].text, /^project   running   0\/2 tasks done\n/u);
  assert.match(sent[0].text, /▶ T1    Make T1\n {8}local\/fake a1 medium  since \d\d:\d\d/u);
  assert.match(sent[0].text, /· T2    Make T2\n {8}waits for T1/u);

  // The queue survives the failed send above.
  await engine.writePlan({ goal: 'Three files', tasks: [taskOf('T1'), taskOf('T2', { depends: ['T1'] }), taskOf('T3', { depends: ['T1'] })] });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /0\/3 tasks done/u);
  await engine.collect();
});

test('the status text is written beside each project checkout once per machine', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'psv-status-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const calls = [];
  const hc = { exec: (machine, line) => { calls.push(machine); return new Promise(resolve => execFile('/bin/sh', ['-c', line], error => resolve({ code: error ? 1 : 0 }))); } };
  const checkout = join(root, 'repo');
  const view = { machine: { name: LOCAL }, id: 'w2', checkout, group: 'w1' };
  await createWorkspaces({ hc }).publish([view, { ...view, id: 'w3' }], "it's\n▶ T1\n");
  assert.equal(readFileSync(join(root, 'status.txt'), 'utf8'), "it's\n▶ T1\n");
  assert.deepEqual(calls, [LOCAL]);
});

test('the project workspace gets one labelled status pane beside its root shell, through herdr-native when present', async () => {
  const lines = [];
  const panes = [{ pane_id: 'w1:p1' }];
  const reply = result => ({ code: 0, stdout: JSON.stringify({ result }) });
  const hc = { exec: async (_machine, line) => {
    lines.push(line);
    const args = line.slice(line.indexOf(')"') + 3);
    if (args.startsWith("'worktree' 'open'")) return reply({ root_pane: { pane_id: 'w2:p1', workspace_id: 'w2' } });
    if (args.startsWith("'worktree' 'list'")) return reply({ source: { source_workspace_id: 'w1' }, worktrees: [] });
    if (args.startsWith("'pane' 'list'")) return reply({ panes });
    if (args.startsWith("'pane' 'split'")) { panes.push({ pane_id: 'w1:p2' }); return reply({ pane: { pane_id: 'w1:p2' } }); }
    if (args.startsWith("'pane' 'rename'")) { panes[1].label = 'psv-status'; return reply({}); }
    return reply({});
  } };
  const views = createWorkspaces({ hc });
  const open = label => views.open({ machine: { name: 'gx10', path: '/opt/bin' }, project: 'lice', label, worktree: `/w/p/wt/${label}`, terminal: `gx10/t${label}` });
  await open('a');
  await open('b');
  assert.ok(lines.every(line => line.startsWith('PATH=\'/opt/bin\'; export PATH; "$(command -v herdr-native || echo herdr)" ')));
  const used = prefix => lines.filter(line => line.includes(prefix));
  assert.equal(used("'pane' 'split' 'w1:p1'").length, 1, 'split once, beside the root pane');
  assert.equal(used("'pane' 'rename' 'w1:p2' 'psv-status'").length, 1);
  assert.equal(used("'pane' 'run' 'w1:p2' 'exec sh -c").length, 1);
  assert.equal(used("'pane' 'run' 'w1:p1'").length, 0, "the root shell is left alone");
});

test('the spec expanding the goal is kept in plan.md, survives a hand edit, and is not lost when a later plan omits it', async t => {
  const spec = 'Requirements:\n- `tool` with no argument prints the default.\n\nDecisions:\n- Default license: bsd3 (the example "using default options" uses it).';
  const parsed = parsePlan(renderPlan({ goal: 'Ship it', spec, tasks: validateTasks([taskOf('T1')]) }));
  assert.equal(parsed.spec, spec);
  assert.equal(parsed.tasks.length, 1);

  const { repo, open } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', spec, tasks: [taskOf('T1')] });
  assert.match(readFileSync(join(repo, 'plan.md'), 'utf8'), /## 目標\n\ng\n\n## 規格\n\nRequirements:[\s\S]*\n\n## 任務/u);
  await engine.writePlan({ tasks: [taskOf('T1'), taskOf('T2')] });
  assert.equal((await engine.status()).spec, spec);

  const edited = readFileSync(join(repo, 'plan.md'), 'utf8').replace('Default license: bsd3', 'Default license: mit');
  writeFileSync(join(repo, 'plan.md'), edited);
  assert.match((await engine.status()).spec, /Default license: mit/u);
});

test('a machine short of disk space gets no worker, and the attempt is not used up', async t => {
  const { open } = fixture(t, { minFreeGb: 1e9 });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  const first = await engine.dispatch();
  assert.deepEqual(first.dispatched, []);
  assert.match(first.skipped[0].reason, /local: only \d+ GB free in its work folder \(needs 1000000000\)/u);
  assert.equal(statusOf(first, 'T1'), 'pending');
  assert.equal(first.tasks[0].attemptsUsed, 0);
  assert.equal(first.budgets.dispatchesUsed, 0);
  // Remembered: the next dispatch skips the machine without preparing anything there.
  const second = await engine.dispatch();
  assert.match(second.skipped[0].reason, /checked again after \d\d:\d\d/u);
});

test('a task runs on its tier\'s model and time limit, and moves up a tier after each failure, even across a replan', async t => {
  assert.deepEqual(withModel(['env', 'A=1', 'pi-bolt', '--approve', '--model', 'old'], 'new'), ['env', 'A=1', 'pi-bolt', '--approve', '--model', 'new']);
  assert.deepEqual(withModel(['env', 'A=1', 'opencode', '--auto', '--prompt'], 'm'), ['env', 'A=1', 'opencode', '--model', 'm', '--auto', '--prompt']);
  assert.deepEqual(withModel(['claude'], undefined), ['claude']);
  assert.deepEqual(withEffort(['claude', '--dangerously-skip-permissions'], 'claude', 'high'), ['claude', '--effort', 'high', '--dangerously-skip-permissions']);
  assert.deepEqual(withEffort(['env', 'A=1', 'pi-bolt', '--thinking', 'low'], 'pi-bolt', 'max'), ['env', 'A=1', 'pi-bolt', '--thinking', 'max']);
  assert.deepEqual(withEffort(['codex', 'exec'], 'codex', 'xhigh'), ['codex', '-c', 'model_reasoning_effort="xhigh"', 'exec']);
  assert.deepEqual(withEffort(['gemini'], 'gemini', 'high'), ['gemini']);
  assert.throws(() => validateTasks([taskOf('T1', { tier: 'huge' })]), /Tier of T1/u);
  assert.equal(parsePlan(renderPlan({ goal: 'g', tasks: validateTasks([taskOf('T1', { tier: 'light' })]) })).tasks[0].tier, 'light');

  const { open } = fixture(t, { tiers: { light: { model: 'cheap', attemptMinutes: 7 }, tough: { model: 'strong' } } });
  const engine = await open();
  // The worker cannot pass: its acceptance command looks for a file nobody makes.
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { tier: 'light', verify: 'test -f never.txt' })] });
  const tiersRun = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const started = await engine.dispatch();
    tiersRun.push([started.running[0].tier, started.running[0].model ?? null]);
    await engine.collect({ waitSeconds: 30 });
  }
  assert.deepEqual(tiersRun, [['light', 'cheap'], ['medium', null], ['tough', 'strong']]);
  const failed = await engine.status();
  assert.equal(statusOf(failed, 'T1'), 'failed');
  // A replan of the same task that asks for light again still gets tough; rewriting the task makes it new work at light.
  const replanned = await engine.writePlan({ tasks: [taskOf('T1', { tier: 'light', verify: 'test -f never.txt' })] });
  assert.equal(replanned.tasks[0].nextTier, 'tough');
  const rewritten = await engine.writePlan({ tasks: [taskOf('T1', { tier: 'light', verify: 'test -f T1.txt' })] });
  assert.equal(rewritten.tasks[0].nextTier, undefined);
  const again = await engine.dispatch();
  assert.equal(again.running[0].tier, 'light');
  await engine.collect({ waitSeconds: 30 });
});

test('each tier runs its own agent, and a tier whose agent no machine has falls up to the next tier', async t => {
  const { open } = fixture(t, { tiers: {
    lightest: { agent: 'agy', model: 'tiny' },
    light: { agent: 'other', model: 'small' },
    medium: { agent: 'fake', model: 'big' },
  } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { tier: 'lightest' }), taskOf('T2', { tier: 'medium' }), taskOf('T3', { tier: 'lightest', agent: 'agy' })] });
  const started = await engine.dispatch();
  const byTask = Object.fromEntries(started.dispatched.map(row => [row.taskId, [row.agent, row.tier]]));
  // 'other' is not installed on the machine but has a command in config.agents, so it can run.
  assert.deepEqual(byTask, { T1: ['other', 'light'], T2: ['fake', 'medium'] });
  assert.deepEqual(Object.fromEntries(started.running.map(row => [row.taskId, row.model])), { T1: 'small', T2: 'big' });
  // A task that names its own agent keeps it and waits instead.
  assert.match(started.skipped.find(row => row.taskId === 'T3').reason, /agent agy is not installed/u);
  await engine.collect({ waitSeconds: 30 });
});

test('a tier with several agent and model choices spreads its tasks across them', async t => {
  const { open } = fixture(t, { tiers: { medium: { choices: [{ agent: 'fake', model: 'one', effort: 'low' }, { agent: 'other', model: 'two', attemptMinutes: 9 }] } } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1'), taskOf('T2'), taskOf('T3')] });
  const started = await engine.dispatch();
  const used = started.running.map(row => `${row.agent}/${row.model}`).sort();
  assert.deepEqual(used, ['fake/one', 'fake/one', 'other/two']);
  assert.deepEqual(started.running.filter(row => row.agent === 'fake').map(row => row.effort), ['low', 'low']);
  assert.deepEqual(started.running.filter(row => row.agent === 'other').map(row => row.limitMinutes), [9]);
  await engine.collect({ waitSeconds: 30 });
});

test('large files go to the shared folder, and a branch that commits one is refused', async t => {
  const { open, root, hc } = fixture(t, { shared: true, maxFileMb: 1 });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [
    taskOf('T1', { description: 'MODE_SHARED', verify: 'test -f T1.txt && test -s "$PSV_SHARED/T1/model.bin"' }),
    taskOf('T2', { description: 'MODE_BIG' }),
  ] });
  await engine.dispatch();
  assert.ok(hc.started.every(({ argv }) => argv.some(word => word.startsWith('PSV_SHARED=') && word.includes(join(root, 'shared')))));
  assert.match(hc.started[0].argv.at(-1), /\$PSV_SHARED\/T1\//u);
  const collected = await engine.collect({ waitSeconds: 30 });
  const byTask = Object.fromEntries(collected.settled.map(row => [row.taskId, row]));
  assert.equal(byTask.T1.outcome, 'done', byTask.T1.reason);
  assert.equal(byTask.T2.outcome, 'failed');
  assert.match(byTask.T2.reason, /over 1 MB \(big\.bin \(2 MB\)\)/u);
  assert.ok(existsSync(join(root, 'shared')));
});

test('an agent that quits at start is set aside without using an attempt, and the next choice of the tier runs', async t => {
  const { open, hc } = fixture(t, { tiers: { medium: { choices: [{ agent: 'fake', model: 'one' }, { agent: 'other', model: 'two' }] } } });
  hc.quits.add('t1');
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1')] });
  const started = await engine.dispatch();
  assert.deepEqual(started.dispatched.map(row => [row.agent, row.tier]), [['other', 'medium']]);
  assert.match(started.unusableAgents[`${LOCAL}/fake`], /quit at start with exit code 2/u);
  const collected = await engine.collect({ waitSeconds: 30 });
  assert.equal(collected.settled[0].outcome, 'done', collected.settled[0].reason);
  assert.equal((await engine.status()).tasks[0].attemptsUsed, 1);
});

test('plan.md is written in Chinese, and an English plan.md is still read', () => {
  const text = renderPlan({ goal: '目標文字', spec: '規格文字', tasks: validateTasks([taskOf('T1', { tier: 'light', depends: [] }), taskOf('T2', { depends: ['T1'], needs: ['gpu'] })]).map((row, index) => ({ ...row, status: index ? 'running' : 'done' })) });
  assert.match(text, /^# 計畫\n\n\[x\] stage-1: T1 Make T1\n\[ \] stage-2: T2 Make T2\n\n## 目標\n\n目標文字\n\n## 規格\n\n規格文字\n\n## 任務\n/u);
  assert.match(text, /### T1 — Make T1\n\n- 狀態: 完成\n- 難度: light\n- 驗收: `test -f T1.txt`/u);
  assert.match(text, /### T2 — Make T2\n\n- 狀態: 執行中\n- 依賴: T1\n- 需要: gpu/u);
  const parsed = parsePlan(text);
  assert.deepEqual([parsed.goal, parsed.spec], ['目標文字', '規格文字']);
  assert.deepEqual(parsed.tasks.map(row => [row.id, row.status, row.tier, row.depends, row.needs, row.verify]),
    [['T1', 'done', 'light', [], [], 'test -f T1.txt'], ['T2', 'running', undefined, ['T1'], ['gpu'], 'test -f T2.txt']]);
  const english = '# Plan\n\n## Goal\n\ng\n\n## Tasks\n\n### A — Do A\n\n- status: done\n- tier: tough\n- verify: `true`\n\nText\n';
  assert.deepEqual(parsePlan(english).tasks.map(row => [row.id, row.status, row.tier, row.description]), [['A', 'done', 'tough', 'Text']]);
  // A hand edit may use a full-width colon.
  assert.equal(parsePlan(text.replace('- 難度: light', '- 難度：medium')).tasks[0].tier, 'medium');
});

test('plan.md starts with a stage checklist built from the dependencies', () => {
  const rows = validateTasks([
    taskOf('SETUP'), taskOf('A', { depends: ['SETUP'] }), taskOf('B', { depends: ['SETUP'] }), taskOf('C', { depends: ['SETUP'] }),
    taskOf('SUBMIT', { depends: ['A', 'B', 'C'] }),
  ]);
  const status = { SETUP: 'done', A: 'done', B: 'running', C: 'failed', SUBMIT: 'pending' };
  const text = renderPlan({ goal: 'g', tasks: rows.map(row => ({ ...row, status: status[row.id] })) });
  assert.equal(text.split('\n## 目標')[0], [
    '# 計畫', '',
    '[x] stage-1: SETUP Make SETUP',
    '[ ] stage-2: A、B、C（1/3 完成，1 失敗）',
    '[ ] stage-3: SUBMIT Make SUBMIT', '',
  ].join('\n'));
  // The checklist is not read back: the tasks are.
  assert.deepEqual(parsePlan(text.replace('[ ] stage-3', '[x] stage-3')).tasks.find(row => row.id === 'SUBMIT').status, 'pending');
});

test('a worker at its time limit keeps running while the Supervisor decides, and an extension lets it finish', async t => {
  const { open, hc } = fixture(t, { budgets: { attemptMinutes: 0.01, maxExtendFactor: 20 } });
  hc.sent = [];
  hc.send = async (terminal, text) => { hc.sent.push([terminal, text]); };
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SLOW' })] });
  await engine.dispatch();
  await new Promise(resolve => setTimeout(resolve, 800));
  const asked = await engine.collect({ waitSeconds: 1 });
  assert.deepEqual(asked.settled, [], 'nothing is stopped at the limit');
  assert.equal(asked.running.length, 1);
  const [report] = asked.decisions;
  assert.deepEqual([report.taskId, report.attempt, report.limitMinutes, report.hardLimitMinutes], ['T1', 1, 0.01, 0.2]);
  assert.deepEqual(report.verifiedByEngine, { commitsOnBranch: 0, commitsNotPushed: 0, uncommittedFiles: 0, checkpointAvailable: false });
  assert.equal((await (await open()).status()).decisions.length, 1, 'a pending decision survives a restart');
  await assert.rejects(engine.decide({ taskId: 'T1', action: 'extend', minutes: 1, attempt: 7 }), /No decision is pending/u);

  const extended = await engine.decide({ taskId: 'T1', action: 'extend', minutes: 99, reason: 'nearly there' });
  assert.equal(extended.extended.limitMinutes, 0.2, 'an extension stops at the hard limit');
  assert.equal(extended.decisions, undefined);
  assert.match(hc.sent[0][1], /given .* more minutes.*nearly there/u);
  await assert.rejects(engine.decide({ taskId: 'T1', action: 'stop' }), /No decision is pending/u, 'a decision is used once');
  const done = await engine.collect({ waitSeconds: 30 });
  assert.deepEqual([done.settled[0].outcome, done.complete], ['done', true]);
});

test('stopping at the limit keeps the tier and the time as they were, and the Supervisor may name the time for the retry', async t => {
  const { open, hc } = fixture(t, { budgets: { attemptMinutes: 0.01 }, tiers: { medium: { attemptMinutes: 0.01 }, tough: { attemptMinutes: 0.005 } } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'MODE_SLOW MODE_UNPUSHED', verify: 'test -f never.txt' })] });
  await engine.dispatch();
  await new Promise(resolve => setTimeout(resolve, 800));
  await engine.collect({ waitSeconds: 1 });
  const stopped = await engine.decide({ taskId: 'T1', action: 'stop', reason: 'no commits' });
  assert.match(stopped.settled[0].reason, /stopped by the supervisor after .* minutes \(no commits\)/u);
  assert.equal(statusOf(stopped, 'T1'), 'pending');
  assert.equal(stopped.tasks[0].nextTier, undefined, 'running out of time does not raise the tier');
  const second = await engine.dispatch();
  assert.deepEqual([second.running[0].tier, second.running[0].limitMinutes], ['medium', 0.01], 'no automatic half as much again');
  await new Promise(resolve => setTimeout(resolve, 800));
  await engine.collect({ waitSeconds: 1 });
  await engine.decide({ taskId: 'T1', action: 'stop' });
  const third = await engine.dispatch({ taskId: 'T1', minutes: 5 });
  assert.equal(third.running[0].limitMinutes, 0.02, 'the named time is capped at the tier limit times maxExtendFactor');
  assert.match(hc.started.at(-1).argv.at(-1), /You have 0\.02 minutes/u);
});

test('a decision that does not come in time stops the worker and checks what it committed', async t => {
  const { open, repo } = fixture(t, { budgets: { attemptMinutes: 0.005, decisionMinutes: 0.005, maxExtendFactor: 100 } });
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_UNPUSHED MODE_BLOCK' }), taskOf('T2', { description: 'MODE_SLOW', verify: 'test -f never.txt' })] });
  await engine.dispatch();
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.deepEqual(await engine.watch(), { reason: 'overdue' });
  assert.equal((await engine.collect({ waitSeconds: 1 })).decisions.length, 2);
  assert.deepEqual(await engine.watch(), { reason: 'expired' }, 'after asking, only the decision running out is news');
  const settled = (await engine.collect({ waitSeconds: 1 })).settled;
  const of = id => settled.find(row => row.taskId === id);
  assert.equal(of('T1').outcome, 'done', 'commits the stopped worker never pushed are pushed for it and pass the check');
  assert.equal(git(repo, 'show', `${INTEGRATION}:T1.txt`), 'done');
  assert.match(of('T2').reason, /no accepted result after .* minutes; the worker was stopped and what it had committed was checked/u);
  await assert.rejects(engine.decide({ taskId: 'T2', action: 'extend', minutes: 1 }), /No decision is pending/u);
  const asks = readFileSync(join(repo, '.pi-supervisor', 'journal.jsonl'), 'utf8').split('\n').filter(line => line.includes('"decision_needed"')).length;
  assert.equal(asks, 2, 'each attempt is asked about once');
});

test('in local mode every task runs on this machine, several at once, with a shared folder here', async t => {
  const here = { name: LOCAL, usable: true, slots: 1, cpus: 8, agents: ['fake'], tags: ['macos', 'fake'] };
  const remote = { name: 'big', usable: true, slots: 8, cpus: 64, agents: ['fake'], tags: ['linux', 'fake'], target: 'big' };
  const { open, hc } = fixture(t, { machines: [here, remote], local: { slots: 3 } });
  const engine = await open();
  assert.deepEqual((await engine.machines()).map(row => [row.name, row.slots]), [[LOCAL, 3]]);
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1'), taskOf('T2'), taskOf('T3'), taskOf('T4', { depends: ['T1'] })] });
  const started = await engine.dispatch();
  assert.deepEqual(started.dispatched.map(row => row.machine), [LOCAL, LOCAL, LOCAL]);
  assert.match(started.mode, /^local/u);
  assert.ok(hc.started.every(({ argv }) => argv.some(word => word.startsWith('PSV_SHARED=') && word.includes('psv-shared'))));
  await engine.collect({ waitSeconds: 30 });
  await engine.collect({ waitSeconds: 30 });
  await engine.collect({ waitSeconds: 30 });
  const next = await engine.dispatch();
  assert.deepEqual(next.dispatched.map(row => [row.taskId, row.machine]), [['T4', LOCAL]]);
  await engine.collect({ waitSeconds: 30 });
  assert.equal((await engine.status()).complete, true);
});

test('a worker that ends its turn with nothing pushed is told to carry on, a limited number of times', async t => {
  // An agent that stays at its prompt after a turn: hc reports the end of the turn, not an exit.
  const turnEnds = (hc, times) => {
    const real = hc.wait.bind(hc);
    hc.sent = [];
    hc.send = async (terminal, text) => { hc.sent.push([terminal, text]); };
    hc.wait = async (terminal, ...rest) => (times-- > 0 ? { ended: true, reason: 'status', status: 'done', exit_code: null } : real(terminal, ...rest));
  };
  const first = fixture(t);
  turnEnds(first.hc, 1);
  const engine = await first.open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SLOW' })] });
  await engine.dispatch();
  assert.deepEqual((await engine.watch()).reason, 'ended', 'the turn that ended early is not news for the Supervisor');
  assert.equal(first.hc.sent.length, 1);
  assert.match(first.hc.sent[0][1], /task T1 is not finished: nothing has been pushed to psv\/\S+\/T1-a1\..*git push origin HEAD:refs\/heads\/psv/u);
  assert.equal((await engine.collect({ waitSeconds: 30 })).settled[0].outcome, 'done');
  assert.match(readFileSync(join(first.repo, '.pi-supervisor', 'journal.jsonl'), 'utf8'), /"type":"reminded","taskId":"T1","number":1,"reminders":1/u);

  // It never pushes: after the reminders are used up the attempt fails as before.
  const second = fixture(t, { budgets: { maxReminders: 2 } });
  turnEnds(second.hc, 5);
  const stuck = await second.open();
  await stuck.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_SILENT' })] });
  await stuck.dispatch();
  let settled = [];
  for (let round = 0; round < 4 && !settled.length; round++) settled = (await stuck.collect({ waitSeconds: 30 })).settled;
  assert.equal(second.hc.sent.length, 2);
  assert.match(settled[0].reason, /did not push|pushed no commits/u);
});

test('commits a stopped worker left unpushed are pushed for it and handed to the retry', async t => {
  const { open, hc, repo } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'Create T1.txt MODE_UNPUSHED', verify: 'test -f never.txt' })] });
  await engine.dispatch();
  const settled = (await engine.collect({ waitSeconds: 30 })).settled[0];
  assert.match(settled.reason, /did not push|pushed no commits/u);
  const first = hc.started[0].argv.at(-1).match(/on branch (psv\/\S+)\./u)[1];
  assert.equal(git(repo, 'show', `${first}:T1.txt`), 'done', 'the supervisor pushed the local commit');
  await engine.dispatch();
  assert.ok(hc.started[1].argv.at(-1).includes(`pushed unfinished work on branch ${first}`));
  await engine.collect({ waitSeconds: 30 });
});

test('a retry is handed the unfinished work the failed attempt pushed', async t => {
  const { open, hc, repo } = fixture(t);
  const engine = await open();
  await engine.writePlan({ goal: 'g', tasks: [taskOf('T1', { description: 'MODE_PARTIAL', verify: 'test -f never.txt' })] });
  await engine.dispatch();
  await engine.collect({ waitSeconds: 30 });
  await engine.dispatch();
  const first = hc.started[0].argv.at(-1).match(/on branch (psv\/\S+)\./u)[1];
  assert.match(hc.started[0].argv.at(-1), /after every finished step/u);
  assert.match(hc.started[0].argv.at(-1), /You have 60 minutes, counted from now/u);
  assert.doesNotMatch(hc.started[0].argv.at(-1), /unfinished work/u);
  assert.ok(hc.started[1].argv.at(-1).includes(`pushed unfinished work on branch ${first}`));
  assert.equal(git(repo, 'show', `${first}:part.txt`), 'part');
  await engine.collect({ waitSeconds: 30 });
});
