import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { appendFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { hash, requireThat } from './contract.mjs';
import { EXEC_MAX_SECONDS, LOCAL } from './hc.mjs';
import { discoverMachines, KNOWN_AGENTS } from './machines.mjs';
import { DEFAULT_TIER, evidencePath, normalizeObjective, normalizeRegression, OUTCOMES, parsePlan, renderPlan, testResults, TIERS, validateTasks } from './plan.mjs';

export const INTEGRATION = 'psv/integration';
// Where the code of an experiment that was not merged is kept, as psv/candidates/<task id>.
export const CANDIDATES = 'psv/candidates';
// Points at the commit with the best verified score so far, so it stays reachable and can be handed over at any time.
export const BEST = 'psv/best';
export const DEFAULT_BUDGETS = Object.freeze({
  maxAttempts: 3,        // per task between replans: one try plus two retries
  maxReplans: 3,         // consecutive plan rewrites after a failed task, without any task completing
  maxDispatches: 40,     // total workers started for this goal
  maxMinutes: 480,       // total time workers have spent running
  attemptMinutes: 60,    // one worker's time limit
  verifyMinutes: 15,     // one acceptance command's time limit
  blockedMinutes: 5,     // how long a worker may sit at a question before the attempt is given up
  decisionMinutes: 10,   // how long a worker past its time limit keeps running while the Supervisor decides about it
  maxExtendFactor: 2,    // extensions can take an attempt to at most this many times the limit it started with
  exploreShare: 0.5,     // with an objective, a finished plan is not the end until this share of the dispatch or time budget is used,
  offlineMinutes: 10,    // a worker's machine out of reach this long is taken as lost: the attempt is dropped and the task placed elsewhere
  maxReminders: 2,       // times a worker that ended its turn with nothing pushed is told to carry on, before the attempt fails
  maxHomeChecks: 2,      // failing checks on the user's own machine before a finished run completes anyway, with a warning
  maxStaleExperiments: 6, // or this many experiments in a row ended without earning a merge
});
// What each tier changes for a worker, from config.json tiers.<tier>: the agent, the model (passed with --model) and the
// time limit. Unset, the agent comes from `prefer` and the model from the agent's own command. The medium tier's default
// limit is budgets.attemptMinutes, so a configuration without tiers behaves as before.
// The longest a finished task's shared results may take to copy back.
export const SYNC_MAX_MINUTES = 60;
export const DEFAULT_TIER_MINUTES = Object.freeze({ lightest: 15, light: 30, tough: 120 });

// Puts `--model <model>` into an agent command: replaces one already there, or adds it right after the program, past any
// leading `env VAR=value` words, so flags that take the task text as their value stay last.
export function withModel(argv, model) {
  return withFlag(argv, '--model', model);
}

// Sets `flag value` in an agent command the same way withModel does.
function withFlag(argv, flag, value) {
  if (!value) return argv;
  const at = argv.indexOf(flag);
  if (at >= 0 && at + 1 < argv.length) return argv.map((word, index) => index === at + 1 ? value : word);
  let program = 0;
  while (program < argv.length && (argv[program] === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[program]))) program++;
  return [...argv.slice(0, program + 1), flag, value, ...argv.slice(program + 1)];
}

// How each agent is told its thinking level. An agent missing here is started without one: agy takes its level as part of
// the model name, such as "Gemini 4 Hydrogen (Low)", and refuses --effort for those models.
export const EFFORT_FLAGS = Object.freeze({
  claude: level => ['--effort', level],
  pi: level => ['--thinking', level],
  'pi-bolt': level => ['--thinking', level],
  codex: level => ['-c', `model_reasoning_effort="${level}"`],
});

// Puts the thinking level into an agent command, after the program like withModel.
export function withEffort(argv, agent, effort) {
  const flags = effort && EFFORT_FLAGS[agent]?.(effort);
  if (!flags) return argv;
  if (flags[0] !== '-c') return withFlag(argv, flags[0], flags[1]);
  let program = 0;
  while (program < argv.length && (argv[program] === 'env' || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(argv[program]))) program++;
  return [...argv.slice(0, program + 1), ...flags, ...argv.slice(program + 1)];
}

// Workers run unattended with every permission check off; the task text is appended as the last argument.
export const DEFAULT_AGENT_COMMANDS = Object.freeze({
  claude: ['claude', '--dangerously-skip-permissions'],
  codex: ['codex', '--dangerously-bypass-approvals-and-sandbox'],
  pi: ['pi', '--approve'],
  'pi-bolt': ['pi-bolt', '--approve'],
  agy: ['agy', '--dangerously-skip-permissions', '--prompt-interactive'],
  gemini: ['gemini', '--yolo', '--prompt-interactive'],
  opencode: ['opencode', '--auto', '--prompt'],
});
// What an agent can show right after launch instead of starting on its task. A trust or warning dialog is answered,
// because the operator chose to run workers with every permission; a sign-in screen cannot be answered by anyone here.
export const STARTUP_SCREENS = Object.freeze([
  { match: /Yes, I trust this folder/u, keys: ['down', 'enter'] },
  { match: /Yes, I accept/u, keys: ['down', 'enter'] },
  { match: /Trust this folder\?[\s\S]*1\. Trust and continue/u, keys: ['enter'] },
  { match: /Do you trust the (files|contents) in this (folder|directory)/iu, keys: ['enter'] },
  { match: /Sign in with ChatGPT|Select login method|Please run \/login|Sign in with Google|How would you like to authenticate|No models available|paste the authorization code|Please sign in to/iu,
    fail: 'is not signed in' },
  // An agent that refuses its own configuration or the model it was given will not get better by retrying the task.
  { match: /Error loading config|invalid model selection|is not recognized as a known model|^Error: model_providers/imu,
    fail: 'cannot start: its configuration or the model it was given is rejected' },
  // A spent quota is not permanent: the agent is set aside for an hour instead of for good.
  { match: /usage limit has been reached|hit your usage limit|usage limit reached|rate limit exceeded/iu,
    fail: 'has reached its usage limit', forMinutes: 60 },
]);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// How long the engine runs a task's acceptance command on the integration branch, before the task starts, to see that it
// does not already pass.
const PRECHECK_SECONDS = 120;

// The score on the last line of the objective's command: the line itself as a number, or the one number on a labelled
// line such as "OOF accuracy: 0.81452". A line with several numbers ("fold 5: 0.81") or a percentage is ambiguous, so
// it gives no score.
export function scoreOfLine(line) {
  const text = String(line ?? '').trim();
  if (text !== '' && Number.isFinite(Number(text))) return Number(text);
  if (text.includes('%')) return undefined;
  const found = text.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/giu) ?? [];
  return found.length === 1 && Number.isFinite(Number(found[0])) ? Number(found[0]) : undefined;
}
const identity = ['-c', 'user.name=pi-supervisor', '-c', 'user.email=pi-supervisor@localhost'];
const shq = value => `'${String(value).replaceAll("'", `'\\''`)}'`;
const tail = (text, limit = 1500) => (text.length > limit ? '…' + text.slice(-limit) : text).trim();

function command(file, args, { cwd, timeoutMs, env } = {}) {
  return new Promise(resolve => {
    execFile(file, args, { cwd, timeout: timeoutMs, env, maxBuffer: 32 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ code: error ? (typeof error.code === 'number' ? error.code : 1) : 0, stdout, stderr,
        timedOut: Boolean(error?.killed) });
    });
  });
}

// Names this repository's checkouts and copies on every machine. A run started now adds its own run ID (state.key), so
// a new run in a folder of the same path never meets what an earlier run left on a machine: an old repository copy
// rejects the new integration branch, and an old shared folder holds another run's results.
export const projectKeyOf = repo => `${basename(repo).toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 24)}-${hash(repo).slice(0, 8)}`;

// Owns the durable state of one goal in one git repository: the plan, every worker attempt, and the budgets.
// The supervising model can only reach machines and git through the operations returned here.
export async function createEngine({ repo, hc, config = {}, now = Date.now, discover = discoverMachines, workspaces }) {
  const budgets = { ...DEFAULT_BUDGETS, ...config.budgets };
  // A configured `prefer` list is also the whole set of agents workers may use; without one, any known agent will do.
  const prefer = config.prefer ?? KNOWN_AGENTS;
  // Agents the operator named for a tier are allowed as well, even when `prefer` leaves them out.
  const allowed = name => !config.prefer || config.prefer.includes(name) || TIERS.some(tier => tiers[tier].choices.some(choice => choice.agent === name));
  const agentCommands = { ...DEFAULT_AGENT_COMMANDS, ...config.agents };
  // Where worker checkouts live on each machine. The default is expanded by that machine's shell.
  const startupMs = config.startupMs ?? 4000;
  // A tier offers one or more agent/model choices: tiers.<tier>.choices, or a single tiers.<tier>.agent and .model. A choice
  // without an agent leaves it to `prefer`; a choice's own attemptMinutes overrides the tier's. `effort` is the thinking level.
  const tiers = Object.fromEntries(TIERS.map(name => {
    const { choices, agent, model, effort, ...rest } = config.tiers?.[name] ?? {};
    return [name, {
      attemptMinutes: name === DEFAULT_TIER ? budgets.attemptMinutes : DEFAULT_TIER_MINUTES[name],
      ...rest,
      choices: choices?.length ? choices.map(({ agent, model, effort, attemptMinutes }) => ({ agent, model, effort, attemptMinutes })) : [{ agent, model, effort }],
    }];
  }));
  // The choices of a tier to try for one task. Several choices share the work: the one with the fewest workers running goes
  // first, the listed order breaking ties. An agent named by the task or the caller is the only choice, with the tier's model
  // for it when the tier lists that agent.
  const choicesOf = (tier, fixed) => {
    if (fixed) return [tiers[tier].choices.find(choice => choice.agent === fixed) ?? { agent: fixed }];
    const using = choice => running().filter(attempt => attempt.tier === tier && attempt.agent === choice.agent && attempt.model === choice.model && attempt.effort === choice.effort).length;
    return tiers[tier].choices.map((choice, index) => ({ choice, index, load: using(choice) }))
      .sort((a, b) => a.load - b.load || a.index - b.index).map(entry => entry.choice);
  };
  // The tier the next attempt of a task runs at: the Supervisor's choice, raised by failures, never lowered by a later plan.
  const tierOf = row => TIERS[Math.min(TIERS.length - 1, Math.max(TIERS.indexOf(row.tier ?? DEFAULT_TIER), row.floor ?? 0))];
  const limitOf = attempt => attempt.limitMinutes ?? budgets.attemptMinutes;
  // The time limit is where the Supervisor decides about an attempt; this is where it ends whatever was decided.
  const hardLimitOf = attempt => (attempt.baseLimitMinutes ?? limitOf(attempt)) * budgets.maxExtendFactor;
  // Large files go to a shared folder instead of git (config.json shared: { machine, root, ssh }). The folder lives on one
  // machine; every other machine keeps a copy at the same path under its home, filled with rsync over ssh before a worker
  // starts, and sends back the folder of a task it finished. Each task writes only into its own subfolder.
  // Local mode (pi-supervisor --local): every worker runs on this machine, side by side in its own worktree, and the
  // shared folder is a plain folder here. config.local.slots says how many at once.
  const localOnly = config.local ? { slots: Number.isInteger(config.local.slots) && config.local.slots > 0 ? config.local.slots : undefined } : undefined;
  const findMachines = async options => {
    const listed = await discover({ ...options, localOnly: Boolean(localOnly) });
    // The probe is cached for hours; whether hc reaches the machine right now is not.
    const states = await reachability(true);
    const found = listed.map(machine => machine.usable && machine.name !== LOCAL && states[machine.name] && states[machine.name] !== 'connected'
      ? { ...machine, usable: false, reason: `offline: hc reports it ${states[machine.name]}` } : machine);
    if (!localOnly) return found;
    return found.filter(machine => machine.name === LOCAL).map(machine => ({ ...machine,
      slots: localOnly.slots ?? Math.max(2, Math.min(4, Math.floor((machine.cpus || 4) / 2))) }));
  };
  const shared = localOnly || config.shared?.machine ? {
    machine: localOnly ? LOCAL : config.shared.machine,
    path: undefined,   // set below, once the run's key is known
    ssh: localOnly ? undefined : config.shared?.ssh,
  } : undefined;
  // The folder in a shell command on the machine: a relative root is under the home folder.
  const sharedDir = () => shared.path.startsWith('/') ? shq(shared.path) : `"$HOME"/${shq(shared.path)}`;
  let sharedTarget = shared?.ssh ?? shared?.machine;
  // Files above this size may not be committed: they make every clone and merge slow, and belong in the shared folder.
  const maxFileMb = config.maxFileMb ?? 50;
  const workRoot = config.workRoot ? shq(config.workRoot) : '"$HOME/.pi-supervisor/work"';
  // A worker on a nearly full disk fails partway through (ENOSPC while installing dependencies) and wastes an attempt,
  // so a machine with less free space than this in its work folder gets no work until a later check finds enough.
  const minFreeGb = config.minFreeGb ?? 5;
  const LOW_DISK_RECHECK_MINUTES = 15;
  const directory = join(repo, '.pi-supervisor');
  const statePath = join(directory, 'state.json');
  const planPath = join(repo, 'plan.md');

  const git = async (args, options) => command('git', ['-C', repo, ...args], options);
  const gitOk = async (args, what) => {
    const result = await git(args);
    requireThat(result.code === 0, 'GIT_FAILED', `${what}: ${tail(result.stderr || result.stdout, 400)}`);
    return result.stdout.trim();
  };

  requireThat((await git(['rev-parse', '--show-toplevel'])).code === 0, 'NOT_A_REPOSITORY',
    `${repo} is not a git repository. Run pi-supervisor inside the project's git checkout.`);
  requireThat((await git(['rev-parse', '--verify', '-q', 'HEAD'])).code === 0, 'NO_COMMITS',
    'The repository needs at least one commit before work can be dispatched.');
  await mkdir(directory, { recursive: true });
  const exclude = resolve(repo, await gitOk(['rev-parse', '--git-path', 'info/exclude'], 'locate git exclude file'));
  const excluded = await readFile(exclude, 'utf8').catch(() => '');
  if (!excluded.split('\n').includes('.pi-supervisor/')) {
    await mkdir(dirname(exclude), { recursive: true });
    await appendFile(exclude, (excluded && !excluded.endsWith('\n') ? '\n' : '') + '.pi-supervisor/\n');
  }
  const origin = (await git(['remote', 'get-url', 'origin'])).stdout.trim() || undefined;
  let state;
  try { state = JSON.parse(await readFile(statePath, 'utf8')); } catch (error) {
    requireThat(error.code === 'ENOENT', 'CORRUPT_STATE', `Cannot read ${statePath}: ${error.message}`);
    const runId = randomBytes(2).toString('hex');
    state = { schema: 1, runId, key: `${projectKeyOf(repo)}-${runId}`, goal: '', tasks: [], attempts: [],
      counters: { dispatches: 0, replans: 0 }, createdAt: now() };
  }
  // A run recorded before keys carried the run ID keeps the name its checkouts already have.
  const projectKey = state.key ?? projectKeyOf(repo);
  if (shared) shared.path = `${String(config.shared?.root ?? 'psv-shared').replace(/\/+$/u, '')}/${projectKey}`;
  let warning;
  let queue = Promise.resolve();
  const exclusive = operation => {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  };

  const task = id => state.tasks.find(row => row.id === id);
  const running = () => state.attempts.filter(attempt => attempt.outcome === undefined);
  // Time a worker's machine was out of reach does not count, neither against its time limit nor the project's budget.
  const offlineMs = attempt => (attempt.offlineMs ?? 0) + (attempt.offlineSince ? (attempt.endedAt ?? now()) - attempt.offlineSince : 0);
  const elapsedMs = attempt => (attempt.endedAt ?? now()) - attempt.startedAt - offlineMs(attempt);
  const limitAt = attempt => attempt.startedAt + offlineMs(attempt) + limitOf(attempt) * 60_000;
  // Whether hc still reaches each machine (hc machine ls), asked at most every 15 seconds. This machine always counts as
  // reachable, and so does a machine hc reports no state for.
  let reach;
  async function reachability(fresh) {
    if (!fresh && reach && now() - reach.at < 15_000) return reach.states;
    const rows = await hc.machines?.().catch(() => undefined);
    reach = { at: now(), states: Object.fromEntries((rows ?? []).filter(row => row.state).map(row => [row.name, row.state])) };
    return reach.states;
  }
  const reachable = async (name, fresh) => name === LOCAL || ((await reachability(fresh))[name] ?? 'connected') === 'connected';
  // After a terminal there could not be waited on: hc may still call a machine connected that has just gone down, so it
  // is also asked to run a command there.
  const answers = async name => (await reachable(name, true))
    && (name === LOCAL || (await hc.exec(name, 'true', { timeoutMs: 20_000 }).catch(() => ({ code: 1 }))).code === 0);
  const journal = entry => appendFile(join(directory, 'journal.jsonl'), JSON.stringify({ at: now(), ...entry }) + '\n');

  async function save() {
    // plan.md may have been edited by hand since the engine last wrote it, e.g. while collect waited on workers: take the
    // edit in first, so writing the engine's view does not wipe it out.
    await takeHandEdits();
    const text = renderPlan({ ...state, overview: overview() });
    state.planDigest = hash(text);
    await writeFile(statePath + '.tmp', JSON.stringify(state, null, 2));
    await rename(statePath + '.tmp', statePath);
    await writeFile(planPath + '.tmp', text);
    await rename(planPath + '.tmp', planPath);
    publishStatus();
  }

  // Time counts only while workers run, so a plan picked up days later is not already over budget.
  const workerMinutes = () => Math.round(state.attempts.reduce((sum, attempt) => sum + elapsedMs(attempt), 0) / 60_000);

  // The project's herdr workspaces show this progress. Publishing is queued and never awaited: a slow or unreachable
  // machine must not hold up dispatching, and a failure only leaves the view out of date.
  let statusQueue = Promise.resolve();
  let lastStatus;
  function publishStatus() {
    const views = running().flatMap(attempt => attempt.workspaces ?? []);
    if (!workspaces?.publish || !views.length) return;
    const text = renderStatus();
    if (text === lastStatus) return;
    lastStatus = text;
    statusQueue = statusQueue.then(() => workspaces.publish(views, text)).catch(() => {});
  }

  function renderStatus() {
    const clock = at => new Date(at).toTimeString().slice(0, 5);
    const done = state.tasks.filter(row => row.status === 'done').length;
    const complete = state.tasks.length > 0 && done === state.tasks.length && !unexplored() && !notAtHome();
    const phase = complete ? 'complete' : state.stopped ? `stopped: ${state.stopped.reason}` : 'running';
    const width = Math.max(4, ...state.tasks.map(row => row.id.length));
    const lines = [
      `${basename(repo)}   ${phase}   ${done}/${state.tasks.length} tasks done`,
      `dispatches ${state.counters.dispatches}/${budgets.maxDispatches}   worker minutes ${workerMinutes()}/${budgets.maxMinutes}   updated ${clock(now())}`,
      '',
    ];
    for (const row of state.tasks) {
      const latest = state.attempts.filter(attempt => attempt.taskId === row.id).at(-1);
      const where = latest ? `${latest.machine}/${latest.agent} a${latest.number}${latest.tier ? ` ${latest.tier}` : ''}` : '';
      const detail = row.status === 'running' ? `${where}  since ${clock(latest.startedAt)}`
        : row.status === 'done' ? where
        : row.status === 'pending' && row.depends.some(id => task(id)?.status !== 'done')
          ? `waits for ${row.depends.filter(id => task(id)?.status !== 'done').join(', ')}`
          : row.note ?? '';
      const mark = { done: '✓', running: '▶', failed: '✗' }[row.status] ?? '·';
      lines.push(`${mark} ${row.id.padEnd(width)}  ${row.title}`);
      if (detail) lines.push(`  ${' '.repeat(width)}  ${detail}`);
    }
    return lines.join('\n') + '\n';
  }

  function stop(reason) {
    if (!state.stopped) state.stopped = { reason, at: now() };
  }

  function checkBudgets() {
    if (state.counters.dispatches >= budgets.maxDispatches) stop(`dispatch budget of ${budgets.maxDispatches} workers is used up`);
    if (workerMinutes() > budgets.maxMinutes) stop(`time budget of ${budgets.maxMinutes} worker minutes is used up`);
  }

  // Applies a new task list. Finished and running tasks are immutable; failed tasks named again get a fresh set of attempts.
  function applyPlan(goal, tasks, { human, spec, objective, regression }) {
    const incoming = validateTasks(tasks);
    const nextObjective = objective === undefined ? undefined : normalizeObjective(objective);
    const nextRegression = regression === undefined ? undefined : normalizeRegression(regression);
    const next = [];
    for (const row of incoming) {
      const existing = task(row.id);
      // The tier raised by failures stays, unless the task itself was rewritten (new description or acceptance command):
      // then it is new work, and the plan's tier for it counts again.
      const rewritten = existing && (existing.description !== row.description || existing.verify !== row.verify);
      if (existing && ['done', 'running'].includes(existing.status)) next.push(existing);
      else next.push({ ...row, status: 'pending', attemptsUsed: existing?.status === 'failed' ? 0 : existing?.attemptsUsed ?? 0,
        ...(existing?.floor && !rewritten ? { floor: existing.floor } : {}),
        ...(existing?.note && existing.status !== 'failed' ? { note: existing.note } : {}) });
    }
    for (const existing of state.tasks) {
      if (['done', 'running'].includes(existing.status) && !next.includes(existing)) next.push(existing);
    }
    validateTasks(next);
    if (!human && state.tasks.some(row => row.status === 'failed')) {
      state.counters.replans++;
      if (state.counters.replans > budgets.maxReplans) {
        stop(`the plan was rewritten ${budgets.maxReplans} times after failures without any task completing`);
      }
    }
    state.tasks = next;
    if (nextObjective) state.objective = nextObjective;
    // Tests seen passing are compared only under the same command.
    if (nextRegression) {
      if (state.regression?.command !== nextRegression.command) delete state.passing;
      state.regression = nextRegression;
    }
    if (goal !== undefined) {
      requireThat(typeof goal === 'string' && goal.trim() && goal.length <= 8000, 'INVALID_PLAN', 'The goal must be non-empty text');
      state.goal = goal.trim();
    }
    requireThat(state.goal, 'INVALID_PLAN', 'The first plan must state the goal');
    if (spec !== undefined) {
      requireThat(typeof spec === 'string' && spec.length <= 16000, 'INVALID_PLAN', 'The spec must be text of at most 16000 characters');
      state.spec = spec.trim();
    }
  }

  // Takes a plan.md that already existed, or one edited by hand since the engine last wrote it, into the state without
  // writing anything back. Returns 'adopted', 'rejected' (saved aside as plan.md.rejected) or undefined when unchanged.
  async function takeHandEdits() {
    let text;
    try { text = await readFile(planPath, 'utf8'); } catch { return undefined; }
    if (hash(text) === state.planDigest) return undefined;
    // Handled once: the save that follows must not take the same text again.
    state.planDigest = hash(text);
    try {
      const parsed = parsePlan(text);
      requireThat(parsed.tasks.length, 'INVALID_PLAN', 'plan.md has no tasks');
      const fresh = state.tasks.length === 0;
      applyPlan(parsed.goal || state.goal || undefined, parsed.tasks, { human: true, spec: parsed.spec, objective: parsed.objective, regression: parsed.regression });
      if (fresh) {
        // A hand-written plan may already mark work as finished.
        for (const row of parsed.tasks) if (row.status === 'done') task(row.id).status = 'done';
      }
      warning = undefined;
      await journal({ type: 'plan_adopted', tasks: state.tasks.length });
      return 'adopted';
    } catch (error) {
      await writeFile(planPath + '.rejected', text);
      warning = `plan.md was edited but could not be read (${error.message}). Your version is saved as plan.md.rejected.`;
      return 'rejected';
    }
  }

  async function adoptPlanFile() {
    const taken = await takeHandEdits();
    if (taken === 'adopted' || (taken === 'rejected' && state.goal)) await save();
  }

  async function ensureIntegration() {
    if ((await git(['rev-parse', '--verify', '-q', `refs/heads/${INTEGRATION}`])).code !== 0) {
      const remote = origin && (await git(['fetch', '-q', 'origin', `+refs/heads/${INTEGRATION}:refs/remotes/origin/${INTEGRATION}`])).code === 0;
      await gitOk(['branch', INTEGRATION, remote ? `origin/${INTEGRATION}` : 'HEAD'], 'create integration branch');
    }
    if (origin) await gitOk(['push', '-q', 'origin', `refs/heads/${INTEGRATION}:refs/heads/${INTEGRATION}`], 'publish integration branch');
  }

  // How a machine and the supervisor each reach the repository. Without a shared origin, a machine reached over ssh
  // gets its own bare copy, which the supervisor pushes to and fetches from.
  function route(machine) {
    if (origin) return { worker: shq(machine.hub ?? origin), supervisor: origin };
    if (machine.name === LOCAL) return { worker: shq(repo) };
    if (!machine.target) return { reason: 'the repository has no origin remote and this machine has no ssh address to copy it to' };
    const copy = `.pi-supervisor/hub/${projectKey}.git`;
    return { worker: `"$HOME"/${shq(copy)}`, supervisor: `ssh://${machine.target}/~/${copy}`, create: true };
  }

  // Baseline first: while the plan's baseline task (the first complete, end-to-end version of the deliverable) is not
  // accepted, only it and the tasks it depends on may run. Everything else would build on a trunk that delivers nothing.
  const openBaseline = () => state.tasks.find(row => row.kind === 'baseline' && row.status !== 'done');
  const prerequisitesOf = id => {
    const seen = new Set();
    const visit = at => { for (const dep of [...(task(at)?.depends ?? []), ...(task(at)?.dependsMerged ?? [])]) if (!seen.has(dep)) { seen.add(dep); visit(dep); } };
    visit(id);
    return seen;
  };
  const heldForBaseline = row => {
    const baseline = openBaseline();
    return Boolean(baseline) && baseline.id !== row.id && !prerequisitesOf(baseline.id).has(row.id);
  };
  // `depends` asks for a finished task (for an experiment: its evidence); `dependsMerged` asks for its code on the
  // integration branch as well.
  const merged = id => task(id)?.status === 'done' && task(id).integrated !== false;
  const ready = row => row.status === 'pending' && row.depends.every(id => task(id)?.status === 'done')
    && (row.dependsMerged ?? []).every(merged) && !heldForBaseline(row);
  const waitsFor = row => [...row.depends.filter(id => task(id)?.status !== 'done'),
    ...(row.dependsMerged ?? []).filter(id => !merged(id)).map(id => task(id)?.status === 'done' ? `the code of ${id}, which finished without being merged` : id),
    ...(heldForBaseline(row) ? [`the baseline ${openBaseline().id}`] : [])];

  function chooseMachine(row, machines, wanted, wantedAgent) {
    const load = name => running().filter(attempt => attempt.machine === name).length;
    const reasons = [];
    const candidates = [];
    for (const machine of machines) {
      if (wanted && machine.name !== wanted) continue;
      const fail = reason => reasons.push(`${machine.name}: ${reason}`);
      if (!machine.usable) { fail(machine.reason); continue; }
      if (route(machine).reason) { fail(route(machine).reason); continue; }
      const missing = row.needs.filter(need => !machine.tags.includes(need));
      if (missing.length) { fail(`lacks ${missing.join(', ')}`); continue; }
      const broken = name => {
        const key = `${machine.name}/${name}`;
        if (state.unusableUntil?.[key] && now() >= state.unusableUntil[key]) { delete state.unusable[key]; delete state.unusableUntil[key]; }
        return state.unusable?.[key];
      };
      const named = row.agent ?? wantedAgent;
      const agent = named ?? prefer.find(name => machine.agents.includes(name) && !broken(name));
      if (agent && !allowed(agent)) { fail(`agent ${agent} is not one the operator allows (${prefer.join(', ')})`); continue; }
      if (agent && broken(agent)) { fail(`${agent} ${broken(agent)}`); continue; }
      if (!agent || (KNOWN_AGENTS.includes(agent) && !config.agents?.[agent] && !machine.agents.includes(agent))) {
        fail(`agent ${named ?? '(any)'} is not installed`); continue;
      }
      // Checked after the agent, so 'busy' or short of disk means the machine could run this agent once it has room.
      if (load(machine.name) >= machine.slots) { fail('busy'); continue; }
      if (state.lowDisk?.[machine.name] && now() >= state.lowDisk[machine.name].until) delete state.lowDisk[machine.name];
      if (state.lowDisk?.[machine.name]) {
        const { freeGb, until } = state.lowDisk[machine.name];
        fail(`only ${freeGb} GB free in its work folder (needs ${minFreeGb}); checked again after ${new Date(until).toTimeString().slice(0, 5)}`);
        continue;
      }
      candidates.push({ machine, agent, load: load(machine.name) });
    }
    candidates.sort((a, b) => a.load - b.load || b.machine.cpus - a.machine.cpus);
    return { choice: candidates[0], reasons };
  }

  function workerPrompt(row, branch, sharedPath, carried, limitMinutes) {
    const previous = state.attempts.filter(attempt => attempt.taskId === row.id && attempt.outcome === 'failed').at(-1);
    return [
      `You are a worker on task ${row.id}: ${row.title}`,
      '', `Overall goal of the project: ${state.goal}`,
      ...(state.spec ? ['', 'Project spec, shared by every task (follow it where your task touches it):', state.spec] : []),
      '', row.description || '(no further description)',
      '', 'Rules:',
      `- Work only inside the current directory. It is a git worktree on branch ${branch}.`,
      '- Do not start other agents and do not touch other branches.',
      `- Do not read, search or change anything outside the current directory${sharedPath ? ' and the shared folder below' : ''}. If a tool you need is missing, say so in BLOCKED.md instead of hunting for it across the machine.`,
      ...(sharedPath ? [
        `- Large files (datasets you download, model weights, checkpoints, caches, any file over ${maxFileMb} MB) go in the shared folder, never in git: write them only under $PSV_SHARED/${row.id}/ (now ${sharedPath}/${row.id}).`,
        '- Outputs of finished tasks are in $PSV_SHARED/<their task id>/. Read them there; do not change another task\'s folder.',
        '- Code you commit must find these files through the PSV_SHARED environment variable, not a fixed path, because the folder is elsewhere on each machine.',
        `- Files only this run needs, such as checkpoints, virtual environments, downloaded weights and caches, go under $PSV_SHARED/${row.id}/local/. That folder stays on this machine and is never copied, so keep there nothing a later task must read: put predictions and other results directly in $PSV_SHARED/${row.id}/.`,
      ] : [`- Do not commit any file over ${maxFileMb} MB; leave large outputs out of git with .gitignore.`]),
      `- The supervisor will merge your branch and, on this machine, run this acceptance command: ${row.verify}`,
      '- Run that command yourself before finishing.',
      ...(row.kind === 'experiment' ? [
        `- This task is an experiment: it is finished when you ran it as described and committed its evidence, whatever the result. Write ${evidencePath(row.id)} as one JSON object with: "hypothesis" (what was tried and expected), "evaluation_protocol" (data, split, seed, metric), "baseline_metrics" and "metrics" (objects of numbers you measured, on the same protocol), "outcome" ("positive", "negative" or "inconclusive"), "artifacts" (paths of large outputs${sharedPath ? ` under $PSV_SHARED/${row.id}/` : ''}), "reproduction_command" (one command that repeats the run) and "conclusion" (what was learned and what you would try next).`,
        '- A result worse than the baseline is a valid negative result: report it as measured and stop. Do not keep tuning to turn it positive, and do not change the evaluation to make it look better. The supervisor measures the result itself; your code is merged only if it earns it, and is otherwise kept on a branch with your evidence.',
        ...(state.objective ? [`- Leave the candidate switched on by default in your branch, even when you measured it worse: the engine runs ${state.objective.command} on your branch exactly as it is, with no flags, and that run is the only result that counts. If you tried several variants, make the best one the default. A flag, setting or default that turns the candidate off means the engine measures the old pipeline, and a branch that scores exactly what the integration branch scores is refused unless the evidence gives "same_score_reason": why the candidate, switched on, really gives the same score.`] : []),
      ] : []),
      ...(state.objective ? [`- The project's score command is: ${state.objective.command}. Its last line of output must be the ${state.objective.metric} as a bare number and nothing else (for example 0.8145, not "accuracy: 0.8145"); print any other text before it or to stderr.`] : []),
      ...(state.objective?.deliverable ? [`- The project's score is measured with: ${state.objective.command}. If your change alters that score, regenerate ${state.objective.deliverable} with your code and commit it in the same branch, so the two always agree; a branch that changes the score but leaves that file as it was is refused.`] : []),
      ...(state.tasks.some(other => other.outcome) ? [`- Evidence of finished experiments is in experiments/<task id>.json. Code of an experiment that was not merged is on the branch ${CANDIDATES}/<task id>: git fetch -q origin ${CANDIDATES}/<task id> && git merge FETCH_HEAD (or read it with git show).`] : []),
      '- Leave the repository so a person can keep developing it: commit source, tests and small configuration only. Never commit installed dependencies, build outputs, logs, caches or local databases; list them in .gitignore.',
      ...(state.regression ? [`- The engine runs ${state.regression.command} on the merged result: every test that passed on the integration branch must still pass, or nothing is merged. Run it yourself before you push.`] : []),
      '- Run long commands such as training in the foreground and wait until they finish, however long they take. Never leave work running in the background or end your turn to wait for a notification: when you stop, your task is over, and whatever is not committed and pushed is lost.',
      ...(limitMinutes ? [`- You have ${limitMinutes} minutes, counted from now; then you are stopped. Plan for that: commit and push a first complete result that passes the acceptance command well inside the first half of the time, and only then improve it. Do not spend the time on broad searches (hyperparameter grids, many variants) the task does not ask for, and keep every long command well inside the time left. When less than a fifth of the time is left, stop improving: make sure the best result is committed and pushed.`] : []),
      `- Commit and push with the push command below after every finished step (the first working result, each model, candidate or module), not only at the end. If you run out of time, what is pushed is handed to the next attempt.`,
      `- When finished, commit everything and run: git push origin HEAD:refs/heads/${branch}`,
      '- If you cannot finish, write the reason to BLOCKED.md, commit it and push the same way. Do not wait for answers; nobody is watching.',
      ...(previous ? ['', `The previous attempt failed: ${previous.reason}`] : []),
      ...(carried ? [`The previous attempt pushed unfinished work on branch ${carried}. Start by taking it over: git fetch -q origin ${carried} && git merge --no-edit FETCH_HEAD (delete BLOCKED.md if it comes along). Keep what is finished and do only what is left.`] : []),
    ].join('\n');
  }

  // The branch of the task's last failed attempt, when it pushed commits beyond the integration branch, made available to
  // the new attempt's machine so the worker can take over what was finished (a timeout often ends work half done).
  async function carryOver(row, fetchFrom) {
    const previous = state.attempts.filter(attempt => attempt.taskId === row.id && attempt.outcome === 'failed').at(-1);
    if (!previous || previous.lost) return undefined;
    const source = previous.fetchFrom ?? origin;
    const ref = source ? `refs/remotes/psv-worker/${previous.branch}` : `refs/heads/${previous.branch}`;
    if (source && (await git(['fetch', '-q', source, `+refs/heads/${previous.branch}:${ref}`])).code !== 0) return undefined;
    const ahead = await git(['rev-list', '--count', `refs/heads/${INTEGRATION}..${ref}`]);
    if (ahead.code !== 0 || !(Number(ahead.stdout.trim()) > 0)) return undefined;
    if (fetchFrom && (await git(['push', '-q', '-f', fetchFrom, `${ref}:refs/heads/${previous.branch}`])).code !== 0) return undefined;
    return previous.branch;
  }

  async function startAttempt(row, { machine, agent }, tier, option = {}) {
    const number = state.attempts.filter(attempt => attempt.taskId === row.id).length + 1;
    const slug = row.id.toLowerCase().replace(/[^a-z0-9_-]/gu, '-').slice(0, 18);
    const branch = `psv/${state.runId}/${row.id}-a${number}`;
    const { worker: hub, supervisor: fetchFrom, create } = route(machine);
    if (create) {
      const made = await hc.exec(machine.name, `[ -d ${hub} ] || git init -q --bare ${hub}`, { timeoutMs: 60_000 });
      requireThat(made.code === 0, 'SETUP_FAILED', `Could not create the repository copy on ${machine.name}: ${tail(made.stderr || made.stdout, 400)}`);
    }
    if (fetchFrom && fetchFrom !== origin) {
      await gitOk(['push', '-q', fetchFrom, `refs/heads/${INTEGRATION}:refs/heads/${INTEGRATION}`], `copy the integration branch to ${machine.name}`);
      // Unmerged experiment code travels the same way, for a task that takes it up.
      if (state.tasks.some(other => other.integrated === false)) await git(['push', '-q', '-f', fetchFrom, `refs/heads/${CANDIDATES}/*:refs/heads/${CANDIDATES}/*`]);
    }
    const carried = await carryOver(row, fetchFrom);
    const setup = [
      'set -e', ...(machine.path ? [`PATH=${shq(machine.path)}`, 'export PATH'] : []), `root=${workRoot}/${shq(projectKey)}`, 'mkdir -p "$root/wt"',
      `free=$(df -Pk "$root" | awk 'NR == 2 { print int($4 / 1048576) }')`,
      `[ "\${free:-0}" -ge ${Number(minFreeGb)} ] || { echo "PSV_LOW_DISK $free"; exit 3; }`,
      ...(shared ? [
        `shared=${sharedDir()}`, `mkdir -p "$shared"/${shq(row.id)}`,
        ...(machine.name === shared.machine || !(await reachable(shared.machine, true)) ? [] : [
          `ssh -o BatchMode=yes ${shq(sharedTarget)} mkdir -p ${shq(shared.path)} || { echo "PSV_SHARED_FAILED cannot reach ${sharedTarget}"; exit 4; }`,
          `rsync -a --exclude='/*/local/' -e 'ssh -o BatchMode=yes' ${shq(`${sharedTarget}:${shared.path}/`)} "$shared/" || { echo "PSV_SHARED_FAILED rsync from ${sharedTarget}"; exit 4; }`,
        ]),
        'echo "PSV_SHARED_DIR=$(cd "$shared" && pwd)"',
      ] : []),
      `[ -d "$root/repo/.git" ] || git clone -q ${hub} "$root/repo"`,
      'cd "$root/repo"', `git remote set-url origin ${hub}`, 'git fetch -q --prune origin',
      `wt="$root/wt/"${shq(`${state.runId}-${slug}-a${number}`)}`,
      // A launch that was abandoned before it counted as an attempt may have left this path behind.
      'git worktree remove --force "$wt" >/dev/null 2>&1 || true', 'rm -rf "$wt"', 'git worktree prune',
      `git worktree add -q -B ${shq(branch)} "$wt" ${shq(`origin/${INTEGRATION}`)}`,
      'printf "%s" "$wt"',
    ].join('\n');
    const prepared = await hc.exec(machine.name, setup, { timeoutMs: 300_000 });
    const low = /PSV_LOW_DISK (\d*)/u.exec(prepared.stdout);
    if (low) {
      const freeGb = Number(low[1]) || 0;
      (state.lowDisk ??= {})[machine.name] = { freeGb, until: now() + LOW_DISK_RECHECK_MINUTES * 60_000 };
      await journal({ type: 'machine_low_disk', machine: machine.name, freeGb, minFreeGb });
      await save();
      throw Object.assign(new Error(`${machine.name} has only ${freeGb} GB free in its work folder (needs ${minFreeGb})`), { code: 'AGENT_UNUSABLE' });
    }
    const sharedFailed = /PSV_SHARED_FAILED (.*)/u.exec(prepared.stdout);
    requireThat(!sharedFailed, 'SETUP_FAILED', `Could not copy the shared folder to ${machine.name}: ${sharedFailed?.[1]}: ${tail(prepared.stderr, 300)}`);
    requireThat(prepared.code === 0 && prepared.stdout.trim().split('\n').at(-1).startsWith('/'), 'SETUP_FAILED',
      `Could not prepare a worktree on ${machine.name}: ${tail(prepared.stderr || prepared.stdout, 400)}`);
    const worktree = prepared.stdout.trim().split('\n').at(-1);
    const sharedPath = /^PSV_SHARED_DIR=(.+)$/mu.exec(prepared.stdout)?.[1];
    // The worker gets the machine's login PATH so the agent and the project's own tools are found.
    // The choice's model belongs to the choice's agent; any other agent keeps the model of its own command.
    // A retry never gets less time than an earlier attempt of the task had, whatever its tier's own limit. Running out of
    // time does not by itself buy more: the Supervisor, having seen what the attempt got done, names the minutes when it
    // dispatches the task again (up to the tier's limit times maxExtendFactor).
    const earlier = state.attempts.filter(attempt => attempt.taskId === row.id && attempt.outcome === 'failed');
    const earned = Math.max(0, ...earlier.map(attempt => attempt.baseLimitMinutes ?? limitOf(attempt)));
    const tierMinutes = option.attemptMinutes ?? tiers[tier].attemptMinutes;
    const asked = Number(option.minutes);
    const limitMinutes = asked > 0 ? Math.min(asked, tierMinutes * budgets.maxExtendFactor) : Math.max(tierMinutes, earned);
    const own = !option.agent || option.agent === agent;
    const model = own ? option.model : undefined;
    const effort = own ? option.effort : undefined;
    const environment = [...(machine.path ? [`PATH=${machine.path}`] : []), ...(sharedPath ? [`PSV_SHARED=${sharedPath}`] : [])];
    const argv = [...(environment.length ? ['env', ...environment] : []), ...withEffort(withModel(agentCommands[agent] ?? [agent], model), agent, effort), workerPrompt(row, branch, sharedPath, carried, limitMinutes)];
    const started = await hc.start({ machine: machine.name, name: `psv-${state.runId}-${slug}-a${number}`, cwd: worktree, argv,
      // herdr shows every new agent terminal as a tab in whatever workspace the user has focused; this label keeps
      // workers out of the user's own workspaces, so they appear only in the task's workspace opened below.
      labels: { 'psv.project': projectKey, 'psv.task': row.id, 'herdr-native.hidden': '1' } });
    // Look at the fresh terminal a few times: answer dialogs, and give up at once on a screen nobody can get past.
    for (let look = 0, clean = 0; look < 6 && clean < 2; look++) {
      await sleep(startupMs);
      const screen = await hc.read(started.address, 0).catch(() => '');
      // An agent that quits at once with an error (a broken configuration, an unknown flag) never ran the task: set it
      // aside for an hour like a spent quota, instead of using up an attempt and raising the task's tier.
      const info = await hc.get?.(started.address).catch(() => undefined);
      const quit = info?.state === 'finished' && info.exit_code ? {
        fail: `quit at start with exit code ${info.exit_code}: ${tail(screen.trim().split('\n').slice(-2).join(' '), 200)}`, forMinutes: 60 } : undefined;
      const rule = quit ?? STARTUP_SCREENS.find(candidate => candidate.match.test(screen));
      if (!rule) { clean++; continue; }
      clean = 0;
      if (rule.fail) {
        await hc.kill(started.address);
        (state.unusable ??= {})[`${machine.name}/${agent}`] = rule.fail;
        if (rule.forMinutes) (state.unusableUntil ??= {})[`${machine.name}/${agent}`] = now() + rule.forMinutes * 60_000;
        await journal({ type: 'agent_unusable', machine: machine.name, agent, reason: rule.fail });
        await save();
        throw Object.assign(new Error(`${agent} on ${machine.name} ${rule.fail}`), { code: 'AGENT_UNUSABLE' });
      }
      await hc.keys(started.address, rule.keys).catch(() => {});
    }
    const attempt = { taskId: row.id, number, machine: machine.name, agent, tier, ...(model ? { model } : {}), ...(effort ? { effort } : {}), limitMinutes, baseLimitMinutes: limitMinutes, branch, worktree, terminal: started.address, startedAt: now(),
      ...(fetchFrom ? { fetchFrom } : {}), ...(sharedPath ? { shared: sharedPath } : {}) };
    const opened = await workspaces?.open({ machine, project: basename(repo), label: row.id, worktree, terminal: started.address }).catch(() => []);
    if (opened?.length) attempt.workspaces = opened;
    state.attempts.push(attempt);
    state.counters.dispatches++;
    state.startedAt ??= now();
    row.status = 'running';
    row.attemptsUsed = (row.attemptsUsed ?? 0) + 1;
    delete row.note;
    await journal({ type: 'dispatched', ...attempt });
    await save();
    return attempt;
  }

  // Runs the acceptance command in the local scratch checkout. A check that starts a server gets a port nobody else uses.
  async function checkHere(row, attempt, scratch, line = row.verify, timeoutMs = budgets.verifyMinutes * 60_000) {
    const port = await new Promise(resolve => {
      const probe = createServer().listen(0, '127.0.0.1', () => { const { port: free } = probe.address(); probe.close(() => resolve(free)); });
    });
    return command('/bin/sh', ['-c', line], { cwd: scratch, timeoutMs,
      env: { ...process.env, PSV_PORT: String(port), PORT: String(port), ...(attempt.shared ? { PSV_SHARED: attempt.shared } : {}) } });
  }

  // Runs the acceptance command on the machine the worker used, which by construction has what the task needs (a GPU,
  // Linux, a tool). The merged commit travels there through the machine's repository copy; the worker's own checkout
  // is not used. The command's exit code decides, as it does locally.
  // An acceptance command that already passes on the integration branch checks nothing the task adds: a worker could
  // do nothing and be accepted. It is run here, on the integration branch as it stands, before the task's first worker
  // starts (for at most PRECHECK_SECONDS; a slower or failing command is fine). Experiments, whose evidence cannot exist
  // yet, and refactors, which are meant to change nothing visible, are not checked. Returns the command's output when
  // it passes.
  async function passesAlready(row) {
    if (['experiment', 'refactor'].includes(row.kind)) return undefined;
    const key = hash(row.verify);
    if (row.precheck === key) return undefined;
    const here = join(directory, 'verify', `${row.id}-before`);
    await git(['worktree', 'remove', '--force', here]);
    await rm(here, { recursive: true, force: true });
    await gitOk(['worktree', 'add', '-q', '--detach', here, `refs/heads/${INTEGRATION}`], 'create a checkout of the integration branch');
    let run;
    try { run = await checkHere(row, {}, here, row.verify, PRECHECK_SECONDS * 1000); } finally { await git(['worktree', 'remove', '--force', here]); }
    if (run.code === 0 && !run.timedOut) return run.stdout + run.stderr;
    row.precheck = key;
    return undefined;
  }

  async function checkOn(row, attempt, merged, line = row.verify) {
    const machine = (await findMachines({ hc, now })).find(candidate => candidate.name === attempt.machine);
    if (!machine) return { code: 1, stdout: '', stderr: `${attempt.machine} is no longer in hc` };
    const { worker: hub, supervisor: pushTo } = route(machine);
    const ref = `refs/heads/psv-verify/${state.runId}/${row.id}-a${attempt.number}`;
    if (pushTo) await gitOk(['push', '-q', '-f', pushTo, `${merged}:${ref}`], `send the merged result to ${machine.name}`);
    // The command and the checkout around it must fit in one hc exec, which hc caps at ten minutes.
    const seconds = Math.min(budgets.verifyMinutes * 60, EXEC_MAX_SECONDS - 60);
    const script = [
      ...(machine.path ? [`PATH=${shq(machine.path)}`, 'export PATH'] : []), `root=${workRoot}/${shq(projectKey)}`,
      `[ -d "$root/repo/.git" ] || git clone -q ${hub} "$root/repo"`, 'cd "$root/repo" || exit 97',
      `git fetch -q origin ${shq(`+${ref}:refs/psv-verify/check`)} || exit 97`,
      `dir="$root/verify/"${shq(`${state.runId}-${row.id}-a${attempt.number}`.replace(/[^A-Za-z0-9_-]/gu, '-'))}`,
      'git worktree remove --force "$dir" >/dev/null 2>&1; rm -rf "$dir"; git worktree prune',
      'git worktree add -q --detach "$dir" refs/psv-verify/check || exit 97',
      'cd "$dir"',
      ...(attempt.shared ? [`PSV_SHARED=${shq(attempt.shared)}`, 'export PSV_SHARED'] : []),
      `PSV_PORT=$(python3 -c 'import socket; s=socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])' 2>/dev/null || echo $((20000 + $$ % 20000)))`,
      'PORT=$PSV_PORT; export PSV_PORT PORT',
      `if command -v timeout >/dev/null 2>&1; then timeout ${seconds} sh -c ${shq(line)}; else sh -c ${shq(line)}; fi`,
      'code=$?',
      'cd "$root/repo"; git worktree remove --force "$dir" >/dev/null 2>&1; rm -rf "$dir"; git worktree prune',
      'exit $code',
    ].join('\n');
    const result = await hc.exec(machine.name, script, { timeoutMs: (seconds + 60) * 1000 })
      .catch(error => ({ code: 1, stdout: '', stderr: error.message }));
    if (pushTo) await git(['push', '-q', pushTo, '--delete', ref]);
    return { ...result, timedOut: result.code === 124 };
  }

  // Files over maxFileMb that the branch adds anywhere in its history, as "path (N MB)".
  async function tooLarge(ref) {
    const listed = await command('sh', ['-c', `git rev-list --objects ${shq(`refs/heads/${INTEGRATION}..${ref}`)} | git cat-file --batch-check='%(objecttype) %(objectsize) %(rest)'`], { cwd: repo });
    return listed.stdout.split('\n').map(line => /^blob (\d+) (.*)$/u.exec(line)).filter(match => match && Number(match[1]) > maxFileMb * 1048576)
      .map(match => `${match[2] || '(unnamed)'} (${Math.round(Number(match[1]) / 1048576)} MB)`).slice(0, 5);
  }

  // Sends a finished task's shared subfolder, without its local/ part, from its machine to the machine holding the shared
  // folder. It runs in a hidden terminal of its own rather than through hc exec, which stops after ten minutes, so a large
  // result can take as long as SYNC_MAX_MINUTES.
  async function sendShared(row, attempt, { defer = true } = {}) {
    if (!shared || !attempt.shared || attempt.machine === shared.machine) return { ok: true };
    // The machine holding the shared folder may be down. The result stays on the worker's machine and is copied when
    // both are reachable again (flushShared), so a machine failure does not fail work that is otherwise done.
    if (defer && !(await reachable(shared.machine, true))) {
      (state.pendingShared ??= []).push({ taskId: row.id, machine: attempt.machine, shared: attempt.shared, number: attempt.number });
      await journal({ type: 'shared_deferred', taskId: row.id, machine: attempt.machine, home: shared.machine });
      return { ok: true };
    }
    const failed = detail => ({ ok: false, reason: `could not copy $PSV_SHARED/${row.id} from ${attempt.machine} to ${sharedTarget}: ${detail}` });
    const script = [
      `[ -d ${shq(`${attempt.shared}/${row.id}`)} ] || exit 0`,
      `rsync -a --exclude=/local/ -e 'ssh -o BatchMode=yes' ${shq(`${attempt.shared}/${row.id}/`)} ${shq(`${sharedTarget}:${shared.path}/${row.id}/`)}`,
    ].join('\n');
    let terminal;
    try {
      terminal = (await hc.start({ machine: attempt.machine, name: `psv-${state.runId}-sync-${row.id.toLowerCase().replace(/[^a-z0-9_-]/gu, '-').slice(0, 12)}-a${attempt.number}`,
        cwd: attempt.shared, argv: ['sh', '-c', script], labels: { 'psv.project': projectKey, 'herdr-native.hidden': '1' } })).address;
      const deadline = now() + SYNC_MAX_MINUTES * 60_000;
      for (;;) {
        const waited = await hc.wait(terminal, 540);
        if (waited.reason !== 'timeout') break;
        if (now() > deadline) return failed(`still copying after ${SYNC_MAX_MINUTES} minutes`);
      }
      const info = await hc.get?.(terminal).catch(() => undefined);
      if (info?.exit_code) return failed(`rsync exited ${info.exit_code}: ${tail(await hc.read(terminal, 10).catch(() => ''), 400)}`);
      return { ok: true };
    } catch (error) {
      return failed(error.message);
    } finally {
      if (terminal) await hc.kill(terminal);
    }
  }

  // Merges the worker's branch into a scratch checkout of the integration branch and runs the acceptance command there.
  // Nothing the worker says is trusted: only the pushed commits and the command's exit code count.
  async function verify(row, attempt) {
    // Attempts recorded before per-machine copies existed were always fetched from origin.
    const source = attempt.fetchFrom ?? origin;
    const ref = source ? `refs/remotes/psv-worker/${attempt.branch}` : `refs/heads/${attempt.branch}`;
    if (source && (await git(['fetch', '-q', source, `+refs/heads/${attempt.branch}:${ref}`])).code !== 0) {
      return { ok: false, reason: 'the worker did not push its branch' };
    }
    const ahead = await git(['rev-list', '--count', `refs/heads/${INTEGRATION}..${ref}`]);
    if (ahead.code !== 0 || Number(ahead.stdout.trim()) === 0) return { ok: false, reason: 'the worker pushed no commits' };
    const big = await tooLarge(ref);
    if (big.length) {
      const where = shared ? `put it under $PSV_SHARED/${row.id}/ instead` : 'leave it out of git';
      return { ok: false, reason: `the branch commits files over ${maxFileMb} MB (${big.join(', ')}); remove them from the branch's history and ${where}` };
    }
    const scratch = join(directory, 'verify', `${row.id}-a${attempt.number}`);
    await git(['worktree', 'remove', '--force', scratch]);
    await rm(scratch, { recursive: true, force: true });
    await gitOk(['worktree', 'add', '-q', '--detach', scratch, `refs/heads/${INTEGRATION}`], 'create verification checkout');
    try {
      const base = await gitOk(['rev-parse', `refs/heads/${INTEGRATION}`], 'read integration branch');
      const merge = await command('git', ['-C', scratch, ...identity, 'merge', '--no-ff', '--no-edit', '-m',
        `Merge ${row.id}: ${row.title}`, ref]);
      if (merge.code !== 0) return { ok: false, reason: `merge conflict with the integration branch: ${tail(merge.stdout + merge.stderr, 600)}` };
      const blocked = await readFile(join(scratch, 'BLOCKED.md'), 'utf8').catch(() => undefined);
      if (blocked !== undefined) return { ok: false, reason: `the worker reported it is blocked: ${tail(blocked, 800)}` };
      const merged = (await command('git', ['-C', scratch, 'rev-parse', 'HEAD'])).stdout.trim();
      const check = attempt.machine === LOCAL ? await checkHere(row, attempt, scratch) : await checkOn(row, attempt, merged);
      if (check.code !== 0) {
        const where = attempt.machine === LOCAL ? '' : ` on ${attempt.machine}`;
        return { ok: false, reason: `acceptance command${where} ${check.timedOut ? 'timed out' : `exited ${check.code}`}: ${tail(check.stdout + check.stderr)}` };
      }
      // The objective, measured by the engine on the merged result before anything reaches the integration branch. A
      // worker's own numbers are never used.
      const objective = state.objective;
      const head = headScore();
      let score;
      if (objective) {
        const run = attempt.machine === LOCAL ? await checkHere(row, attempt, scratch, objective.command) : await checkOn(row, attempt, merged, objective.command);
        const printed = run.stdout.trim().split('\n').at(-1)?.trim() ?? '';
        const value = run.code === 0 ? scoreOfLine(printed) : undefined;
        if (value !== undefined) score = value;
        else {
          const problem = run.code !== 0 ? `${run.timedOut ? 'timed out' : `exited ${run.code}`}: ${tail(run.stdout + run.stderr, 400)}` : `must print the ${objective.metric} as a number on its last line, but printed: ${tail(printed, 200) || '(nothing)'}`;
          // Before the first score exists, ordinary groundwork may come before the code the command needs.
          if (row.kind || head) return { ok: false, reason: `the objective's score command (${objective.command}) ${problem}` };
        }
        const allowed = objective.regressionTolerance;
        if (score !== undefined && head && row.kind !== 'experiment' && allowed !== undefined && gainOf(score, head.score) < -allowed) {
          return { ok: false, reason: `${objective.metric} would go from ${head.score} to ${score}, a regression beyond the allowed ${allowed}; nothing was merged` };
        }
        // Code that scores differently must come with the deliverable it produces. Otherwise the integration branch, and
        // psv/best, would hold new code beside the old deliverable.
        const merging = row.kind !== 'experiment' || earnsMerge(score, head);
        if (objective.deliverable && score !== undefined && head && score !== head.score && merging
            && (await git(['diff', '--quiet', base, merged, '--', objective.deliverable])).code === 0) {
          return { ok: false, reason: `${objective.metric} changed from ${head.score} to ${score}, but ${objective.deliverable} is the same as on the integration branch: it was not regenerated with the new code. Regenerate it, commit it and push; nothing was merged` };
        }
      }
      // The regression command, run by the engine on the merged result: no test it saw passing on the integration branch
      // may fail now. Tests may be renamed or removed, as long as no fewer pass than before. An experiment whose code is
      // not going to be merged cannot break anything, so it is not checked.
      let passing;
      const codeMerges = row.kind !== 'experiment' || (objective !== undefined && earnsMerge(score, head));
      if (state.regression && codeMerges) {
        const run = attempt.machine === LOCAL ? await checkHere(row, attempt, scratch, state.regression.command) : await checkOn(row, attempt, merged, state.regression.command);
        const { passed, failed } = testResults(run.stdout);
        let before = state.passing?.command === state.regression.command ? state.passing.tests : undefined;
        // Nothing recorded yet under this command, as when the run starts on a project that already has working code and
        // tests: the integration branch as it stands is measured first, so the first merge cannot break them unseen.
        if (!before) {
          let start;
          if (attempt.machine === LOCAL) {
            const here = `${scratch}-base`;
            await git(['worktree', 'remove', '--force', here]);
            await rm(here, { recursive: true, force: true });
            await gitOk(['worktree', 'add', '-q', '--detach', here, base], 'create a checkout of the integration branch');
            try { start = await checkHere(row, attempt, here, state.regression.command); } finally { await git(['worktree', 'remove', '--force', here]); }
          } else start = await checkOn(row, attempt, base, state.regression.command);
          const found = testResults(start.stdout).passed;
          if (found.size) before = [...found];
        }
        if (run.timedOut) return { ok: false, reason: `the regression command (${state.regression.command}) timed out; nothing was merged` };
        if (before?.length && !passed.size && !failed.size) {
          return { ok: false, reason: `the regression command (${state.regression.command}) reported no test results (exit ${run.code}): ${tail(run.stdout + run.stderr, 400)}; nothing was merged` };
        }
        if (before?.length) {
          const broken = before.filter(name => failed.has(name));
          const gone = before.filter(name => !passed.has(name) && !failed.has(name));
          if (broken.length || (gone.length && passed.size < before.length)) {
            const list = names => `${names.slice(0, 15).join('; ')}${names.length > 15 ? `; and ${names.length - 15} more` : ''}`;
            return { ok: false, reason: `the merge breaks tests that passed on the integration branch (${state.regression.command}): `
              + (broken.length ? `now failing: ${list(broken)}` : '') + (broken.length && gone.length ? '; ' : '')
              + (gone.length && passed.size < before.length ? `no longer reported, and fewer tests pass (${passed.size} instead of ${before.length}): ${list(gone)}` : '')
              + '. Fix them in this branch, commit and push; nothing was merged' };
          }
        }
        if (passed.size || failed.size) passing = [...passed].sort();
      }
      const sent = await sendShared(row, attempt);
      if (!sent.ok) return sent;
      let accepted = merged;
      let experiment;
      if (row.kind === 'experiment') {
        experiment = await recordExperiment(row, attempt, { scratch, base, merged, ref, score, head });
        if (!experiment.ok) return experiment;
        accepted = experiment.commit;
      }
      if (origin) {
        const push = await git(['push', '-q', 'origin', `${accepted}:refs/heads/${INTEGRATION}`]);
        requireThat(push.code === 0, 'GIT_FAILED', `Could not publish the integration branch: ${tail(push.stderr, 400)}`);
      }
      await gitOk(['update-ref', `refs/heads/${INTEGRATION}`, accepted, base], 'advance integration branch');
      return { ok: true, commit: accepted, ...(score !== undefined ? { score } : {}), ...(passing && (!experiment || experiment.integrated) ? { passing } : {}),
        ...(experiment ? { outcome: experiment.outcome, integrated: experiment.integrated, candidate: experiment.candidate } : {}) };
    } finally {
      await git(['worktree', 'remove', '--force', scratch]);
    }
  }

  // An experiment that passed its acceptance command is done whatever it found. Its evidence, with what the engine
  // itself established added under "engine", always goes onto the integration branch, so every later task can read it
  // and it survives a restart. Its code goes there only when the result earns it; otherwise the code stays on
  // psv/candidates/<id> and the integration branch gets the evidence file alone.
  // With an objective, the engine's own measurement decides: the code is merged, and the experiment counted positive,
  // only when the merged result beats the integration branch's score by the objective's minimum improvement under the
  // same protocol. Without an objective nothing can be measured, so the code is never merged by itself.
  async function recordExperiment(row, attempt, { scratch, base, merged, ref, score, head }) {
    const path = evidencePath(row.id);
    const invalid = detail => ({ ok: false, reason: `the experiment's evidence ${path} ${detail}` });
    let evidence;
    try { evidence = JSON.parse(await readFile(join(scratch, path), 'utf8')); }
    catch (error) { return invalid(error.code === 'ENOENT' ? 'is missing' : `is not JSON: ${error.message}`); }
    if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return invalid('must be a JSON object');
    if (!OUTCOMES.includes(evidence.outcome)) return invalid(`must give "outcome" as one of ${OUTCOMES.join(', ')}`);
    for (const key of ['hypothesis', 'reproduction_command', 'conclusion']) {
      if (typeof evidence[key] !== 'string' || !evidence[key].trim()) return invalid(`must give "${key}" as text`);
    }
    if (!evidence.metrics || typeof evidence.metrics !== 'object' || Array.isArray(evidence.metrics)) return invalid('must give "metrics" as an object of measured numbers');
    // A candidate that scores exactly what the integration branch scores was most likely not measured at all: the worker
    // switched it off by default (often after finding it worse), so the score command ran the old pipeline. Its result is
    // then only the worker's word, so it is not accepted, unless the evidence explains why the candidate, switched on,
    // really gives the same score (it chose to change nothing, or its predictions came out identical).
    if (score !== undefined && head && score === head.score
        && !(typeof evidence.same_score_reason === 'string' && evidence.same_score_reason.trim())) {
      return { ok: false, reason: `the engine measured ${state.objective.metric} ${score} on this branch, exactly the integration branch's score, so the score command (${state.objective.command}) most likely did not run the candidate. `
        + 'Make the candidate the default in this branch (do not switch it off because it measured worse: the engine decides what is merged), commit and push. '
        + 'If the candidate, switched on, really gives exactly the same score, say why in the evidence as "same_score_reason".' };
    }
    const candidate = await gitOk(['rev-parse', ref], 'read the experiment branch');
    const { metric, direction, protocol, command: scoreCommand, minImprovement } = state.objective ?? {};
    const gain = score !== undefined && head ? gainOf(score, head.score) : undefined;
    const integrated = earnsMerge(score, head);
    const outcome = gain === undefined ? evidence.outcome : integrated ? 'positive' : evidence.outcome === 'inconclusive' ? 'inconclusive' : 'negative';
    const inScratch = (...args) => command('git', ['-C', scratch, ...identity, ...args]);
    if (!integrated) await inScratch('reset', '-q', '--hard', base);
    const record = { ...evidence, engine: { task_id: row.id, attempt_id: `${row.id}-a${attempt.number}`, base_commit: base, candidate_commit: candidate,
      candidate_branch: `${CANDIDATES}/${row.id}`, integrated, outcome, machine: attempt.machine, recorded_at: new Date(now()).toISOString(),
      ...(score !== undefined ? { metric, direction, evaluation_protocol: protocol, score_command: scoreCommand,
        verified_score: score, ...(head ? { integration_score: head.score, gain, minimum_improvement: minImprovement } : {}) } : {}) } };
    await mkdir(dirname(join(scratch, path)), { recursive: true });
    await writeFile(join(scratch, path), JSON.stringify(record, null, 2) + '\n');
    await inScratch('add', '-f', '--', path);
    const committed = await inScratch('commit', '-q', '-m', `Record experiment ${row.id}: ${outcome}${integrated ? '' : ', code not merged'}`);
    if (committed.code !== 0) return { ok: false, reason: `could not record the experiment's evidence: ${tail(committed.stderr || committed.stdout, 300)}` };
    const commit = (await inScratch('rev-parse', 'HEAD')).stdout.trim();
    // The code stays reachable by a name of its own, whatever happens to the attempt's branch.
    await gitOk(['update-ref', `refs/heads/${CANDIDATES}/${row.id}`, candidate], 'keep the experiment branch');
    if (origin) await git(['push', '-q', '-f', 'origin', `${candidate}:refs/heads/${CANDIDATES}/${row.id}`]);
    return { ok: true, commit, outcome, integrated, candidate };
  }

  // Scores are comparable only under the objective's current protocol.
  const gainOf = (score, than) => state.objective.direction === 'minimize' ? than - score : score - than;
  // An experiment's code is merged when the engine's score beats the integration branch's by the minimum improvement.
  const earnsMerge = (score, head) => score !== undefined && Boolean(head) && gainOf(score, head.score) > 0 && gainOf(score, head.score) >= state.objective.minImprovement;
  const headScore = () => state.objective && state.head?.protocol === state.objective.protocol ? state.head : undefined;
  const bestScore = () => state.objective && state.best?.protocol === state.objective.protocol ? state.best : undefined;

  // Keeps every verified score, and moves the integration branch's score and the best-known result with it. The best
  // result is a commit that was accepted onto the integration branch, kept reachable as psv/best.
  async function recordScore(row, attempt, result) {
    const { metric, direction, protocol } = state.objective;
    const integrated = result.integrated !== false;
    const entry = { taskId: row.id, attempt: attempt.number, commit: integrated ? result.commit : result.candidate, score: result.score, metric, direction, protocol, integrated, at: now() };
    (state.scores ??= []).push(entry);
    if (integrated) {
      const best = bestScore();
      state.head = { commit: result.commit, score: result.score, protocol, taskId: row.id, at: entry.at };
      if (row.kind === 'baseline') state.baseline.score = result.score;
      if (!best || gainOf(result.score, best.score) > 0) {
        state.best = { ...state.head };
        await gitOk(['update-ref', `refs/heads/${BEST}`, result.commit], 'mark the best result');
        if (origin) await git(['push', '-q', '-f', 'origin', `${result.commit}:refs/heads/${BEST}`]);
      }
    }
    await journal({ type: 'scored', ...entry, ...(integrated && state.best.commit === result.commit ? { best: true } : {}) });
  }

  // With an objective the goal is to make the number as good as it can be, so a plan whose tasks are all done is not the
  // end while most of the budget is unused and too few directions were tried: the Supervisor is told to add experiments.
  // The run may end once a share of the budget is used, or enough experiments in a row failed to earn a merge.
  function unexplored() {
    if (!state.objective || state.stopped || !state.tasks.length || state.tasks.some(row => row.status !== 'done')) return undefined;
    const used = Math.max(state.counters.dispatches / budgets.maxDispatches, workerMinutes() / budgets.maxMinutes);
    if (used >= budgets.exploreShare) return undefined;
    const settled = state.attempts.filter(attempt => attempt.outcome === 'done' && task(attempt.taskId)?.kind === 'experiment')
      .sort((a, b) => a.endedAt - b.endedAt).map(attempt => task(attempt.taskId));
    let stale = 0;
    while (stale < settled.length && settled[settled.length - 1 - stale].integrated === false) stale++;
    if (stale >= budgets.maxStaleExperiments) return undefined;
    const percent = value => `${Math.round(value * 100)}%`;
    return { stale, used, instruction: `Every task is done, but the run is not complete: ${percent(used)} of the budget is used `
      + `(dispatches ${state.counters.dispatches}/${budgets.maxDispatches}, worker minutes ${workerMinutes()}/${budgets.maxMinutes}) and ${stale} experiment(s) in a row ended without a merge. `
      + `It completes when ${percent(budgets.exploreShare)} of the budget is used or ${budgets.maxStaleExperiments} experiments in a row earn no merge. `
      + 'Read the evidence in experiments/ and call plan_write with new experiments added to the finished tasks: directions the evidence has not closed, '
      + 'several that can run at the same time, each depending on the baseline. Then dispatch.' };
  }

  // The workers' machines are not the user's. When every task is done, the engine runs the regression command once on
  // this machine (where the Supervisor runs and the user will use the result), on the integration branch as it stands;
  // tests that pass on the workers' machines but fail here make the run unfinished, so the Supervisor plans a fix (a
  // script that needs bash run with sh, GNU-only options, fixed paths). After maxHomeChecks failing checks the run may
  // end anyway, with a warning: this machine may simply lack a tool the project needs.
  async function checkAtHome() {
    if (!state.regression || state.passing?.command !== state.regression.command || state.stopped) return;
    if (!state.tasks.length || state.tasks.some(row => row.status !== 'done') || unexplored()) return;
    if (state.attempts.every(attempt => attempt.machine === LOCAL)) return;
    if (state.homeCheck?.commit === state.passing.commit) return;
    const here = join(directory, 'verify', 'home');
    await git(['worktree', 'remove', '--force', here]);
    await rm(here, { recursive: true, force: true });
    await gitOk(['worktree', 'add', '-q', '--detach', here, `refs/heads/${INTEGRATION}`], 'create a checkout of the integration branch');
    let run;
    try { run = await checkHere({}, {}, here, state.regression.command); } finally { await git(['worktree', 'remove', '--force', here]); }
    const { passed } = testResults(run.stdout);
    const failing = state.passing.tests.filter(name => !passed.has(name));
    state.homeCheck = { commit: state.passing.commit, platform: `${process.platform}/${process.arch}`, passed: passed.size, failing,
      // A runner's own complaint (a server that would not start) is usually on stderr, and later suites bury it in stdout.
      output: failing.length ? [run.stderr.trim() && `stderr: ${tail(run.stderr, 700)}`, `stdout: ${tail(run.stdout, 500)}`].filter(Boolean).join('\n') : '' };
    if (failing.length) state.homeChecks = (state.homeChecks ?? 0) + 1;
    await journal({ type: 'home_check', commit: state.passing.commit, passed: passed.size, failing: failing.length });
    await save();
  }

  function notAtHome() {
    const check = state.homeCheck;
    if (!check || check.commit !== state.passing?.commit || !check.failing.length || (state.homeChecks ?? 0) >= budgets.maxHomeChecks) return undefined;
    if (!state.tasks.length || state.tasks.some(row => row.status !== 'done')) return undefined;
    return `Every task is done, but the project does not work on this machine (${check.platform}), where the Supervisor runs and the user will run it: `
      + `${check.failing.length} test(s) that pass on the workers' machines fail here: ${check.failing.slice(0, 10).join('; ')}${check.failing.length > 10 ? '; …' : ''}. `
      + `The regression command's output here ends with:\n${check.output}\n`
      + 'This is usually a portability fault, such as a script run with sh that needs bash, an option only GNU tools have, or a fixed path. '
      + 'Call plan_write with a task (kind refactor) that fixes it so the project runs on both, describing the failure above exactly, since its worker cannot reproduce it on its own machine; '
      + `then dispatch. The engine runs this check again after the fix is merged. If this machine only lacks a tool the project needs, which no change to the project can fix, say so in your summary: after ${budgets.maxHomeChecks} failing checks the run completes anyway.`;
  }

  // Where the project stands, for the top of plan.md.
  function overview() {
    const lines = [];
    const baseline = state.tasks.find(row => row.kind === 'baseline');
    const objective = state.objective;
    if (baseline) lines.push(state.baseline ? `baseline：${baseline.id} 已通過驗收${state.baseline.score !== undefined ? `（${objective?.metric ?? 'score'} ${state.baseline.score}）` : ''}`
      : `baseline：${baseline.id} 尚未通過驗收，在此之前只派它與它依賴的任務`);
    if (objective) {
      const head = headScore();
      const best = bestScore();
      lines.push(`${objective.metric}（${objective.direction === 'minimize' ? '越低越好' : '越高越好'}，協定 ${objective.protocol}）：`
        + (head ? `${INTEGRATION} ${head.score} · 最佳 ${best.score}（${best.taskId}，分支 ${BEST}）` : '尚無已驗證的分數'));
    }
    if (state.regression) lines.push(state.passing?.command === state.regression.command
      ? `回歸：${INTEGRATION} 上 ${state.passing.tests.length} 個測試通過（${state.passing.taskId} 合併後）；之後的合併不得讓它們失敗`
      : '回歸：尚無測試結果，第一個合併後開始記錄');
    const unmerged = state.tasks.filter(row => row.outcome && row.integrated === false);
    if (unmerged.length) lines.push(`未合併的實驗：${unmerged.map(row => `${row.id}（${row.outcome}）`).join('、')}；證據在 experiments/，程式在 ${CANDIDATES}/<id>`);
    if (notAtHome()) lines.push(`尚未結束：本機（${state.homeCheck.platform}）有 ${state.homeCheck.failing.length} 個在 Worker 機器上通過的測試失敗；Supervisor 需安排修正`);
    const more = unexplored();
    if (more) lines.push(`尚未結束：預算只用了 ${Math.round(more.used * 100)}%（滿 ${Math.round(budgets.exploreShare * 100)}% 可結束），連續 ${more.stale}/${budgets.maxStaleExperiments} 個實驗未合併；Supervisor 需再提出實驗`);
    if (state.goal) lines.push(`預算：派工 ${state.counters.dispatches}/${budgets.maxDispatches} · Worker 時間 ${workerMinutes()}/${budgets.maxMinutes} 分`);
    return lines;
  }

  // What the engine can establish about a running attempt without trusting the worker: the commits in its worktree. The
  // worker's own screen is passed along separately, marked as unverified.
  async function progressReport(attempt) {
    const row = task(attempt.taskId);
    const facts = {};
    if (attempt.worktree) {
      const script = [`cd ${shq(attempt.worktree)} || exit 0`,
        `echo "commits=$(git rev-list --count ${shq(`origin/${INTEGRATION}`)}..HEAD 2>/dev/null)"`,
        'echo "unpushed=$(git rev-list --count HEAD --not --remotes=origin 2>/dev/null)"',
        `echo "uncommitted=$(git status --porcelain 2>/dev/null | wc -l | tr -d ' ')"`,
        'echo "age=$(( $(date +%s) - $(git log -1 --format=%ct) ))"', 'echo "subject=$(git log -1 --format=%s)"',
        ...(row.kind === 'experiment' ? [`[ -f ${shq(evidencePath(row.id))} ] && echo evidence=yes || echo evidence=no`] : [])].join('\n');
      const out = await hc.exec(attempt.machine, script, { timeoutMs: 60_000 }).catch(() => ({ stdout: '' }));
      for (const line of out.stdout.split('\n')) { const found = /^([a-z]+)=(.*)$/u.exec(line); if (found) facts[found[1]] = found[2]; }
    }
    const commits = Number(facts.commits) || 0;
    const screen = await hc.read(attempt.terminal, 25).catch(() => '');
    return {
      taskId: row.id, attempt: attempt.number, ...(row.kind ? { kind: row.kind } : {}), machine: attempt.machine, agent: attempt.agent, tier: attempt.tier,
      minutesUsed: Math.round(elapsedMs(attempt) / 6000) / 10, limitMinutes: limitOf(attempt), hardLimitMinutes: hardLimitOf(attempt),
      canExtendByMinutes: Math.max(0, Math.min(hardLimitOf(attempt) - limitOf(attempt), budgets.maxMinutes - workerMinutes())),
      extensionsSoFar: attempt.extensions ?? 0, attemptsUsed: row.attemptsUsed ?? 0, projectMinutesLeft: Math.max(0, budgets.maxMinutes - workerMinutes()),
      verifiedByEngine: {
        commitsOnBranch: commits, commitsNotPushed: Number(facts.unpushed) || 0, uncommittedFiles: Number(facts.uncommitted) || 0,
        checkpointAvailable: commits > 0,
        ...(commits > 0 ? { lastCommit: facts.subject ?? '', minutesSinceLastCommit: Math.round((Number(facts.age) || 0) / 60) } : {}),
        ...(facts.evidence ? { evidenceFileWritten: facts.evidence === 'yes' } : {}),
        ...(headScore() ? { integrationScore: headScore().score, bestScore: bestScore().score } : {}),
      },
      workerScreenUnverified: tail(screen, 800),
      ...(row.kind === 'baseline' ? { advice: 'This is the baseline. Prefer stopping it and making the task simpler (plan_write) over giving it more time.' } : {}),
    };
  }

  const pendingDecisions = () => running().filter(attempt => attempt.decision).map(attempt => ({ ...attempt.decision.report,
    decideWithinMinutes: Math.max(0, Math.round((attempt.decision.deadline - now()) / 6000) / 10),
    ifUndecided: 'the worker is stopped and whatever it has committed is checked with the acceptance command' }));

  // Ends an attempt. Normally the worker has stopped by itself and its branch is verified. `stopped` is for a worker still
  // running at its time limit: it is stopped first and its commits pushed for it, then either checked like any result
  // ('limit': a decision ran out, the hard limit, or the Supervisor chose submit) or set aside unchecked ('stop').
  // Some agents end their turn in the middle of the work (after a first look, or to "wait" for something) and sit at
  // their prompt with nothing pushed. That is not a result and not yet a failure: the worker is told to carry on, a few
  // times, before the attempt is settled. Only a live agent that reported the end of a turn is reminded, and only while
  // its branch is not on the remote; anything pushed is checked as usual. Returns whether it was reminded.
  async function remind(attempt, waited) {
    if (!hc.send || waited.reason !== 'status' || waited.exit_code != null || waited.status === 'blocked') return false;
    if (!attempt.worktree || (attempt.reminders ?? 0) >= budgets.maxReminders) return false;
    if (elapsedMs(attempt) > limitOf(attempt) * 60_000) return false;
    const pushed = await hc.exec(attempt.machine, `cd ${shq(attempt.worktree)} && { git ls-remote --heads origin ${shq(`refs/heads/${attempt.branch}`)} | grep -q . && echo pushed || echo missing; }`,
      { timeoutMs: 60_000 }).catch(() => ({ code: 1, stdout: '' }));
    if (pushed.code !== 0 || !/^missing$/mu.test(pushed.stdout)) return false;
    attempt.reminders = (attempt.reminders ?? 0) + 1;
    try {
      await hc.send(attempt.terminal, `You ended your turn, but task ${attempt.taskId} is not finished: nothing has been pushed to ${attempt.branch}. Nobody will answer you and no notification is coming. `
        + `Carry on now and do not stop until the work is done: run the acceptance command, commit, and run: git push origin HEAD:refs/heads/${attempt.branch}. `
        + 'If you cannot finish, write the reason to BLOCKED.md, commit it and push the same way.');
    } catch { return false; }
    await journal({ type: 'reminded', taskId: attempt.taskId, number: attempt.number, reminders: attempt.reminders });
    // Its status takes a moment to turn to working; a wait started before that would return at once.
    await sleep(startupMs);
    return true;
  }

  // Notifies a person, only when the engine cannot recover by itself: a task lost with its machine that no other machine
  // can take, the Supervisor's model unreachable on every endpoint. Journaled always; config.alert.command (a shell line,
  // the message in $PSV_ALERT) is run as well. The same alert is not repeated within half an hour.
  const alerted = {};
  async function alert(key, message) {
    if (alerted[key] && now() - alerted[key] < 30 * 60_000) return false;
    alerted[key] = now();
    await journal({ type: 'alert', key, message });
    if (config.alert?.command) {
      await command('/bin/sh', ['-c', config.alert.command], { cwd: repo, timeoutMs: 30_000,
        env: { ...process.env, PSV_ALERT: `${basename(repo)}: ${message}`, PSV_REPO: repo } });
    }
    return true;
  }

  // Marks running attempts whose machine hc cannot reach, and clears the mark when it is back. Returns those out of reach
  // for budgets.offlineMinutes: their machine is taken as lost.
  async function trackOffline(open, fresh) {
    let changed = false;
    for (const attempt of open) {
      // One already out of reach must answer a command to count as back, not only be called connected by hc.
      const up = attempt.offlineSince ? await answers(attempt.machine) : await reachable(attempt.machine, fresh);
      if (!up && !attempt.offlineSince) {
        attempt.offlineSince = now();
        changed = true;
        await journal({ type: 'machine_offline', machine: attempt.machine, taskId: attempt.taskId, number: attempt.number });
      } else if (up && attempt.offlineSince) {
        attempt.offlineMs = (attempt.offlineMs ?? 0) + now() - attempt.offlineSince;
        delete attempt.offlineSince;
        changed = true;
        await journal({ type: 'machine_back', machine: attempt.machine, taskId: attempt.taskId, number: attempt.number });
      }
    }
    return { changed, lost: open.filter(attempt => attempt.offlineSince && now() - attempt.offlineSince >= budgets.offlineMinutes * 60_000) };
  }

  // A worker whose machine stayed out of reach is abandoned: nothing it did can be fetched, so the attempt neither counts
  // nor raises the tier, and the task is pending again for another machine. The worker is stopped once its machine is
  // back (reapOrphans), so it never finishes beside the retry.
  async function settleLost(attempt) {
    const row = task(attempt.taskId);
    const minutes = Math.round((now() - attempt.offlineSince) / 60_000);
    attempt.offlineMs = (attempt.offlineMs ?? 0) + now() - attempt.offlineSince;
    delete attempt.offlineSince;
    delete attempt.decision;
    attempt.endedAt = now();
    attempt.outcome = 'failed';
    attempt.lost = true;
    attempt.reason = `${attempt.machine} could not be reached for ${minutes} minutes; the worker there was abandoned, and is stopped when the machine is back. This attempt is not counted.`;
    (state.orphans ??= []).push({ machine: attempt.machine, terminal: attempt.terminal, workspaces: attempt.workspaces, taskId: row.id, number: attempt.number });
    row.attemptsUsed = Math.max(0, (row.attemptsUsed ?? 1) - 1);
    row.status = 'pending';
    row.note = `attempt ${attempt.number} was lost with ${attempt.machine} (out of reach for ${minutes} minutes)`;
    await journal({ type: 'settled', taskId: row.id, number: attempt.number, outcome: 'failed', lost: true, reason: attempt.reason });
    return { taskId: row.id, attempt: attempt.number, machine: attempt.machine, agent: attempt.agent, outcome: 'lost', reason: attempt.reason, taskStatus: row.status };
  }

  // Stops workers abandoned with a lost machine, once hc reaches that machine again.
  async function reapOrphans() {
    if (!state.orphans?.length) return false;
    const left = [];
    for (const orphan of state.orphans) {
      if (!(await reachable(orphan.machine, true))) { left.push(orphan); continue; }
      await workspaces?.close(orphan.workspaces).catch(() => {});
      await hc.kill(orphan.terminal);
      await journal({ type: 'orphan_stopped', ...orphan, workspaces: undefined });
    }
    const changed = left.length !== state.orphans.length;
    state.orphans = left;
    return changed;
  }

  // Copies results that could not reach the shared folder's machine when their task finished.
  async function flushShared() {
    if (!state.pendingShared?.length || !(await reachable(shared.machine, true))) return false;
    const left = [];
    for (const entry of state.pendingShared) {
      const sent = (await reachable(entry.machine, true)) ? await sendShared(task(entry.taskId) ?? { id: entry.taskId }, entry, { defer: false }) : { ok: false };
      if (sent.ok) await journal({ type: 'shared_copied', taskId: entry.taskId, machine: entry.machine });
      else left.push({ ...entry, triedAt: now() });
    }
    const changed = true;
    state.pendingShared = left;
    return changed;
  }

  // Starts workers for the given ready tasks, each on the best machine its tier allows. Used by dispatch, and by collect
  // to place again a task lost with its machine, without waiting for the Supervisor.
  async function place(rows, { machine, agent, minutes, taskId } = {}) {
    const machines = await findMachines({ hc, now });
    await ensureIntegration();
    const dispatched = [];
    const skipped = [];
    for (const row of rows) {
      checkBudgets();
      if (state.stopped) { skipped.push({ taskId: row.id, reason: state.stopped.reason }); continue; }
      const already = await passesAlready(row);
      if (already !== undefined) {
        const reason = `its acceptance command already passes on ${INTEGRATION}, before any work, so it checks nothing this task adds and a worker that did nothing would be accepted. `
          + 'Rewrite it with plan_write so it runs the tests or checks this task itself owns (not only those of the tasks it depends on), or mark the task kind refactor if it is meant to change nothing visible.';
        row.note = `not dispatched: ${reason}`;
        await journal({ type: 'verify_passes_already', taskId: row.id, output: tail(already, 400) });
        skipped.push({ taskId: row.id, reason });
        continue;
      }
      // The task's tier picks the agent. When no machine can run that tier's agent (not installed, not signed in, out of
      // quota), the task goes up to the next tier rather than wait. An agent named by the task or the caller is kept.
      const fixed = row.agent ?? agent;
      const tried = [];
      let placed = false;
      for (const tier of fixed ? [tierOf(row)] : TIERS.slice(TIERS.indexOf(tierOf(row)))) {
        const tierTried = [];
        for (const option of choicesOf(tier, fixed)) {
          const label = option.agent ? `${tier} ${option.agent}` : tier;
          // An agent that turns out to be unusable is remembered, so the next choice falls on another agent or machine.
          for (;;) {
            const { choice, reasons } = chooseMachine(row, machines, machine, option.agent);
            if (!choice) { tierTried.push(`${label}: ${reasons.join('; ') || `no machine named ${machine}`}`); break; }
            try {
              const attempt = await startAttempt(row, choice, tier, taskId !== undefined && minutes ? { ...option, minutes } : option);
              dispatched.push({ taskId: row.id, machine: attempt.machine, agent: attempt.agent, tier: attempt.tier, terminal: attempt.terminal, branch: attempt.branch });
              placed = true;
              break;
            } catch (error) {
              if (error.code === 'AGENT_UNUSABLE') continue;
              tierTried.push(`${label}: ${error.message}`);
              break;
            }
          }
          if (placed) break;
        }
        tried.push(...tierTried);
        // A machine that can run one of this tier's agents but has no room yet: wait for it rather than spend a stronger tier.
        if (placed || tierTried.some(reason => /: busy\b|GB free/u.test(reason))) break;
      }
      if (!placed) skipped.push({ taskId: row.id, reason: tried.join(' | ') });
    }
    return { dispatched, skipped };
  }

  async function settle(attempt, { stopped, why } = {}) {
    const row = task(attempt.taskId);
    // The views go first: a herdr pane still attached to a terminal that is killed under it can leave herdr's screen stuck.
    const stopWorker = async () => { await workspaces?.close(attempt.workspaces).catch(() => {}); await hc.kill(attempt.terminal); };
    // A worker stopped before it pushed (out of time, or it just ended) may have finished steps committed in its worktree.
    // Push them to its branch, so they can be checked, or taken over by the next attempt. Uncommitted files stay.
    const pushLeftovers = async () => {
      if (attempt.worktree) await hc.exec(attempt.machine, `cd ${shq(attempt.worktree)} && git push -q origin ${shq(`HEAD:refs/heads/${attempt.branch}`)}`, { timeoutMs: 120_000 }).catch(() => {});
    };
    const used = Math.round(elapsedMs(attempt) / 6000) / 10;
    let screen = '';
    let result;
    if (stopped) {
      screen = await hc.read(attempt.terminal, 25).catch(() => '');
      await stopWorker();
      await pushLeftovers();
      if (stopped === 'stop') {
        result = { ok: false, timedOut: true, reason: `stopped by the supervisor after ${used} minutes${why ? ` (${why})` : ''}; its commits are kept on its branch for the next attempt` };
      } else {
        result = await verify(row, attempt);
        if (!result.ok) Object.assign(result, { timedOut: true, reason: `no accepted result after ${used} minutes; the worker was stopped and what it had committed was checked: ${result.reason}` });
      }
    } else {
      result = await verify(row, attempt);
      if (!result.ok) screen = await hc.read(attempt.terminal, 25).catch(() => '');
      await stopWorker();
      if (!result.ok) await pushLeftovers();
    }
    if (!result.ok && screen.trim()) result.reason += `\nLast lines of the worker's terminal:\n${tail(screen, 800)}`;
    delete attempt.decision;
    attempt.endedAt = now();
    attempt.outcome = result.ok ? 'done' : 'failed';
    if (result.ok) {
      attempt.commit = result.commit;
      row.status = 'done';
      if (row.kind === 'baseline') state.baseline = { taskId: row.id, commit: result.commit, at: now() };
      if (result.passing) {
        state.passing = { command: state.regression.command, tests: result.passing, taskId: row.id, commit: result.commit };
        await journal({ type: 'regression', taskId: row.id, passing: result.passing.length });
      }
      if (result.outcome) {
        row.outcome = result.outcome;
        row.integrated = result.integrated;
        attempt.candidate = result.candidate;
      }
      if (result.score !== undefined) {
        attempt.score = result.score;
        await recordScore(row, attempt, result);
      }
      state.counters.replans = 0;
    } else {
      attempt.reason = result.reason;
      if (result.timedOut) attempt.timedOut = true;
      // The next attempt, and any after a replan, runs one tier higher than this one did. Running out of time is not a
      // sign that the model was too weak, so it does not raise the tier.
      if (!result.timedOut) row.floor = Math.min(TIERS.length - 1, Math.max(row.floor ?? 0, TIERS.indexOf(attempt.tier ?? DEFAULT_TIER) + 1));
      row.status = row.attemptsUsed >= budgets.maxAttempts ? 'failed' : 'pending';
      row.note = `attempt ${attempt.number} on ${attempt.machine} failed: ${result.reason.split('\n')[0].slice(0, 200)}`;
    }
    await journal({ type: 'settled', taskId: row.id, number: attempt.number, outcome: attempt.outcome, reason: attempt.reason,
      ...(result.outcome ? { experiment: result.outcome, integrated: result.integrated, candidate: result.candidate } : {}) });
    await save();
    return { taskId: row.id, attempt: attempt.number, machine: attempt.machine, agent: attempt.agent, outcome: attempt.outcome,
      ...(result.ok ? (result.outcome ? { experiment: result.outcome, integrated: result.integrated, evidence: evidencePath(row.id),
        ...(result.integrated ? {} : { codeBranch: `${CANDIDATES}/${row.id}` }) } : {}) : { reason: result.reason, taskStatus: row.status }),
      ...(result.ok && result.score !== undefined ? { score: result.score } : {}) };
  }

  function summary() {
    checkBudgets();
    const more = unexplored();
    const away = more ? undefined : notAtHome();
    const complete = state.tasks.length > 0 && state.tasks.every(row => row.status === 'done') && !more && !away;
    return {
      ...(away ? { home: away } : {}),
      ...(!away && state.homeCheck?.failing.length ? { homeWarning: `On this machine (${state.homeCheck.platform}) ${state.homeCheck.failing.length} test(s) that pass on the workers' machines still fail: ${state.homeCheck.failing.slice(0, 10).join('; ')}. Say so in your summary.` } : {}),
      goal: state.goal, ...(state.spec ? { spec: state.spec } : {}), complete, ...(state.stopped && !complete ? { stopped: state.stopped.reason } : {}),
      ...(more ? { explore: more.instruction } : {}),
      ...(warning ? { warning } : {}),
      ...(pendingDecisions().length ? { decisions: pendingDecisions() } : {}),
      ...(state.unusable && Object.keys(state.unusable).length ? { unusableAgents: state.unusable } : {}),
      ...(shared ? { sharedFolder: `${shared.path} on ${shared.machine}, copied to each worker's machine; a task writes large files to $PSV_SHARED/<task id>/` } : {}),
      maxFileMb,
      ...(localOnly ? { mode: 'local: every task runs on this machine, several at once' } : {}),
      ...(state.tasks.some(row => row.kind === 'baseline') ? { baseline: state.baseline ? { taskId: state.baseline.taskId, commit: state.baseline.commit }
        : `not accepted yet: until ${openBaseline()?.id} is done, only it and the tasks it depends on are dispatched` } : {}),
      ...(state.objective ? { objective: state.objective, scores: {
        ...(state.baseline?.score !== undefined ? { baseline: state.baseline.score } : {}),
        ...(headScore() ? { integration: headScore().score, best: { score: bestScore().score, taskId: bestScore().taskId, commit: bestScore().commit, branch: BEST } }
          : { note: 'no verified score yet under this protocol' }),
        history: (state.scores ?? []).filter(entry => entry.protocol === state.objective.protocol).slice(-12)
          .map(({ taskId, score, integrated }) => ({ taskId, score, integrated })) } } : {}),
      ...(state.regression ? { regression: { command: state.regression.command,
        ...(state.passing?.command === state.regression.command ? { passing: state.passing.tests.length, recordedBy: state.passing.taskId } : { note: 'no test results recorded yet' }) } } : {}),
      integrationBranch: INTEGRATION, hub: origin ?? 'no origin remote: the repository is copied to each machine over ssh',
      tasks: state.tasks.map(row => ({ id: row.id, title: row.title, status: row.status, depends: row.depends, needs: row.needs,
        ...(row.kind ? { kind: row.kind } : {}), ...(row.dependsMerged?.length ? { dependsMerged: row.dependsMerged } : {}),
        ...(row.outcome ? { experiment: row.outcome, integrated: row.integrated !== false, evidence: evidencePath(row.id) } : {}),
        ...(row.status === 'pending' && (row.dependsMerged ?? []).some(id => task(id)?.status === 'done' && !merged(id))
          ? { blocked: `waits for ${waitsFor(row).join(', ')}. Change the plan: drop this task, or add a task that takes that code up.` } : {}),
        ...(row.agent ? { agent: row.agent } : {}), ...(row.tier ? { tier: row.tier } : {}),
        ...(['pending', 'failed'].includes(row.status) && tierOf(row) !== (row.tier ?? DEFAULT_TIER) ? { nextTier: tierOf(row) } : {}),
        verify: row.verify, attemptsUsed: row.attemptsUsed ?? 0,
        ...(ready(row) ? { ready: true } : {}), ...(row.note ? { note: row.note } : {}) })),
      running: running().map(attempt => { const { taskId, machine, agent, tier, model, effort, limitMinutes, terminal, offlineSince } = attempt; return { taskId, machine, agent, ...(tier ? { tier } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(limitMinutes ? { limitMinutes } : {}), terminal,
        minutes: Math.round(elapsedMs(attempt) / 60_000), ...(offlineSince ? { offline: `${machine} out of reach for ${Math.round((now() - offlineSince) / 60_000)} minutes; this time is not counted, and after ${budgets.offlineMinutes} the task is placed elsewhere` } : {}) }; }),
      ...(state.orphans?.length ? { abandoned: state.orphans.map(({ machine, terminal, taskId }) => ({ machine, terminal, taskId })) } : {}),
      ...(state.pendingShared?.length ? { sharedNotCopied: state.pendingShared.map(({ taskId, machine }) => `${taskId} on ${machine}`) } : {}),
      budgets: { ...budgets, dispatchesUsed: state.counters.dispatches, replansUsed: state.counters.replans,
        minutesUsed: workerMinutes() },
    };
  }

  await adoptPlanFile();

  return {
    repo, projectKey,
    // For the extension: notify a person (see alert), and record what it did on its own in the journal.
    alert: (key, message) => alert(key, message),
    journal: entry => journal(entry),
    status: () => exclusive(async () => { await adoptPlanFile(); return summary(); }),

    plan: () => exclusive(async () => { await adoptPlanFile(); return { ...summary(), tasks: state.tasks.map(({ attemptsUsed, ...row }) => row) }; }),

    writePlan: ({ goal, spec, tasks, objective, regression }) => exclusive(async () => {
      await adoptPlanFile();
      requireThat(!state.stopped, 'STOPPED', `The supervisor has stopped: ${state.stopped?.reason}`);
      // Without a threshold above the measurement's own noise, chance differences are merged as improvements.
      requireThat(objective === undefined || Number(objective?.minImprovement) > 0, 'INVALID_PLAN',
        'The objective needs minImprovement greater than 0: the smallest gain that is more than noise for this measurement. For a rate measured on n held-out examples that is at least one standard error, sqrt(p*(1-p)/n) (0.0044 for 81% on 7800 rows), or the spread of the score over a few seeds; for an exactly repeatable measurement, its smallest meaningful step.');
      applyPlan(goal, tasks, { human: false, spec, objective, regression });
      await journal({ type: 'plan_written', goal: state.goal, tasks: state.tasks.map(row => row.id), replans: state.counters.replans });
      await save();
      return summary();
    }),

    machines: ({ refresh = false } = {}) => exclusive(async () => {
      const machines = await findMachines({ hc, refresh, now });
      // Other machines reach the shared folder over ssh at the holder's own address, unless config.json names one.
      if (shared && !shared.ssh) sharedTarget = machines.find(candidate => candidate.name === shared.machine)?.target ?? shared.machine;
      return machines.map(({ path, ...machine }) => ({ ...machine, agents: (machine.agents ?? []).filter(allowed), running: running().filter(attempt => attempt.machine === machine.name).length,
        ...(machine.usable && route(machine).reason ? { usable: false, reason: route(machine).reason } : {}) }));
    }),

    // Starts workers. Without a task ID every ready task is placed on the least busy machine that satisfies its needs.
    dispatch: ({ taskId, machine, agent, minutes } = {}) => exclusive(async () => {
      await adoptPlanFile();
      checkBudgets();
      requireThat(!state.stopped, 'STOPPED', `The supervisor has stopped: ${state.stopped?.reason}`);
      const rows = taskId === undefined ? state.tasks.filter(ready) : [task(taskId)];
      requireThat(taskId === undefined || rows[0], 'UNKNOWN_TASK', `No task ${taskId}`);
      if (taskId !== undefined) requireThat(ready(rows[0]), 'NOT_READY',
        `${taskId} is ${rows[0].status}${rows[0].status === 'pending' ? ' and waits for ' + waitsFor(rows[0]).join(', ') : ''}`);
      const { dispatched, skipped } = await place(rows, { machine, agent, minutes, taskId });
      await reapOrphans();
      await save();
      return { dispatched, skipped, ...summary() };
    }),

    // Waits for any running worker to stop, then verifies what it pushed. Returns at once when nothing is running.
    collect: ({ waitSeconds = 170 } = {}) => exclusive(async () => {
      await adoptPlanFile();
      const seconds = Math.min(Math.max(Math.trunc(waitSeconds) || 0, 1), 600);
      const settled = [];
      const redispatched = [];
      let changed = (await reapOrphans()) | (await flushShared());
      // A machine out of reach stops the clock of its workers; one gone for good gives its tasks to other machines.
      const offline = await trackOffline(running(), true);
      changed ||= offline.changed;
      for (const attempt of offline.lost) settled.push(await settleLost(attempt));
      if (offline.lost.length) {
        const rows = [...new Set(offline.lost.map(attempt => attempt.taskId))].map(task).filter(row => ready(row));
        if (rows.length) {
          const placed = await place(rows);
          redispatched.push(...placed.dispatched);
          for (const { taskId: id, reason } of placed.skipped) {
            await alert(`unplaced-${id}`, `${id} was lost with its machine and no other machine can take it now: ${reason}`);
          }
        }
      }
      if (changed || offline.lost.length) await save();
      const open = running().filter(attempt => !attempt.offlineSince);
      if (open.length) {
        // A worker at its time limit is not stopped: it keeps running while the Supervisor, given what the engine can
        // verify about its progress, decides (the decide operation). It is stopped here only when no decision came in
        // time or the attempt has reached its hard limit, and then whatever it committed is still checked.
        const expired = new Set();
        const fresh = [];
        for (const attempt of open) {
          if (attempt.offlineSince || elapsedMs(attempt) <= limitOf(attempt) * 60_000) continue;
          if (attempt.decision) { if (now() >= attempt.decision.deadline) expired.add(attempt); continue; }
          if (limitOf(attempt) >= hardLimitOf(attempt) || workerMinutes() >= budgets.maxMinutes) { expired.add(attempt); continue; }
          const report = await progressReport(attempt);
          attempt.decision = { at: now(), deadline: Math.min(now() + budgets.decisionMinutes * 60_000, attempt.startedAt + offlineMs(attempt) + hardLimitOf(attempt) * 60_000), report };
          await journal({ type: 'decision_needed', ...report });
          fresh.push(attempt);
        }
        if (fresh.length) await save();
        const overdue = [...expired, ...fresh];
        const ended = new Set(expired);
        const blocked = new Set();
        if (!overdue.length) {
          const abort = new AbortController();
          let finished = false;
          let reminded = false;
          const waits = open.map(attempt => hc.wait(attempt.terminal, seconds, abort.signal).then(
            async result => {
              if (finished) return;
              // Still working through the whole wait: whatever question it was stuck at is behind it.
              if (result.reason === 'timeout') { delete attempt.blockedSince; return; }
              // A worker stopped at a question has not finished. Agents time such prompts out themselves, so it is
              // left alone for a while and only counted as ended if it stays stuck.
              if (result.status === 'blocked' && result.exit_code == null) {
                attempt.blockedSince ??= now();
                if (now() - attempt.blockedSince < budgets.blockedMinutes * 60_000) { blocked.add(attempt); return; }
              } else {
                delete attempt.blockedSince;
              }
              if (await remind(attempt, result)) { reminded = true; return; }
              ended.add(attempt);
            },
            // A terminal that can no longer be waited on has ended, and its branch decides the outcome, unless hc cannot reach
            // its machine: then it is out of reach, not finished.
            async error => {
              if (finished) return;
              if (error.code !== 'HC_ERROR') throw error;
              if (!(await answers(attempt.machine))) { attempt.offlineSince ??= now(); reminded = true; return; }
              ended.add(attempt);
            }));
          try {
            await Promise.race(waits);
            await new Promise(resolve => setTimeout(resolve, 200));
          } finally {
            finished = true;
            abort.abort();
            await Promise.allSettled(waits);
          }
          if (reminded) await save();
          // A blocked terminal answers a wait at once; pause so the caller does not spin while it sorts itself out.
          if (!ended.size && blocked.size) await sleep(Math.min(seconds, 20) * 1000 * (startupMs ? 1 : 0));
        }
        for (const attempt of open) {
          if (!ended.has(attempt)) continue;
          settled.push(await settle(attempt, expired.has(attempt) ? { stopped: 'limit' } : undefined));
        }
      }
      await checkAtHome();
      return { settled, ...(redispatched.length ? { redispatched } : {}), ...summary() };
    }),

    // The Supervisor's decision about a worker that reached its time limit (see collect). extend: it keeps running for up
    // to `minutes` more, within the attempt's hard limit and the project's time budget. submit: it is stopped and what it
    // committed is checked. stop: it is stopped and its commits kept for a later attempt, unchecked. A decision applies
    // only to the attempt it was asked about, and only once.
    decide: ({ taskId, action, minutes, reason, attempt: number } = {}) => exclusive(async () => {
      await adoptPlanFile();
      const attempt = running().find(candidate => candidate.taskId === taskId && candidate.decision);
      requireThat(attempt && (number === undefined || number === attempt.number), 'NO_DECISION_PENDING',
        `No decision is pending for ${taskId}${number === undefined ? '' : ` attempt ${number}`}: the worker may have finished, or the time to decide ran out. Call collect.`);
      requireThat(['extend', 'submit', 'stop'].includes(action), 'INVALID_DECISION', 'action must be extend, submit or stop');
      const why = typeof reason === 'string' ? reason.trim().slice(0, 300) : '';
      const record = { taskId, number: attempt.number, action, ...(why ? { reason: why } : {}) };
      if (action === 'extend') {
        const room = Math.min(hardLimitOf(attempt) - limitOf(attempt), budgets.maxMinutes - workerMinutes());
        requireThat(Number(minutes) > 0, 'INVALID_DECISION', 'extend needs minutes greater than 0');
        requireThat(room > 0, 'CANNOT_EXTEND', `${taskId} cannot be extended: it is at its hard limit of ${hardLimitOf(attempt)} minutes or the project's time budget is used up. Choose submit or stop.`);
        const granted = Math.min(Number(minutes), room);
        // Counted from now: the time spent waiting for this decision is not taken out of the extension.
        attempt.limitMinutes = Math.min(hardLimitOf(attempt), elapsedMs(attempt) / 60_000 + granted);
        attempt.extensions = (attempt.extensions ?? 0) + 1;
        delete attempt.decision;
        await journal({ type: 'decided', ...record, minutes: granted, limitMinutes: attempt.limitMinutes });
        await save();
        await hc.send?.(attempt.terminal, `Your time limit was reached and you have been given ${Math.round(granted * 10) / 10} more minutes, counted from now; after that you are stopped. Commit and push what works now, then finish what is left.${why ? ` From the supervisor: ${why}` : ''}`).catch(() => {});
        return { extended: { taskId, attempt: attempt.number, minutes: granted, limitMinutes: attempt.limitMinutes, hardLimitMinutes: hardLimitOf(attempt) }, ...summary() };
      }
      await journal({ type: 'decided', ...record });
      const settled = [await settle(attempt, { stopped: action === 'stop' ? 'stop' : 'limit', why })];
      await checkAtHome();
      return { settled, ...summary() };
    }),

    // Waits, without holding the engine, until collect has something to settle: a running worker stopped, stayed at a
    // question past the blocked limit, or ran past its time limit. Returns { reason } with 'ended', 'blocked', 'overdue',
    // 'idle' (nothing is running) or 'aborted'. The extension uses it to wake an idle Supervisor only when there is news,
    // instead of the model calling collect over and over. It never settles anything itself.
    watch: async ({ signal } = {}) => {
      const POLL_BLOCKED_MS = 30_000;
      for (;;) {
        if (signal?.aborted) return { reason: 'aborted' };
        // Work for collect that no worker announces: a machine came back (abandoned workers to stop, results to copy).
        const back = async names => { for (const name of names) if (await reachable(name)) return true; return false; };
        if (await back([...(state.orphans ?? []).map(orphan => orphan.machine), ...((state.pendingShared ?? []).some(entry => !entry.triedAt || now() - entry.triedAt > 5 * 60_000) && shared ? [shared.machine] : [])])) return { reason: 'reachable' };
        const all = running();
        if (!all.length && !state.orphans?.length && !state.pendingShared?.length) return { reason: 'idle' };
        const offline = await trackOffline(all);
        if (offline.changed) await exclusive(save);
        if (offline.lost.length) return { reason: 'lost' };
        const open = all.filter(attempt => !attempt.offlineSince);
        const away = all.filter(attempt => attempt.offlineSince);
        const at = now();
        const blockedUntil = attempt => attempt.blockedSince + budgets.blockedMinutes * 60_000;
        // Past its limit: the Supervisor is asked once ('overdue'); after that only the decision running out is news.
        if (open.some(attempt => attempt.decision && at >= attempt.decision.deadline)) return { reason: 'expired' };
        if (open.some(attempt => !attempt.decision && elapsedMs(attempt) > limitOf(attempt) * 60_000)) return { reason: 'overdue' };
        if (open.some(attempt => attempt.blockedSince && at >= blockedUntil(attempt))) return { reason: 'blocked' };
        // A worker at a question answers a wait at once, so it is checked every so often instead of waited on.
        const blocked = open.filter(attempt => attempt.blockedSince);
        // Machines out of reach, and those with abandoned workers or results to copy, are looked at as often.
        const deadlines = [...open.map(attempt => (attempt.decision ? attempt.decision.deadline : limitAt(attempt)) + 250),
          ...blocked.map(attempt => Math.min(blockedUntil(attempt) + 1000, at + POLL_BLOCKED_MS)),
          ...away.map(attempt => Math.min(attempt.offlineSince + budgets.offlineMinutes * 60_000 + 1000, at + POLL_BLOCKED_MS)),
          ...(state.orphans?.length || state.pendingShared?.length ? [at + POLL_BLOCKED_MS] : [])];
        const seconds = Math.min(Math.max(Math.ceil((Math.min(...deadlines) - at) / 1000), 1), 540);
        const abort = new AbortController();
        const stop = () => abort.abort();
        signal?.addEventListener('abort', stop, { once: true });
        let news;
        let reminded = false;
        let offlineChanged = false;
        const waits = open.filter(attempt => !attempt.blockedSince).map(attempt => hc.wait(attempt.terminal, seconds, abort.signal).then(
          async result => {
            if (result.reason === 'timeout') return;
            if (result.status === 'blocked' && result.exit_code == null) attempt.blockedSince ??= now();
            // A worker that only ended its turn is told to carry on here, without waking the Supervisor's model.
            else if (await remind(attempt, result)) reminded = true;
            else news = 'ended';
          },
          // A terminal that can no longer be waited on has ended, unless this wait was called off or hc cannot reach its
          // machine: then the machine is out of reach, which the next round records.
          async () => {
            if (abort.signal.aborted) return;
            if (await answers(attempt.machine)) news = 'ended';
            else if (!attempt.offlineSince) { attempt.offlineSince = now(); offlineChanged = true; }
          }));
        try {
          await Promise.race([...waits, new Promise(resolve => {
            const timer = setTimeout(resolve, seconds * 1000 + 500);
            abort.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
          })]);
        } finally {
          abort.abort();
          signal?.removeEventListener('abort', stop);
        }
        if (reminded || offlineChanged) await exclusive(save);
        if (news) return { reason: news };
        for (const attempt of blocked) {
          const info = await hc.get(attempt.terminal).catch(() => ({ state: 'finished' }));
          if (info.state !== 'live') return { reason: 'ended' };
          // hc get gives the agent's status as { app, state }; hc wait and hc ls give it as a word.
          if ((info.status?.state ?? info.status) !== 'blocked') delete attempt.blockedSince;
        }
      }
    },

    // Operator-only: lifts a stop and starts the budgets again. The model has no tool for this.
    resume: () => exclusive(async () => {
      delete state.stopped;
      delete state.unusable;
      state.counters = { dispatches: 0, replans: 0 };
      state.startedAt = undefined;
      for (const row of state.tasks) if (row.status === 'failed') { row.status = 'pending'; row.attemptsUsed = 0; }
      await journal({ type: 'resumed' });
      await save();
      return summary();
    }),
  };
}
