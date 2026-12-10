import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHc } from './hc.mjs';
import { createWorkspaces } from './herdr-workspace.mjs';
import { createEngine } from './supervisor-engine.mjs';

const text = { type: 'string' };
const words = { type: 'array', items: text };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const supervisorToolNames = ['plan_read', 'plan_write', 'machines', 'dispatch', 'collect', 'decide'];

export function supervisorTools(engine) {
  return {
    plan_read: {
      description: 'Read the goal, every task with its status, running workers and remaining budgets. Call this first in every session.',
      parameters: schema({}),
      run: () => engine.plan(),
    },
    plan_write: {
      description: 'Create or replace the plan (plan.md). Give every task an acceptance command that exits 0 only when the task is done. ' +
        'Finished and running tasks cannot be changed. Naming a failed task again gives it fresh attempts.',
      parameters: schema({
        goal: { ...text, description: 'The goal in the user\'s words. Required for the first plan.' },
        spec: { ...text, description: 'Your design of the work: what success means and how it is checked; the user\'s explicit requirements, your assumptions where the goal is silent (each with its reason) and what is still open; what workers share (interfaces, data model, rules); and the first end-to-end result and how it is verified. Every worker receives it. Required for the first plan; omit it later to keep it, and give it again whenever the design changes.' },
        objective: { ...schema({
          command: { ...text, description: 'One shell command, run by the engine in a clean checkout of the merged result on the task\'s machine, that prints the score as a number on its last line. It must be quick (well under 9 minutes), read only committed code and data, and measure on data held out from training.' },
          metric: { ...text, description: 'Name of the number, e.g. validation_accuracy or log_loss' },
          direction: { type: 'string', enum: ['maximize', 'minimize'] },
          protocol: { ...text, description: 'A short name for how the score is measured (data, split, seed, metric), e.g. cv5-seed0-v1. Scores are compared only under the same name: change it whenever the command would measure differently.' },
          minImprovement: { type: 'number', description: 'Required, greater than 0. How much better than the integration branch an experiment must score to be merged: the smallest gain that is more than noise. For a rate (accuracy, error) measured on n held-out examples use at least one standard error, sqrt(p*(1-p)/n), e.g. 0.0044 for 81% on 7800 rows; for a loss or a timing, the spread you would expect between seeds or repeated runs. A smaller value merges chance differences that do not hold on unseen data.' },
          deliverable: { ...text, description: 'Path of the committed file the project hands over, when there is one (e.g. submission/submission.csv). The engine then refuses any merge that changes the score but leaves this file unchanged, so the code and the file it produces always agree.' },
          regressionTolerance: { type: 'number', description: 'How much worse an ordinary task may make the score and still be merged. Leave out for no limit.' },
        }, ['command', 'direction', 'minImprovement']), description: 'Only when the goal has one number to improve (a model\'s validation score, a benchmark time). Give it with the first plan; omit it later to keep it. Leave out when the goal has no such number.' },
        regression: { ...schema({
          command: { ...text, description: 'One shell command that runs the project\'s whole test suite (including acceptance tests the repository came with) in a clean checkout and reports every test on a line of its own, as TAP ("ok 3 - name" / "not ok 4 - name"), as "PASS name" / "FAIL name", or as node --test\'s default "✔ name" / "✖ name". Its exit code is ignored, so it may fail while the suite is only partly built. Must finish well under 9 minutes.' },
        }, ['command']), description: 'When the project has, or will have, a test suite. The engine runs the command on every merged result and refuses a merge that makes a test it saw passing fail, so later tasks cannot silently break earlier ones. Give it with the first plan; omit it later to keep it.' },
        tasks: { type: 'array', items: schema({
          id: { ...text, description: 'Short stable ID such as T1 or api-tests' },
          title: text,
          description: { ...text, description: 'Everything a worker with no other context needs: files, behaviour, constraints.' },
          depends: { ...words, description: 'IDs of tasks whose merged result this task builds on' },
          needs: { ...words, description: 'Only what the task cannot be done without, e.g. linux, macos, gpu, x86_64, a tool such as node or uv, or a machine the user asked for. Not a label for a machine\'s general role; leave empty when any machine will do' },
          kind: { type: 'string', enum: ['baseline', 'experiment', 'refactor'], description: 'refactor: work on what already works, which a check that fails first cannot show (restructuring, cleanup, review and hardening of existing code, documentation, the handover), whose acceptance command may already pass before it is done; the engine refuses to dispatch any other task whose acceptance command already passes. baseline: the one task that produces the first complete, end-to-end version of the final deliverable, however simple. Until it is accepted, only it and the tasks it depends on are dispatched. experiment: a trial whose result is not known in advance (a candidate model, an optimisation, an alternative approach). It is done when it ran as described and committed its evidence, even when the result is negative; its code is merged only when the result earns it. Leave out for ordinary tasks.' },
          dependsMerged: { ...words, description: 'IDs of tasks whose code this task needs on the integration branch. Unlike depends, an experiment that finished without being merged does not satisfy it. Rarely needed.' },
          agent: { ...text, description: 'Leave empty: the task\'s tier picks the agent. Name one only when the user\'s goal asks for that agent.' },
          tier: { type: 'string', enum: ['lightest', 'light', 'medium', 'tough'], description: 'Pick the lowest tier that can do the work; stronger tiers cost much more. lightest: trivial edits, configuration. light: a skeleton, shared protocol, check scripts, documentation, small changes. medium (usual): features with tests, training and tuning a model with known methods, assembling the final result. tough: only after medium failed, or for plainly novel or hard work; most plans have none. A failed attempt moves the task up one tier by itself.' },
          verify: { ...text, description: 'One shell command of at most 1000 characters, run in a clean checkout after merging, e.g. npm ci && npm test && npm run build. $PSV_PORT holds a free port for a check that starts a server.' },
        }, ['id', 'title', 'description', 'verify']) },
      }, ['tasks']),
      run: params => engine.writePlan(params),
    },
    machines: {
      description: 'List this machine and every machine added to hc with OS, CPU, memory, GPU, installed agents, load, and the operator\'s labels and notes saying what each machine is for.',
      parameters: schema({ refresh: { type: 'boolean', description: 'Probe the machines again instead of using cached traits' } }),
      run: params => engine.machines(params),
    },
    dispatch: {
      description: 'Start workers. With no arguments, every ready task goes to the least busy machine that satisfies its needs. ' +
        'Name a task with a machine or agent to place it yourself.',
      parameters: schema({ taskId: text, machine: text, agent: text,
        minutes: { type: 'number', description: 'Only with taskId: the time limit for this attempt, when you judge from an earlier attempt\'s progress that the tier\'s usual limit is wrong. At most the tier\'s limit times maxExtendFactor.' } }),
      run: params => engine.dispatch(params),
    },
    collect: {
      description: 'Merge the branch of every worker that has stopped into a clean checkout and run the task\'s acceptance command. ' +
        'Returns the verified outcome of each finished worker. When none has stopped it waits up to waitSeconds and returns nothing settled. ' +
        'Do not call it again and again to wait: while workers run and nothing else is to be done, end your turn. ' +
        'You are woken with a message as soon as a worker stops, and then call collect. ' +
        'A worker that reaches its time limit is not stopped: collect returns it under `decisions` with a progress report, and you call decide.',
      parameters: schema({ waitSeconds: { type: 'integer', description: 'How long to wait when no worker has stopped, 1 to 600. Default 30.' } }),
      run: params => engine.collect({ waitSeconds: 30, ...params }),
    },
    decide: {
      description: 'Decide about a worker that reached its time limit, listed under `decisions` by collect and plan_read. The worker keeps running until you decide; ' +
        'if you do not decide within decideWithinMinutes it is stopped and what it committed is checked. Judge from the report: `verifiedByEngine` is fact, `workerScreenUnverified` is only what the worker shows. ' +
        'extend: recent commits and a clear, short remainder; give the minutes that remainder needs (bounded by canExtendByMinutes). ' +
        'submit: it looks finished or nearly so; it is stopped and its commits are checked with the acceptance command. ' +
        'stop: no real progress, or the wrong direction; it is stopped, its commits are kept on its branch, and you then change the plan (split the task, simplify it, try another approach) or dispatch it again to take the commits over.',
      parameters: schema({ taskId: text, action: { type: 'string', enum: ['extend', 'submit', 'stop'] },
        minutes: { type: 'number', description: 'For extend: how many more minutes, counted from now.' },
        reason: { ...text, description: 'One sentence: what you saw and why you decided so. An extended worker is shown it.' } }, ['taskId', 'action']),
      run: params => engine.decide(params),
    },
  };
}

const progressOf = status => JSON.stringify([status.tasks.map(row => [row.id, row.status, row.attemptsUsed]),
  status.running.length, (status.decisions ?? []).map(row => [row.taskId, row.attempt]), status.budgets.dispatchesUsed, status.budgets.replansUsed]);

// The error that ended a run, when its last model call failed (the model's endpoint unreachable, a provider outage)
// rather than the model choosing to stop. Pi has already retried the call itself by then.
export function runError(messages) {
  const last = [...(messages ?? [])].reverse().find(message => message?.role === 'assistant');
  return last?.stopReason === 'error' ? String(last.errorMessage || 'the model call failed') : undefined;
}
// Minutes to wait before waking a Supervisor whose last run failed, by how many wake-ups have failed in a row. It keeps
// trying at the last interval for as long as the run is unfinished: an unattended run must outlast an outage.
export const RETRY_MINUTES = Object.freeze([1, 2, 5, 10, 15]);
export const retryDelayMinutes = failures => RETRY_MINUTES[Math.min(Math.max(failures, 0), RETRY_MINUTES.length - 1)];

// What the engine settled by itself, for the message that wakes the Supervisor.
export function settledReport(collected) {
  const lines = (collected?.settled ?? []).map(row => `- ${row.taskId} attempt ${row.attempt} on ${row.machine}: ${row.outcome}`
    + (row.experiment ? ` (experiment ${row.experiment}${row.integrated === false ? ', code not merged' : ''})` : '')
    + (row.score !== undefined ? `, score ${row.score}` : '')
    + (row.reason ? `: ${row.reason.split('\n')[0].slice(0, 240)}` : '')
    + (row.taskStatus ? ` [task now ${row.taskStatus}]` : ''));
  for (const row of collected?.redispatched ?? []) lines.push(`- ${row.taskId} placed again on ${row.machine} (${row.agent}, ${row.tier})`);
  return lines.join('\n');
}

// Decides whether a supervisor about to stop should be sent back to work, and with what instruction. While workers run
// and nothing else is to be done it is let stop: the worker watch (below) wakes it when a worker stops.
export function nextNudge(status, memory) {
  if (!status.goal || status.complete || status.stopped) return undefined;
  const progress = progressOf(status);
  memory.idle = progress === memory.progress ? (memory.idle ?? 0) + 1 : 0;
  memory.progress = progress;
  if (memory.idle >= 3) return undefined;
  if (status.decisions?.length) return `${status.decisions.map(row => row.taskId).join(', ')} reached the time limit and waits for your decision. Read the report under decisions (plan_read) and call decide.`;
  if (status.tasks.some(row => row.ready)) return 'Tasks are ready. Call dispatch.';
  if (status.running.length) return undefined;
  if (status.explore) return status.explore;
  if (status.home) return status.home;
  if (status.tasks.some(row => row.status === 'failed')) {
    return 'A task used all its attempts. Read the failure notes and call plan_write with a changed approach, then dispatch.';
  }
  return 'The goal is not complete. Call plan_read and continue.';
}

// A program status report (OSC 7501), which hc and herdr show for the terminal. Pi reports `done` when a run ends, but a
// Supervisor that ended its turn to wait for workers is not done: it reports `working` with what it waits for and how far
// the plan is, so the dashboard does not show a run in progress as idle.
export function statusReport(state, message, progress) {
  const pairs = [`state=${state}`, 'app=pi', `msg=${Buffer.from(message.replace(/\p{Cc}/gu, ' ')).toString('base64')}`,
    ...(Number.isInteger(progress) ? [`progress=${Math.min(100, Math.max(0, progress))}`] : [])];
  return `\x1b]7501;${pairs.join(':')}\x1b\\`;
}
export function waitingReport(status) {
  const done = status.tasks.filter(row => row.status === 'done').length;
  return statusReport('working', `等待 ${status.running.length} 個 Worker：${status.running.map(row => row.taskId).join('、')}（${done}/${status.tasks.length} 完成）`,
    Math.floor(done * 100 / status.tasks.length));
}

export default async function (pi) {
  const repo = process.env.PI_SUPERVISOR_REPO;
  if (!repo) throw new Error('pi-supervisor extension needs PI_SUPERVISOR_REPO; start it with the pi-supervisor command');
  const config = await readFile(join(homedir(), '.config', 'pi-supervisor', 'config.json'), 'utf8').then(JSON.parse, () => ({}));
  // Each task gets its own herdr workspace on the worker's machine; "workspaces": false turns that off.
  const hc = createHc({ binary: process.env.PI_SUPERVISOR_HC || 'hc' });
  // pi-supervisor --local passes how many workers this machine runs at once ("" for the default).
  if (process.env.PI_SUPERVISOR_LOCAL !== undefined) config.local = { slots: Number(process.env.PI_SUPERVISOR_LOCAL) || undefined };
  const engine = await createEngine({ repo, hc, config,
    workspaces: config.workspaces === false ? undefined : createWorkspaces({ hc }) });

  for (const [name, tool] of Object.entries(supervisorTools(engine))) {
    pi.registerTool({
      name, label: name, description: tool.description, parameters: tool.parameters,
      async execute(_callId, params) {
        try {
          const details = await tool.run(params ?? {});
          return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
        } catch (error) {
          // Refusals are data for the model to act on, not crashes.
          const details = { error: error.code ?? 'ERROR', message: error.message };
          return { content: [{ type: 'text', text: JSON.stringify(details) }], details, isError: true };
        }
      },
    });
  }

  const memory = {};

  // While the Supervisor is idle with workers running, one watch waits on them through hc (across machines) and wakes it
  // with a message when collect has something to settle. A run started for any reason (the operator typing, plan-view's
  // note, this wake-up) calls the watch off; an aborted run (Esc, the operator pausing) starts none.
  let watching;
  let reported = false;
  const report = text => { if (process.stdout.isTTY && process.env.PI_PROGRAM_STATUS !== '0') process.stdout.write(text); };
  const stopWatching = () => { watching?.abort(); watching = undefined; };
  // The error that ended the last run, while the model cannot be reached.
  let lastError;
  const WAKE = {
    overdue: 'A worker reached its time limit and is still running. Call collect for its progress report, then call decide.',
    error: 'Could not watch the workers. Call collect.',
  };
  // What engine.watch reports that the engine settles itself, without the model: a worker stopped, stuck too long, out of
  // time with no decision; a machine lost (its tasks go to other machines) or back (abandoned workers are stopped).
  const SETTLE = new Set(['ended', 'blocked', 'expired', 'lost', 'reachable']);
  const modelDown = () => Boolean(lastError);
  async function watchWorkers() {
    if (watching) return;
    const controller = watching = new AbortController();
    const aborted = () => watching !== controller || controller.signal.aborted;
    for (;;) {
      let result;
      let collected;
      try {
        const status = await engine.status();
        // Abandoned workers to stop and results to copy keep the watch going until their machine is back, even when the
        // run has ended.
        const loose = status.abandoned?.length || status.sharedNotCopied?.length;
        if (!status.goal || (!loose && (status.complete || status.stopped || !status.running.length))) result = { reason: 'idle' };
        else {
          // Said again shortly after, in case Pi's own `done` for the run that just ended comes later than this.
          const say = () => report(modelDown() ? statusReport('blocked', `模型無法連線（${lastError.slice(0, 80)}）；引擎繼續看守 ${status.running.length} 個 Worker`) : waitingReport(status));
          say();
          const again = setTimeout(() => { if (!aborted()) say(); }, 1500);
          reported = true;
          try { result = await engine.watch({ signal: controller.signal }); } finally { clearTimeout(again); }
        }
        // The engine settles stopped workers and lost machines itself, so nothing waits on the model to do it.
        if (SETTLE.has(result.reason) && !aborted()) collected = await engine.collect({ waitSeconds: 1 });
      } catch (error) {
        // hc may be briefly unreachable: wait a minute so a broken watch does not wake the model in a loop.
        await new Promise(resolve => { const timer = setTimeout(resolve, 60_000); controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
        result = { reason: 'error', message: error.message };
      }
      if (aborted()) return;
      if (result.reason === 'idle' || result.reason === 'aborted') {
        watching = undefined;
        // Nothing is left to wait for and no run follows: take the waiting status back.
        if (reported && !modelDown()) report(statusReport('done', 'pi-supervisor'));
        reported = false;
        return;
      }
      const news = settledReport(collected);
      // Nothing for the model to act on (a reminded worker, a reaped worker), or no model to act: keep watching. A
      // Supervisor whose model is down is woken by its retry timer and then reads what was settled meanwhile.
      if ((SETTLE.has(result.reason) && !news) || modelDown()) continue;
      watching = undefined;
      await backToPrimary();
      const content = news
        ? `The engine settled what changed while you waited:\n${news}\nCall plan_read and carry on: dispatch what is ready, and change the plan where a result calls for it.`
        : WAKE[result.reason] ?? `${WAKE.error} (${result.message})`;
      pi.sendMessage({ customType: 'pi-supervisor', content, display: true }, { triggerTurn: true, deliverAs: 'followUp' });
      return;
    }
  }
  // The Supervisor's model, and the fallbacks to try in turn when it cannot be reached (config.json fallbackModels, as
  // "provider/model"). They should reach the model by another route than the primary, e.g. a different proxy or provider.
  const fallbacks = (Array.isArray(config.fallbackModels) ? config.fallbackModels : []).filter(name => typeof name === 'string' && name.includes('/'));
  let models;
  let modelIndex = 0;
  let switchedAt = 0;
  let lastCtx;
  async function useModel(index) {
    const name = models?.[index];
    const [provider, ...rest] = (name ?? '').split('/');
    const model = name && lastCtx?.modelRegistry?.find(provider, rest.join('/'));
    if (!model || !(await pi.setModel(model).catch(() => false))) return false;
    await engine.journal({ type: 'supervisor_model', model: name, ...(lastError ? { because: lastError.slice(0, 200) } : {}) }).catch(() => {});
    modelIndex = index;
    switchedAt = Date.now();
    return true;
  }
  // After half an hour on a fallback, the next wake-up tries the primary model again.
  const backToPrimary = async () => { if (modelIndex > 0 && Date.now() - switchedAt > 30 * 60_000) await useModel(0); };
  let streak = 0;
  // A run that ended because the model could not be reached is not the Supervisor deciding to stop: nudges sent into it
  // fail the same way and would use up the nudging at once, leaving an unfinished run idle for good. Instead it is woken
  // again after a growing pause (RETRY_MINUTES), without limit while the run is unfinished; nothing about the plan or
  // the workers changes meanwhile, and the wake-up tells it to look at everything that happened.
  let failures = 0;
  let retry;
  const cancelRetry = () => { if (retry) clearTimeout(retry); retry = undefined; };
  async function retryLater() {
    cancelRetry();
    const status = await engine.status();
    if (!status.goal || status.complete || status.stopped) return;
    const minutes = retryDelayMinutes(failures);
    failures++;
    report(statusReport(streak > 1 ? 'blocked' : 'working', `模型呼叫失敗（${lastError.slice(0, 120)}），${minutes} 分鐘後重試（第 ${failures} 次）`));
    reported = true;
    // Workers are still watched and settled by the engine while the model is out.
    watchWorkers().catch(() => {});
    retry = setTimeout(() => {
      retry = undefined;
      pi.sendMessage({ customType: 'pi-supervisor', display: true,
        content: `Your last turn failed because the model could not be reached (${lastError}); you were woken again after a pause. The engine kept settling workers and placing tasks lost with a machine meanwhile: call plan_read, then collect, and carry on.` },
      { triggerTurn: true, deliverAs: 'followUp' });
    }, minutes * 60_000);
    retry.unref?.();
  }
  pi.on('agent_end', event => { lastError = runError(event.messages); });
  pi.on('agent_start', () => { stopWatching(); cancelRetry(); });
  pi.on('agent_settled', async (event, ctx) => {
    lastCtx = ctx ?? lastCtx;
    if (event.aborted) return;
    if (lastError) {
      streak++;
      // The next try goes to the next model on the list, so one unreachable endpoint does not stop the run.
      if (models?.length > 1) await useModel((modelIndex + 1) % models.length).catch(() => false);
      if (streak >= Math.max(2, models?.length ?? 1)) {
        await engine.alert('supervisor-model', `the Supervisor's model cannot be reached (${lastError.slice(0, 200)})${models?.length > 1 ? ` on any of ${models.join(', ')}` : '; no fallbackModels are configured'}. The engine keeps settling workers and placing lost tasks; planning waits for the model.`).catch(() => {});
      }
      retryLater().catch(() => {});
      return;
    }
    streak = 0;
    failures = 0;
    watchWorkers().catch(() => {});
  });
  // A Supervisor reopened without a message (pi-supervisor run again with no goal) still hears from its workers.
  pi.on('session_start', (_event, ctx) => {
    lastCtx = ctx ?? lastCtx;
    const active = ctx?.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    models = active ? [active, ...fallbacks.filter(name => name !== active)] : fallbacks;
    watchWorkers().catch(() => {});
  });
  pi.on('session_shutdown', () => { stopWatching(); cancelRetry(); });

  pi.on('agent_before_settle', async event => {
    // A failed model call is retried after a pause (above), not at once.
    if (lastError) return;
    const nudge = nextNudge(await engine.status(), memory);
    if (!nudge) return;
    return { entries: [...event.entries, { type: 'custom_message', customType: 'pi-supervisor', content: nudge, display: true }],
      continue: true };
  });

  pi.registerCommand('supervisor', {
    description: 'Show the plan, running workers and budgets',
    async handler(_args, ctx) { ctx.ui.notify(JSON.stringify(await engine.status(), null, 2), 'info'); },
  });
  pi.registerCommand('supervisor-resume', {
    description: 'Lift a budget stop, give failed tasks fresh attempts and start the budgets again',
    async handler(_args, ctx) {
      memory.idle = 0;
      ctx.ui.notify(JSON.stringify(await engine.resume(), null, 2), 'info');
    },
  });
}
