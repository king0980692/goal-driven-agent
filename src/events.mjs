import {
  array, evidenceRefs, hexDigest, identifier, integer, object, pendingDelivery, requireThat, same, string, taskById,
} from './contract.mjs';
import { importLegacy } from './legacy.mjs';
import { authorize, dispatchBinding, eligibleDispatch, goal, validateReceipt, workScope, written } from './policy.mjs';

function createTask(state, event) {
  requireThat(state.gateState !== 'closed', 'GATE_CLOSED', 'Project is closed');
  const task = object(event.task, 'task');
  const id = identifier(task.id, 'task ID');
  requireThat(!taskById(state, id), 'TASK_EXISTS', 'Task ID already exists');
  requireThat(task.goalVersion === state.goal.version, 'GOAL_VERSION', 'Task must name the active goal version');
  const dependencies = array(task.dependencies, 'dependencies');
  requireThat(new Set(dependencies).size === dependencies.length &&
    dependencies.every(dependency => typeof dependency === 'string' && taskById(state, dependency)),
  'INVALID_DEPENDENCY', 'Dependencies must name distinct existing tasks in this Project');
  // Dependency edges are immutable and point only to existing tasks, so creation cannot introduce a cycle.
  const mandate = object(task.mandate, 'mandate');
  for (const key of ['request', 'scope']) string(mandate[key], `mandate ${key}`);
  workScope(mandate);
  let acceptance;
  if (task.acceptance !== undefined) {
    const { artifact, sha256 } = object(task.acceptance, 'acceptance criteria');
    acceptance = { artifact: identifier(artifact, 'worktree artifact filename'), sha256: hexDigest(sha256, 'artifact digest') };
  }
  const retry = task.retryOf === undefined ? undefined : taskById(state, task.retryOf);
  requireThat(task.retryOf === undefined || retry?.resolution?.outcome === 'not_delivered', 'RECONCILE_REQUIRED',
    'A new attempt requires a prior independent not-delivered resolution');
  state.tasks.push({
    id, goalVersion: task.goalVersion, title: string(task.title, 'title', 160), member: string(task.member, 'member', 128),
    kind: string(task.kind, 'task kind', 128), executor: string(task.executor, 'executor', 256),
    dependencies, mandate, state: 'pending', evidenceRefs: [], ...(retry && { retryOf: retry.id }),
    ...(acceptance && { acceptance }),
    ...(task.acceptanceCriteria !== undefined && {
      acceptanceCriteria: string(task.acceptanceCriteria, 'draft acceptance criteria'),
    }),
  });
}

function openDelivery(state, event, legacy = false) {
  const task = taskById(state, event.taskId);
  requireThat(task && pendingDelivery(task) && (legacy || !task.origin), 'NO_OPEN_DELIVERY', 'No matching unresolved delivery');
  requireThat(task.delivery.commandId === event.commandId, 'COMMAND_MISMATCH', 'Unexpected delivery command');
  return task;
}

function recordObservation(state, event) {
  const task = openDelivery(state, event);
  const delivery = task.delivery;
  let changed = false;
  for (const receipt of array(event.receipts, 'receipts')) {
    validateReceipt(receipt, delivery);
    const existing = delivery.receipts.find(row => row.phase === receipt.phase);
    if (existing) {
      requireThat(same(existing, receipt), 'RECEIPT_CONFLICT', 'Receiver returned conflicting records for the same phase');
    } else {
      delivery.receipts.push(receipt);
      changed = true;
    }
  }
  const rejected = delivery.receipts.some(row => row.phase === 'rejected_before_write');
  const accepted = delivery.receipts.some(row => ['broker_accepted', 'pty_write_confirmed', 'turn_observed'].includes(row.phase));
  requireThat(!(rejected && accepted), 'RECEIPT_CONFLICT', 'Rejection conflicts with a receiver acceptance or write record');
  const status = rejected ? 'blocked' : delivery.receipts.some(written) ? 'submitted' : 'uncertain';
  if (task.state !== status) {
    task.state = status;
    changed = true;
  }
  if (event.observation !== undefined) {
    const observation = object(event.observation, 'observation');
    const metadata = { at: event.at, status: string(observation.status, 'observation status', 128) };
    if (observation.report !== undefined) {
      const report = object(observation.report, 'terminal report');
      requireThat(['PROGRESS', 'DECISION', 'DONE'].includes(report.kind), 'INVALID_INPUT', 'Unknown terminal report kind');
      metadata.report = { kind: report.kind, summary: string(report.summary, 'terminal summary', 260) };
    }
    delivery.observation = metadata;
    delivery.nextCheckAt = integer(event.nextCheckAt, 'next check time', event.at + 1);
    changed = true;
  }
  return changed;
}

function review(state, event) {
  const task = openDelivery(state, event, true);
  const objective = event.type === 'accept_delivery';
  requireThat(event.outcome !== 'verified' || !task.acceptance || objective, 'OBJECTIVE_REVIEW_REQUIRED',
    'The configured artifact must be independently read and verified');
  if (objective) {
    requireThat(task.acceptance && event.outcome === 'verified' &&
      task.delivery.observation?.report?.kind === 'DONE' && task.delivery.receipts.some(written),
    'RESULT_NOT_READY', 'Artifact acceptance requires a witnessed delivery and matching DONE');
  }
  requireThat(task.state !== 'dispatching', 'RECONCILE_REQUIRED', 'Wait for the attempt to finish or recover the recorded intent');
  const reviewer = string(event.reviewer, 'reviewer', 256);
  const executor = task.executor ?? string(event.legacyExecutor, 'legacy executor', 256);
  requireThat(reviewer !== executor && reviewer !== task.member && reviewer !== task.legacyRow?.ownerId &&
    reviewer !== task.legacyRow?.delivery?.mandate?.member, 'INDEPENDENT_REVIEW_REQUIRED',
  'The worker or executor cannot review their own result');
  const refs = evidenceRefs(event.evidenceRefs);
  requireThat(['verified', 'not_delivered'].includes(event.outcome), 'INVALID_INPUT', 'Unknown review outcome');
  const required = event.outcome === 'verified' ? 'artifact' : 'no_write_proof';
  requireThat(refs.some(ref => ref.kind === required), 'REVIEW_EVIDENCE_REQUIRED', `Review requires ${required}`);
  if (objective) {
    requireThat(refs[0].kind === 'artifact' && refs[0].sha256 === task.acceptance.sha256 &&
      refs[0].ref === task.delivery.expectedTarget.cwd + '/' + task.acceptance.artifact,
    'ARTIFACT_MISMATCH', 'Verified artifact must match the approved path and digest');
  }
  requireThat(event.outcome !== 'not_delivered' || !task.delivery.receipts.some(written), 'RECEIPT_CONFLICT',
    'Recorded write or observed turn conflicts with not-delivered resolution');
  task.state = objective ? 'accepted' : 'closed';
  task.evidenceRefs = [...(task.evidenceRefs ?? []), ...refs];
  task.resolution = { outcome: event.outcome, reviewer, executor, evidenceRefs: refs, at: event.at };
}

export function applyEvent(previous, event) {
  object(event, 'event');
  integer(event.at, 'event timestamp');
  if (!previous) {
    requireThat(event.type === 'initialize', 'PROJECT_UNINITIALIZED', 'First event must initialize the Project');
    return {
      schemaVersion: 1, version: 1, projectId: identifier(event.projectId, 'Project ID'),
      activeWriterHost: string(event.activeWriterHost, 'active writer host', 256),
      gateState: 'reconcile_only', goal: goal(event.goal, 1), tasks: [], approvals: [],
    };
  }
  const state = structuredClone(previous);
  switch (event.type) {
    case 'set_goal':
      requireThat(state.gateState === 'reconcile_only', 'GATE_CLOSED', 'Pause dispatch before changing the goal');
      state.goal = goal(event.goal, state.goal.version + 1);
      break;
    case 'set_gate':
      requireThat(state.gateState !== 'closed' && ['reconcile_only', 'approved', 'closed'].includes(event.gateState),
        'INVALID_TRANSITION', 'Unsupported Project gate transition');
      requireThat(event.goalVersion === state.goal.version, 'GOAL_VERSION', 'Gate approval must name the active goal');
      if (event.gateState === 'closed') {
        requireThat(!state.tasks.some(pendingDelivery) &&
          state.tasks.some(task => task.goalVersion === state.goal.version && task.resolution?.outcome === 'verified') &&
          state.tasks.filter(task => !task.origin && task.goalVersion === state.goal.version)
            .every(task => task.state === 'closed' || task.state === 'accepted'),
        'RECONCILE_REQUIRED', 'Closing the Project requires verified work and adjudication of all open work');
      }
      state.gateState = event.gateState;
      state.gateReceipt = {
        operator: string(event.operator, 'operator', 256), ref: string(event.ref, 'gate approval ref'),
        goalVersion: event.goalVersion, at: event.at,
      };
      break;
    case 'create_task':
      createTask(state, event);
      break;
    case 'prepare_dispatch': {
      const binding = dispatchBinding(state, event);
      eligibleDispatch(state, binding);
      const plans = state.dispatchPlans ??= [];
      requireThat(!plans.some(plan => plan.commandId === binding.commandId), 'COMMAND_EXISTS', 'Command ID already prepared');
      plans.push({ ...binding, approvalId: identifier(event.approvalId, 'approval ID'), at: event.at });
      break;
    }
    case 'approve_dispatch': {
      const id = string(event.approvalId, 'approval ID', 256);
      requireThat(!state.approvals.some(approval => approval.id === id), 'APPROVAL_EXISTS', 'Approval ID already exists');
      const binding = dispatchBinding(state, event);
      eligibleDispatch(state, binding);
      const expiresAt = event.expiresAt === undefined ? undefined :
        integer(event.expiresAt, 'approval expiration', event.at + 1);
      state.approvals.push({
        id, binding, operator: string(event.operator, 'operator', 256), ref: string(event.ref, 'approval ref'), at: event.at,
        ...(expiresAt !== undefined && { expiresAt }),
      });
      break;
    }
    case 'claim_dispatch': {
      const { task, binding, approval } = authorize(state, event);
      const { commandId, payloadDigest, expectedTarget } = binding;
      task.state = 'dispatching';
      task.delivery = {
        id: commandId, commandId, payloadDigest, expectedTarget, receiverAuthority: expectedTarget.receiverAuthority,
        approvalId: approval.id, approvalRef: approval.ref, marker: `[project:${state.projectId}/${task.id}/${commandId}]`,
        nextCheckAt: integer(event.nextCheckAt, 'next check time', event.at),
        receipts: [{ phase: 'intent', commandId, payloadDigest, observedTarget: expectedTarget,
          approvalRef: approval.ref, at: event.at }],
      };
      break;
    }
    case 'observe_delivery':
      if (!recordObservation(state, event)) return previous;
      break;
    case 'review_delivery':
    case 'accept_delivery':
      review(state, event);
      break;
    case 'import_legacy':
      requireThat(state.gateState === 'reconcile_only', 'GATE_CLOSED', 'Pause dispatch before importing legacy work');
      if (!importLegacy(state, event.export)) return previous;
      break;
    case 'deny_dispatch':
      state.lastDenial = {
        taskId: string(event.taskId, 'task ID', 256), commandId: string(event.commandId, 'command ID', 256),
        reason: string(event.reason, 'denial reason', 128), at: event.at,
      };
      break;
    default:
      requireThat(false, 'UNKNOWN_EVENT', 'Unknown Project event');
  }
  state.version++;
  return state;
}
