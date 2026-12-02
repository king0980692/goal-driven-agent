import {
  array, digest, evidenceRefs, hexDigest, identifier, integer, localPath, matchingObservation,
  object, pendingDelivery, requireThat, same, sameWorker, string, target, taskById,
} from './contract.mjs';

export const receiptPhases = new Set(['broker_accepted', 'pty_write_confirmed', 'turn_observed', 'rejected_before_write']);
export const written = receipt => ['pty_write_confirmed', 'turn_observed'].includes(receipt.phase);

// Retain the existing DSH member kinds, engine aliases and limited-member scope, plus Pi's Native write restriction.
const assistantKinds = ['inventory', 'documentation-summary', 'reference-search'];
const members = {
  'claude-primary': { engines: ['claude', 'claude-code'], kinds: [...assistantKinds, 'review', 'diagnose', 'implement'] },
  'agy-assist': { engines: ['agy', 'antigravity', 'antigravity-cli'], kinds: assistantKinds },
};

export function workScope(value) {
  requireThat(['read-only', 'write'].includes(value.access) && ['low', 'medium', 'high'].includes(value.risk),
    'INVALID_WORK_SCOPE', 'Specify task access and risk explicitly');
}

export function goal(value, version) {
  object(value, 'goal');
  requireThat(value.version === version, 'GOAL_VERSION', 'Goal version must be the next version');
  string(value.approvalRef, 'goal approval ref');
  string(value.acceptanceRef, 'goal acceptance ref');
  requireThat(evidenceRefs(value.evidenceRefs).length > 0, 'GOAL_EVIDENCE_REQUIRED', 'Goal requires hashed evidence');
  for (const scope of array(value.scope, 'goal scope')) {
    object(scope, 'scope');
    requireThat(scope.action === 'dispatch', 'OUTSIDE_SCOPE', 'Unsupported scope action');
    for (const key of ['member', 'kind']) string(scope[key], key, 128);
    localPath(scope.cwd, 'scope cwd');
    workScope(scope);
  }
  integer(value.dispatchLimit, 'goal dispatch limit');
  return value;
}

export function dispatchBinding(state, request) {
  object(request, 'dispatch binding');
  const taskId = identifier(request.taskId, 'task ID');
  requireThat(request.goalVersion === state.goal.version, 'GOAL_VERSION', 'Dispatch must name the active goal');
  const expectedTarget = target(request.expectedTarget);
  requireThat(typeof request.allowTerminalBinding === 'boolean', 'INVALID_INPUT', 'Explicit target binding is required');
  requireThat(expectedTarget.agentSessionId || request.allowTerminalBinding, 'WEAKER_BINDING_NOT_APPROVED',
    'A target without a session identity requires explicit approval of its observed terminal binding');
  return {
    projectId: state.projectId, goalVersion: state.goal.version, taskId, action: 'dispatch',
    commandId: identifier(request.commandId, 'command ID'),
    payloadDigest: hexDigest(request.payloadDigest, 'payload digest'), expectedTarget,
    allowTerminalBinding: request.allowTerminalBinding,
  };
}

export function eligibleDispatch(state, binding) {
  const task = taskById(state, binding.taskId);
  requireThat(state.gateState === 'approved', 'GATE_CLOSED', 'Project has no active dispatch gate');
  requireThat(task && task.goalVersion === state.goal.version && !task.origin, 'TASK_INELIGIBLE',
    'Dispatch requires a native Project task under the active goal');
  requireThat(task.acceptanceCriteria === undefined || task.acceptance, 'OBJECTIVE_REVIEW_REQUIRED',
    'This task is a draft. Record its objective acceptance before preparing delivery.');
  requireThat(task.state === 'pending' && !task.delivery, 'DELIVERY_EXISTS', 'Task has already been claimed');
  requireThat(task.dependencies.every(id => taskById(state, id)?.resolution?.outcome === 'verified'),
    'DEPENDENCY_UNVERIFIED', 'All dependencies require independent verification');
  requireThat(state.goal.scope.some(scope => scope.action === binding.action &&
    scope.member === task.member && scope.kind === task.kind && scope.cwd === binding.expectedTarget.cwd &&
    scope.access === task.mandate.access && scope.risk === task.mandate.risk),
  'OUTSIDE_SCOPE', 'Member, task kind, access, risk and exact target cwd must match an approved scope');
  const member = Object.hasOwn(members, task.member) && members[task.member];
  requireThat(member && member.engines.includes(binding.expectedTarget.agentKind) && member.kinds.includes(task.kind),
    'MEMBER_POLICY', 'Task and target engine must match the selected member');
  requireThat(task.member !== 'agy-assist' || (task.mandate.access === 'read-only' && task.mandate.risk === 'low'),
    'MEMBER_POLICY', 'agy is limited to low-risk read-only assistance');
  requireThat(task.mandate.access !== 'write' ||
    (task.member === 'claude-primary' && task.kind === 'implement' && binding.expectedTarget.receiverAuthority.transport === 'native'),
  'MEMBER_POLICY', 'Write scope requires a Native Claude implementation task');
  requireThat(!state.tasks.some(row => row.delivery?.commandId === binding.commandId), 'COMMAND_EXISTS',
    'Command ID already belongs to a recorded delivery');
  requireThat(!state.tasks.some(row => pendingDelivery(row) && sameWorker(row.delivery.expectedTarget, binding.expectedTarget)),
    'TARGET_OCCUPIED', 'A possibly overlapping target is awaiting adjudication');
  requireThat(state.tasks.filter(row => row.goalVersion === state.goal.version && row.delivery && !row.origin).length <
    state.goal.dispatchLimit, 'DISPATCH_LIMIT', 'Goal dispatch limit exhausted');
  return task;
}

export function authorize(state, request) {
  const binding = dispatchBinding(state, request);
  const task = eligibleDispatch(state, binding);
  const approval = state.approvals.find(row => row.id === request.approvalId);
  requireThat(approval && same(approval.binding, binding), 'APPROVAL_MISMATCH',
    'A recorded human approval must match the active goal, task, command, payload and target');
  requireThat(approval.expiresAt === undefined || integer(request.at, 'dispatch timestamp') < approval.expiresAt,
    'APPROVAL_EXPIRED', 'Operator approval has expired');
  return { task, binding, approval };
}

export function bindPayload({ taskId, commandId, expectedTarget, payload }) {
  object(payload, 'dispatch payload');
  return { taskId, commandId, expectedTarget, payloadDigest: digest(payload) };
}

export function validateReceipt(value, delivery) {
  object(value, 'receiver receipt');
  requireThat(receiptPhases.has(value.phase), 'INVALID_RECEIPT', 'Unknown receiver receipt phase');
  const matchesTarget = value.phase === 'turn_observed' || value.phase === 'rejected_before_write'
    ? matchingObservation(value.observedTarget, delivery.expectedTarget)
    : same(target(value.observedTarget), delivery.expectedTarget);
  requireThat(value.commandId === delivery.commandId && value.payloadDigest === delivery.payloadDigest &&
    matchesTarget, 'RECEIPT_MISMATCH',
  'Receipt must bind the original command, payload and target');
  requireThat(evidenceRefs([value.evidence])[0].kind === 'receiver_record', 'INVALID_RECEIPT',
    'Receiver receipt requires a hashed receiver record');
  integer(value.at, 'receipt timestamp');
  return value;
}
