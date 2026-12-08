import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createHc } from './hc.mjs';
import { createWorkspaces } from './herdr-workspace.mjs';
import { createEngine } from './supervisor-engine.mjs';

const text = { type: 'string' };
const words = { type: 'array', items: text };
const schema = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

export const supervisorToolNames = ['plan_read', 'plan_write', 'machines', 'dispatch', 'collect'];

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
        spec: { ...text, description: 'Your expansion of the goal into a complete specification: the user\'s explicit requirements, then every behaviour the goal leaves open with the choice you made and why. Every worker receives it. Required for the first plan; omit it later to keep it.' },
        objective: { ...schema({
          command: { ...text, description: 'One shell command, run by the engine in a clean checkout of the merged result on the task\'s machine, that prints the score as a number on its last line. It must be quick (well under 9 minutes), read only committed code and data, and measure on data held out from training.' },
          metric: { ...text, description: 'Name of the number, e.g. validation_accuracy or log_loss' },
          direction: { type: 'string', enum: ['maximize', 'minimize'] },
          protocol: { ...text, description: 'A short name for how the score is measured (data, split, seed, metric), e.g. cv5-seed0-v1. Scores are compared only under the same name: change it whenever the command would measure differently.' },
          minImprovement: { type: 'number', description: 'How much better than the integration branch an experiment must score to be merged. Default 0: any improvement.' },
          regressionTolerance: { type: 'number', description: 'How much worse an ordinary task may make the score and still be merged. Leave out for no limit.' },
        }, ['command', 'direction']), description: 'Only when the goal has one number to improve (a model\'s validation score, a benchmark time). Give it with the first plan; omit it later to keep it. Leave out when the goal has no such number.' },
        tasks: { type: 'array', items: schema({
          id: { ...text, description: 'Short stable ID such as T1 or api-tests' },
          title: text,
          description: { ...text, description: 'Everything a worker with no other context needs: files, behaviour, constraints.' },
          depends: { ...words, description: 'IDs of tasks whose merged result this task builds on' },
          needs: { ...words, description: 'Only what the task cannot be done without, e.g. linux, macos, gpu, x86_64, a tool such as node or uv, or a machine the user asked for. Not a label for a machine\'s general role; leave empty when any machine will do' },
          kind: { type: 'string', enum: ['baseline', 'experiment'], description: 'baseline: the one task that produces the first complete, end-to-end version of the final deliverable, however simple. Until it is accepted, only it and the tasks it depends on are dispatched. experiment: a trial whose result is not known in advance (a candidate model, an optimisation, an alternative approach). It is done when it ran as described and committed its evidence, even when the result is negative; its code is merged only when the result earns it. Leave out for ordinary tasks.' },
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
      parameters: schema({ taskId: text, machine: text, agent: text }),
      run: params => engine.dispatch(params),
    },
    collect: {
      description: 'Merge the branch of every worker that has stopped into a clean checkout and run the task\'s acceptance command. ' +
        'Returns the verified outcome of each finished worker. When none has stopped it waits up to waitSeconds and returns nothing settled. ' +
        'Do not call it again and again to wait: while workers run and nothing else is to be done, end your turn. ' +
        'You are woken with a message as soon as a worker stops, and then call collect.',
      parameters: schema({ waitSeconds: { type: 'integer', description: 'How long to wait when no worker has stopped, 1 to 600. Default 30.' } }),
      run: params => engine.collect({ waitSeconds: 30, ...params }),
    },
  };
}

const progressOf = status => JSON.stringify([status.tasks.map(row => [row.id, row.status, row.attemptsUsed]),
  status.running.length, status.budgets.dispatchesUsed, status.budgets.replansUsed]);

// Decides whether a supervisor about to stop should be sent back to work, and with what instruction. While workers run
// and nothing else is to be done it is let stop: the worker watch (below) wakes it when a worker stops.
export function nextNudge(status, memory) {
  if (!status.goal || status.complete || status.stopped) return undefined;
  const progress = progressOf(status);
  memory.idle = progress === memory.progress ? (memory.idle ?? 0) + 1 : 0;
  memory.progress = progress;
  if (memory.idle >= 3) return undefined;
  if (status.tasks.some(row => row.ready)) return 'Tasks are ready. Call dispatch.';
  if (status.running.length) return undefined;
  if (status.tasks.some(row => row.status === 'failed')) {
    return 'A task used all its attempts. Read the failure notes and call plan_write with a changed approach, then dispatch.';
  }
  return 'The goal is not complete. Call plan_read and continue.';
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
  const stopWatching = () => { watching?.abort(); watching = undefined; };
  const WAKE = {
    ended: 'A worker has stopped. Call collect and act on the results.',
    blocked: 'A worker has been stuck at a question too long. Call collect.',
    overdue: 'A worker ran past its time limit. Call collect.',
  };
  async function watchWorkers() {
    if (watching) return;
    const controller = watching = new AbortController();
    let result;
    try {
      const status = await engine.status();
      if (!status.goal || status.complete || status.stopped || !status.running.length) result = { reason: 'idle' };
      else result = await engine.watch({ signal: controller.signal });
    } catch (error) {
      // hc may be briefly unreachable: wait a minute so a broken watch does not wake the model in a loop.
      await new Promise(resolve => { const timer = setTimeout(resolve, 60_000); controller.signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
      result = { reason: 'error', message: error.message };
    }
    if (watching !== controller || controller.signal.aborted) return;
    watching = undefined;
    if (result.reason === 'idle' || result.reason === 'aborted') return;
    const content = WAKE[result.reason] ?? `Could not watch the workers (${result.message}). Call collect.`;
    pi.sendMessage({ customType: 'pi-supervisor', content, display: true }, { triggerTurn: true, deliverAs: 'followUp' });
  }
  pi.on('agent_start', stopWatching);
  pi.on('agent_settled', event => { if (!event.aborted) watchWorkers().catch(() => {}); });
  // A Supervisor reopened without a message (pi-supervisor run again with no goal) still hears from its workers.
  pi.on('session_start', () => { watchWorkers().catch(() => {}); });
  pi.on('session_shutdown', stopWatching);

  pi.on('agent_before_settle', async event => {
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
