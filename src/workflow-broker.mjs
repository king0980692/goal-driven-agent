import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { hash, identifier, integer, object, requireThat, same, string, taskById, target } from './contract.mjs';
import { prepareDispatch } from './runtime.mjs';
import { supervisorTools } from './supervisor-tools.mjs';

async function readArtifact(task) {
  const { artifact, sha256 } = task.acceptance;
  const cwd = task.delivery.expectedTarget.cwd;
  requireThat(await realpath(cwd) === cwd, 'ARTIFACT_PATH', 'Approved worktree no longer resolves to its exact path');
  const path = join(cwd, artifact);
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error.code === 'ENOENT') throw Object.assign(new Error('Worktree artifact is missing'), { code: 'ARTIFACT_MISSING' });
    if (error.code === 'ELOOP') throw Object.assign(new Error('Worktree artifact is a symlink'), { code: 'ARTIFACT_PATH' });
    throw error;
  }
  try {
    const before = await file.stat({ bigint: true });
    requireThat(before.isFile() && before.nlink === 1n && before.size <= 1024n * 1024n,
      'ARTIFACT_PATH', 'Artifact must be a standalone regular file of at most 1 MiB');
    const buffer = Buffer.alloc(Number(before.size) + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    requireThat(before.size === BigInt(offset) && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs,
      'ARTIFACT_UNSTABLE', 'Artifact changed during review');
    const actual = hash(buffer.subarray(0, offset));
    requireThat(actual === sha256, 'ARTIFACT_MISMATCH', 'Worktree artifact failed the acceptance digest');
    return { kind: 'artifact', ref: path, sha256: actual };
  } finally {
    await file.close();
  }
}

// Only the broker host receives the privileged operator/reviewer ports. The harness receives supervisor.invoke.
export function createWorkflowBroker({ writer, projectId, runtime, workers, clock = Date.now }) {
  const registeredWorkers = structuredClone(object(workers, 'worker registry'));
  for (const entry of Object.values(registeredWorkers)) {
    string(entry.executor, 'registered worker executor', 256);
    target(entry.target);
  }
  const load = () => writer.load(projectId);
  const commit = (expectedVersion, event) => writer.commit(expectedVersion, { ...event, at: clock() });

  function getPlan(state, commandId) {
    identifier(commandId, 'command ID');
    const plan = state.dispatchPlans?.find(item => item.commandId === commandId);
    requireThat(plan, 'DISPATCH_UNPREPARED', 'No prepared dispatch for this command');
    requireThat(Object.values(registeredWorkers).some(worker =>
      worker.executor === taskById(state, plan.taskId)?.executor && same(worker.target, plan.expectedTarget)),
    'TARGET_CHANGED', 'The original worker registration is no longer active');
    return plan;
  }

  const handlers = {
    project_status() { return load(); },
    project_draft_task({ expectedVersion, id, title, kind, executor, dependencies, request, scope, acceptanceCriteria, access, risk }) {
      const state = commit(integer(expectedVersion, 'expected Project version', 1), {
        type: 'create_task',
        task: {
          id, title, kind, executor, dependencies, acceptanceCriteria, goalVersion: load().goal.version,
          member: 'claude-primary', mandate: { request, scope, access, risk },
        },
      });
      return taskById(state, id);
    },
    project_propose({ task, expectedVersion }) {
      integer(expectedVersion, 'expected Project version', 1);
      requireThat(task?.acceptance, 'OBJECTIVE_REVIEW_REQUIRED', 'A proposed workflow task needs artifact acceptance criteria');
      const state = commit(expectedVersion, { type: 'create_task', task });
      return taskById(state, task.id);
    },
    dispatch_prepare({ taskId, workerId }) {
      identifier(workerId, 'worker ID');
      const state = load();
      const worker = Object.hasOwn(registeredWorkers, workerId) && registeredWorkers[workerId];
      requireThat(worker, 'TARGET_DENIED', 'Worker is not registered through a versioned Herdr receiver');
      requireThat(taskById(state, taskId)?.executor === worker.executor, 'TARGET_DENIED',
        'Task executor must match an explicitly registered worker');
      const commandId = randomUUID();
      const approvalId = randomUUID();
      const { wirePayload, ...binding } = prepareDispatch(state, {
        taskId, commandId, expectedTarget: worker.target, payload: {},
      });
      commit(state.version, { type: 'prepare_dispatch', ...binding, approvalId });
      return { ...binding, approvalId, wirePayload };
    },
    dispatch_submit({ commandId }) {
      const plan = getPlan(load(), commandId);
      return runtime.dispatch({ ...plan, payload: {} });
    },
    dispatch_reconcile() { return runtime.tick(); },
  };

  return {
    supervisor: Object.freeze({
      async invoke(method, input) {
        requireThat(typeof method === 'string' && Object.hasOwn(supervisorTools, method),
          'TOOL_DENIED', 'Tool is outside the Supervisor registry');
        object(input, 'tool parameters');
        const { required } = supervisorTools[method].parameters;
        requireThat(Object.keys(input).length === required.length && required.every(key => Object.hasOwn(input, key)),
          'INVALID_INPUT', 'Parameters must match the declared method schema');
        return handlers[method](input);
      },
    }),
    operator: Object.freeze({
      async approve({ commandId, operator, ref, expiresAt = clock() + 300_000 }) {
        const state = load();
        const plan = getPlan(state, commandId);
        const next = commit(state.version, { ...plan, type: 'approve_dispatch', operator, ref, expiresAt });
        return next.approvals.find(approval => approval.id === plan.approvalId);
      },
    }),
    reviewer: Object.freeze({
      async accept({ taskId, commandId, reviewer }) {
        const state = load();
        const task = taskById(state, taskId);
        requireThat(task?.delivery?.commandId === commandId && task.acceptance && task.state === 'submitted' &&
          task.delivery.observation?.report?.kind === 'DONE', 'RESULT_NOT_READY', 'No matching delivered result to review');
        requireThat(reviewer !== task.executor && reviewer !== task.member, 'INDEPENDENT_REVIEW_REQUIRED',
          'Executor cannot review their own artifact');
        const evidence = await readArtifact(task);
        const next = commit(state.version, {
          type: 'accept_delivery', taskId, commandId, outcome: 'verified', reviewer, evidenceRefs: [evidence],
        });
        return taskById(next, taskId);
      },
    }),
  };
}
