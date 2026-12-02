import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { digest, hash, taskById } from '../src/contract.mjs';
import { attachDsh, attachPi } from '../src/harness-adapter.mjs';
import { exportDsh, legacyExport } from '../src/legacy.mjs';
import { loadProject, openProjectWriter } from '../src/project-store.mjs';
import { createRuntime, prepareDispatch } from '../src/runtime.mjs';

const projectId = 'fixture';
const proof = kind => ({ kind, ref: 'fixture:record', sha256: hash('fixture') });
const expectedTarget = {
  machineId: 'machine', terminalId: 'terminal', terminalGeneration: 'generation', processIdentity: 'pid-start',
  cwd: '/repo', agentKind: 'claude', agentSessionId: 'agent-session', paneId: 'pane', stateVersion: 4,
  receiverAuthority: { transport: 'native', routeId: 'route', incarnation: 'incarnation' },
};
const goal = {
  version: 1, approvalRef: 'fixture:goal', acceptanceRef: 'fixture:acceptance', evidenceRefs: [proof('plan')],
  scope: [{ action: 'dispatch', member: 'claude-primary', kind: 'review', cwd: '/repo', access: 'read-only', risk: 'low' }],
  dispatchLimit: 8,
};

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'project-fixture-'));
  const config = { directory, projectId };
  const writer = openProjectWriter({ ...config, initialize: { goal, at: 1 } });
  t.after(() => { writer.close(); rmSync(directory, { recursive: true, force: true }); });
  return { writer, config };
}

const commit = (writer, event) => writer.commit(writer.load(projectId).version, { at: 2, ...event });
const approveGate = writer => commit(writer, {
  type: 'set_gate', gateState: 'approved', goalVersion: 1, operator: 'operator', ref: 'fixture:gate',
});
const newTask = (id, extra = {}) => ({
  id, goalVersion: 1, title: id, member: 'claude-primary', executor: 'worker', kind: 'review', dependencies: [],
  mandate: { request: 'Check fixture', scope: 'Read fixture only', access: 'read-only', risk: 'low' }, ...extra,
});
const create = (writer, id, extra) => commit(writer, { type: 'create_task', task: newTask(id, extra) });
const request = (taskId, target = expectedTarget) => ({
  taskId, commandId: `command-${taskId}`, expectedTarget: target, payload: { request: 'Check fixture' },
  goalVersion: 1, approvalId: `approval-${taskId}`,
});
const approve = (writer, dispatch) => {
  const { wirePayload, ...binding } = prepareDispatch(writer.load(projectId), dispatch);
  commit(writer, { type: 'approve_dispatch', ...binding, approvalId: dispatch.approvalId, operator: 'operator', ref: 'fixture:dispatch' });
  return binding;
};
const receipt = ({ commandId, payloadDigest, expectedTarget }, phase, observedTarget = expectedTarget) => ({
  phase, commandId, payloadDigest, observedTarget, at: 10, evidence: proof('receiver_record'),
});
const receiver = submit => ({
  inspect: async ({ expectedTarget }) => ({
    target: expectedTarget, protocolVersion: 1, durableCommandLookup: true, atomicTargetAdmission: true,
  }),
  lookup: async () => ({}),
  submit,
});
const review = (taskId, commandId, outcome = 'verified', reviewer = 'reviewer') => ({
  type: 'review_delivery', taskId, commandId, outcome, reviewer,
  evidenceRefs: [proof(outcome === 'verified' ? 'artifact' : 'no_write_proof')],
});

test('Pi and DSH share a Project view, and the same legacy export imports once', t => {
  const { writer, config } = setup(t);
  const piExport = legacyExport({ harness: 'pi', sessionId: 'old-pi', sourceRef: 'fixture:pi', sourceDigest: hash('journal'),
    rows: [
      { id: 'one', title: 'Open', state: 'dispatching',
        delivery: { id: 'original-command', marker: '[old]', target: expectedTarget } },
      { id: 'two', title: 'Old closed', state: 'closed', resolution: { disposition: 'verified', evidence: '/artifact' },
        delivery: { id: 'done', marker: '[done]', target: expectedTarget } },
    ],
  });
  const dshRow = { id: 'dsh-open', status: 'in_progress', subject: 'Open',
    description: 'Readable\n\n--- herdr-delivery-v1 ---\n' + JSON.stringify({
      schemaVersion: 1, id: 'original-command', taskId: 'dsh-open', rootSessionId: 'old-dsh', marker: '[dsh]',
      target: expectedTarget, state: 'submitted',
    }) };
  const dshContext = {
    subagents: { rootOf: () => ({ id: 'old-dsh' }) },
    agentTeams: { isEnabled: () => true, listTasks: () => [dshRow] },
  };
  const dshExport = exportDsh({ ctx: dshContext, caller: {}, sourceRef: 'fixture:dsh' });
  for (const exported of [piExport, dshExport]) {
    const committed = commit(writer, { type: 'import_legacy', export: exported });
    assert.deepEqual(commit(writer, { type: 'import_legacy', export: exported }), committed);
  }
  const pi = attachPi({ sessionManager: { getSessionId: () => 'new-session' } }, config);
  const dsh = attachDsh(dshContext, {}, config);
  const state = pi.status();
  assert.deepEqual(dsh.status(), state);
  assert.deepEqual(state.tasks.map(task => task.state), ['uncertain', 'closed', 'uncertain']);
  assert.deepEqual(state.tasks.filter(task => task.state === 'uncertain').map(task => task.delivery.commandId),
    ['original-command', 'original-command']);
  assert.deepEqual(state.tasks.map(task => task.origin.harness), ['pi', 'pi', 'dsh']);
  assert.equal(state.tasks[0].origin.sourceDigest, piExport.sourceDigest);
  const proposal = dsh.requestTask(newTask('from-dsh'), state.version);
  assert.equal(pi.status().tasks.length, 3);
  writer.commit(proposal.expectedVersion, { ...proposal.event, at: 3 });
  assert.equal(pi.status().tasks.length, 4);
  assert.throws(() => loadProject({ ...config, projectId: 'unrelated' }), { code: 'PROJECT_MISMATCH' });
  const nextDirectory = join(config.directory, 'second');
  const other = openProjectWriter({ directory: nextDirectory, projectId: 'other', initialize: { goal, at: 1 } });
  try { assert.deepEqual(other.load('other').tasks, []); } finally { other.close(); }
  assert.throws(() => commit(writer, { type: 'import_legacy', export: { ...piExport, sourceRef: 'modified' } }),
    { code: 'LEGACY_HASH_MISMATCH' });
  assert.deepEqual(loadProject(config), writer.load(projectId));
});

test('the writer lock, stale CAS, and crash recovery preserve a single committed version', async t => {
  const { writer, config } = setup(t);
  const child = (command, event) => spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openProjectWriter } from ${JSON.stringify(new URL('../src/project-store.mjs', import.meta.url).href)};
    const writer = openProjectWriter(JSON.parse(process.argv[1]));
    ${command}
    process.kill(process.pid, 'SIGKILL');
  `, JSON.stringify(config), JSON.stringify(event ?? null)], { encoding: 'utf8', timeout: 10_000 });
  const blocked = child('');
  assert.equal(blocked.status, 1, blocked.stderr);
  assert.match(blocked.stderr, /writer lock/u);
  approveGate(writer);
  create(writer, 'crash');
  const dispatch = request('crash');
  const binding = approve(writer, dispatch);
  const before = writer.load(projectId);
  assert.throws(() => writer.commit(before.version - 1, { type: 'create_task', task: newTask('stale'), at: 2 }),
    { code: 'STALE_VERSION' });
  writer.close();
  assert.equal(child('').signal, 'SIGKILL');
  assert.deepEqual(loadProject(config), before);
  const claimed = child('const state = writer.load("fixture"); writer.commit(state.version, JSON.parse(process.argv[2]));',
    { ...binding, approvalId: dispatch.approvalId, type: 'claim_dispatch', at: 12, nextCheckAt: 1000 });
  assert.equal(claimed.signal, 'SIGKILL', claimed.stderr);

  const recovered = openProjectWriter(config);
  try {
    let sends = 0;
    const runtime = createRuntime({ writer: recovered, projectId, clock: () => 20,
      adapters: { native: receiver(async () => { sends++; }) } });
    assert.equal(taskById(recovered.load(projectId), 'crash').state, 'dispatching');
    assert.throws(() => commit(recovered, review('crash', dispatch.commandId)), { code: 'RECONCILE_REQUIRED' });
    assert.equal((await runtime.tick()).unresolved[0].state, 'uncertain');
    await assert.rejects(runtime.dispatch(dispatch), { code: 'DELIVERY_EXISTS' });
    assert.equal(sends, 0);
  } finally { recovered.close(); }
});

test('dispatch denies dependencies, changed goal, out-of-scope requests, and a stale target', async t => {
  const { writer } = setup(t);
  process.env.AUTO_APPROVE = '1';
  t.after(() => { delete process.env.AUTO_APPROVE; });
  approveGate(writer);
  create(writer, 'dependency');
  create(writer, 'blocked', { dependencies: ['dependency'] });
  create(writer, 'outside', { kind: 'implement' });
  create(writer, 'stale-version');
  create(writer, 'no-approval');
  assert.throws(() => create(writer, 'cycle', { dependencies: ['cycle'] }), { code: 'INVALID_DEPENDENCY' });
  let sends = 0;
  const native = receiver(async () => { sends++; });
  const runtime = createRuntime({ writer, projectId, adapters: { native } });
  await assert.rejects(runtime.dispatch(request('blocked')), { code: 'DEPENDENCY_UNVERIFIED' });
  await assert.rejects(runtime.dispatch(request('outside')), { code: 'OUTSIDE_SCOPE' });
  await assert.rejects(runtime.dispatch(request('no-approval')), { code: 'APPROVAL_MISMATCH' });
  assert.equal(writer.load(projectId).lastDenial.reason, 'APPROVAL_MISMATCH');
  const stale = request('stale-version');
  approve(writer, stale);
  await assert.rejects(runtime.dispatch({ ...stale, payload: { request: 'Different payload' } }), { code: 'APPROVAL_MISMATCH' });
  native.inspect = async () => ({
    target: { ...expectedTarget, stateVersion: 6 }, protocolVersion: 1, durableCommandLookup: true, atomicTargetAdmission: true,
  });
  await assert.rejects(runtime.dispatch(stale), { code: 'TARGET_CHANGED' });
  native.inspect = async () => ({ target: expectedTarget });
  await assert.rejects(runtime.dispatch(stale), { code: 'RECEIVER_UNSUPPORTED' });
  commit(writer, { type: 'set_gate', gateState: 'reconcile_only', goalVersion: 1, operator: 'operator', ref: 'fixture:pause' });
  commit(writer, { type: 'set_goal', goal: { ...goal, version: 2 } });
  await assert.rejects(runtime.dispatch(stale), { code: 'GOAL_VERSION' });
  assert.equal(sends, 0);
});

test('concurrent Native and Core claims admit one send; lost reply and terminal echo do not release it', async t => {
  const { writer, config } = setup(t);
  approveGate(writer);
  create(writer, 'native');
  create(writer, 'core');
  const nativeRequest = request('native');
  const coreTarget = { ...expectedTarget, receiverAuthority: { transport: 'core', routeId: 'core', incarnation: 'core-instance' } };
  const coreRequest = request('core', coreTarget);
  approve(writer, nativeRequest);
  approve(writer, coreRequest);
  const sends = [];
  let nativeReceipt;
  const native = receiver(async wire => {
    sends.push('native');
    const task = taskById(loadProject(config), 'native');
    assert.equal(task.state, 'dispatching');
    assert.equal(wire.payloadDigest, digest(wire.payload));
    assert.equal(task.delivery.marker, wire.payload.marker);
    nativeReceipt = receipt(wire, 'broker_accepted');
    throw Object.assign(new Error('reply lost'), { code: 'LOST_REPLY' });
  });
  const core = receiver(async () => { sends.push('core'); });
  const runtime = createRuntime({ writer, projectId, clock: () => 40, adapters: { native, core } });
  const results = await Promise.allSettled([runtime.dispatch(nativeRequest), runtime.dispatch(coreRequest)]);
  assert.equal(results[0].value.state, 'uncertain');
  assert.equal(results[1].reason.code, 'TARGET_OCCUPIED');
  assert.deepEqual(sends, ['native']);
  writer.close();

  const recovered = openProjectWriter(config);
  try {
    native.lookup = async () => ({ receipts: [nativeReceipt] });
    native.observe = async () => ({
      target: { ...expectedTarget, stateVersion: 7 }, text: 'PI_SUPERVISOR_STATUS command-native DONE echo only',
    });
    const recovery = createRuntime({ writer: recovered, projectId, clock: () => 50, adapters: { native, core } });
    await recovery.tick();
    const task = taskById(recovered.load(projectId), 'native');
    assert.equal(task.state, 'uncertain');
    assert.deepEqual(task.delivery.receipts.map(row => row.phase), ['intent', 'broker_accepted']);
    assert.equal(task.delivery.observation.report.kind, 'DONE');
    assert.throws(() => commit(recovered, review('native', 'command-native', 'verified', 'worker')),
      { code: 'INDEPENDENT_REVIEW_REQUIRED' });
    assert.throws(() => commit(recovered, { ...review('native', 'command-native'), evidenceRefs: [proof('terminal')] }),
      { code: 'REVIEW_EVIDENCE_REQUIRED' });
    await assert.rejects(recovery.dispatch(coreRequest), { code: 'TARGET_OCCUPIED' });
    commit(recovered, review('native', 'command-native'));
    assert.equal(taskById(recovered.load(projectId), 'native').state, 'closed');
    assert.deepEqual(sends, ['native']);
  } finally { recovered.close(); }
});

test('a mismatched receipt stays uncertain; proven rejection still requires independent resolution before a retry', async t => {
  const { writer } = setup(t);
  approveGate(writer);
  create(writer, 'attempt');
  const dispatch = request('attempt');
  approve(writer, dispatch);
  let recorded;
  const core = receiver(async wire => {
    recorded = receipt(wire, 'rejected_before_write');
    return { receipts: [{ ...recorded, payloadDigest: hash('wrong') }] };
  });
  core.lookup = async () => ({ receipts: [recorded] });
  const coreTarget = { ...expectedTarget, receiverAuthority: { transport: 'core', routeId: 'core', incarnation: 'core-instance' } };
  create(writer, 'core-attempt');
  const coreRequest = request('core-attempt', coreTarget);
  approve(writer, coreRequest);
  const runtime = createRuntime({ writer, projectId, clock: () => 100, intervalMs: 5, adapters: { core } });
  const initial = await runtime.dispatch(coreRequest);
  assert.equal(initial.state, 'uncertain');
  assert.equal(initial.delivery.observation.status, 'RECEIPT_MISMATCH');
  await runtime.tick(106);
  assert.equal(taskById(writer.load(projectId), 'core-attempt').state, 'blocked');
  assert.throws(() => create(writer, 'retry', { retryOf: 'core-attempt' }), { code: 'RECONCILE_REQUIRED' });
  commit(writer, review('core-attempt', 'command-core-attempt', 'not_delivered'));
  create(writer, 'retry', { retryOf: 'core-attempt' });
  assert.equal(taskById(writer.load(projectId), 'retry').retryOf, 'core-attempt');
  await assert.rejects(runtime.dispatch(coreRequest), { code: 'DELIVERY_EXISTS' });
});

test('the writer rejects a corrupted event or snapshot at startup', t => {
  const { writer, config } = setup(t);
  writer.close();
  const db = new DatabaseSync(join(config.directory, 'project.sqlite'));
  try { db.prepare('UPDATE events SET checksum = ? WHERE version = 1').run(hash('tampered')); } finally { db.close(); }
  assert.throws(() => openProjectWriter(config), { code: 'CORRUPT_JOURNAL' });
});

test('a matched PTY receipt confirms submission and only verified evidence closes the Project', async t => {
  const { writer } = setup(t);
  approveGate(writer);
  create(writer, 'work');
  const dispatch = request('work');
  approve(writer, dispatch);
  const native = receiver(async wire => ({ receipts: [
    receipt(wire, 'broker_accepted'),
    receipt(wire, 'pty_write_confirmed'),
    receipt(wire, 'turn_observed', { ...expectedTarget, stateVersion: 5 }),
  ] }));
  const runtime = createRuntime({ writer, projectId, adapters: { native } });
  const submitted = await runtime.dispatch(dispatch);
  assert.equal(submitted.state, 'submitted');
  assert.equal(submitted.delivery.receipts.at(-1).phase, 'turn_observed');
  const close = { type: 'set_gate', gateState: 'closed', goalVersion: 1, operator: 'operator', ref: 'fixture:close' };
  assert.throws(() => commit(writer, close), { code: 'RECONCILE_REQUIRED' });
  assert.throws(() => commit(writer, review('work', dispatch.commandId, 'not_delivered')), { code: 'RECEIPT_CONFLICT' });
  commit(writer, review('work', dispatch.commandId));
  assert.equal(commit(writer, close).gateState, 'closed');
});

test('an ambiguous receiver timeout keeps the intent and prevents a second submission', async t => {
  const { writer } = setup(t);
  approveGate(writer);
  create(writer, 'timeout');
  const dispatch = request('timeout');
  approve(writer, dispatch);
  let sends = 0;
  const native = receiver(async () => {
    sends++;
    return new Promise(() => {});
  });
  const runtime = createRuntime({ writer, projectId, adapters: { native }, timeoutMs: 50 });
  const uncertain = await runtime.dispatch(dispatch);
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(uncertain.delivery.observation.status, 'RECEIVER_TIMEOUT');
  await assert.rejects(runtime.dispatch(dispatch), { code: 'DELIVERY_EXISTS' });
  assert.equal(sends, 1);
});
