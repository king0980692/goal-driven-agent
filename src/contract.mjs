import { createHash } from 'node:crypto';
import { posix } from 'node:path';

export function requireThat(condition, code, message) {
  if (!condition) throw Object.assign(new Error(message), { code });
}

export function object(value, label) {
  requireThat(value && [null, Object.prototype].includes(Object.getPrototypeOf(value)),
    'INVALID_INPUT', `${label} must be a JSON object`);
  return value;
}

export function string(value, label, limit = 2048) {
  requireThat(typeof value === 'string' && value.trim().length > 0 && value.length <= limit &&
    !/[\p{Cc}\p{Cf}]/u.test(value), 'INVALID_INPUT', `Invalid ${label}`);
  return value;
}

export function identifier(value, label, limit = 128) {
  string(value, label, limit);
  requireThat(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(value), 'INVALID_INPUT', `Invalid ${label}`);
  return value;
}

export function array(value, label) {
  requireThat(Array.isArray(value), 'INVALID_INPUT', `${label} must be an array`);
  return value;
}

export function integer(value, label, minimum = 0) {
  requireThat(Number.isSafeInteger(value) && value >= minimum, 'INVALID_INPUT', `Invalid ${label}`);
  return value;
}

export function localPath(value, label) {
  string(value, label);
  requireThat(posix.isAbsolute(value) && posix.normalize(value) === value, 'INVALID_INPUT',
    `${label} must be an absolute normalized path`);
  return value;
}

export function hexDigest(value, label) {
  requireThat(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value), 'INVALID_INPUT', `Invalid ${label}`);
  return value;
}

export function canonical(value) {
  if (value === null || ['string', 'boolean'].includes(typeof value) || Number.isFinite(value)) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  return '{' + Object.keys(object(value, 'value')).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

export const same = (left, right) => canonical(left) === canonical(right);
export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const digest = value => hash(canonical(value));

export function target(value) {
  object(value, 'target');
  const authority = object(value.receiverAuthority, 'receiver authority');
  requireThat(['native', 'core'].includes(authority.transport), 'INVALID_INPUT', 'Unknown receiver transport');
  for (const key of ['routeId', 'incarnation']) string(authority[key], key, 256);
  for (const key of ['machineId', 'terminalId', 'terminalGeneration', 'processIdentity', 'agentKind']) {
    string(value[key], key, 256);
  }
  for (const key of ['paneId', 'agentSessionId']) {
    if (value[key] !== undefined) string(value[key], key, 256);
  }
  localPath(value.cwd, 'target cwd');
  integer(value.stateVersion, 'target stateVersion');
  return value;
}

export function sameWorker(left, right) {
  if (!left?.machineId || !right?.machineId) return true;
  if (left.machineId !== right.machineId) return false;
  const leftTransport = left.receiverAuthority?.transport ?? left.transport;
  const rightTransport = right.receiverAuthority?.transport ?? right.transport;
  if (leftTransport !== rightTransport || !left.receiverAuthority || !right.receiverAuthority ||
      left.receiverAuthority.incarnation !== right.receiverAuthority.incarnation ||
      left.receiverAuthority.routeId !== right.receiverAuthority.routeId) return true;
  return ['terminalId', 'terminalGeneration', 'paneId', 'agentSessionId', 'processIdentity']
    .some(key => left[key] && left[key] === right[key]);
}

export function matchingObservation(observed, expected) {
  const { stateVersion, ...identity } = target(observed);
  const { stateVersion: expectedVersion, ...expectedIdentity } = expected;
  return stateVersion >= expectedVersion && same(identity, expectedIdentity);
}

export function evidenceRefs(value, { hashRequired = true } = {}) {
  return array(value, 'evidence refs').map(ref => {
    object(ref, 'evidence ref');
    string(ref.kind, 'evidence kind', 128);
    string(ref.ref, 'evidence location');
    if (hashRequired || ref.sha256 !== undefined) hexDigest(ref.sha256, 'evidence hash');
    return ref;
  });
}

export const pendingDelivery = task => task.delivery && !task.resolution && task.state !== 'closed';
export const taskById = (state, id) => state.tasks.find(task => task.id === id);
export const originKey = origin => canonical([origin.harness, origin.sessionId, origin.taskId]);
