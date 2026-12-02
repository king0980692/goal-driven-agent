import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hash } from '../src/contract.mjs';
import { attachPi, attachDsh } from '../src/harness-adapter.mjs';
import { openProjectWriter } from '../src/project-store.mjs';
import { createRuntime, prepareDispatch } from '../src/runtime.mjs';

const projectId = 'workflow';
const artifactText = 'worktree-smoke: PASS\n';
const evidence = (kind, ref = 'fixture:scope') => ({ kind, ref, sha256: hash(artifactText) });

function setup(t) {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'wf-'));
  const worktree = join(directory, 'worktree');
  mkdirSync(worktree);
  const target = {
    machineId: 'fixture-machine', terminalId: 'term', terminalGeneration: 'gen', processIdentity: 'proc',
    cwd: worktree, paneId: 'pane', agentKind: 'claude', agentSessionId: 'agent', stateVersion: 1,
    receiverAuthority: { transport: 'native', routeId: 'route', incarnation: 'boot' },
  };
  const config = { directory, projectId };
  const writer = openProjectWriter({ ...config, initialize: {
    at: 1, goal: {
      version: 1, approvalRef: 'fixture:goal', acceptanceRef: 'fixture:acceptance', evidenceRefs: [evidence('plan')],
      scope: [{ action: 'dispatch', member: 'claude-primary', kind: 'implement', cwd: worktree, access: 'write', risk: 'low' }],
      dispatchLimit: 3,
    },
  } });
  t.after(() => { writer.close(); rmSync(directory, { recursive: true, force: true }); });
  const status = () => writer.load(projectId);
  const commit = event => writer.commit(status().version, { ...event, at: 2 });
  commit({ type: 'set_gate', gateState: 'approved', goalVersion: 1, operator: 'operator', ref: 'fixture:gate' });
  const task = {
    id: 'worktree-smoke', title: 'Verify approved worktree', kind: 'implement', member: 'claude-primary',
    executor: 'worker', goalVersion: 1, dependencies: [],
    mandate: { request: 'Write a one-line result', scope: 'Only write result.txt in the worktree', risk: 'low', access: 'write' },
    acceptance: { artifact: 'result.txt', sha256: hash(artifactText) },
  };
  const dispatch = { taskId: task.id, commandId: 'one-delivery', approvalId: 'approval', goalVersion: 1, expectedTarget: target, payload: {} };
  let sends = 0;
  let receipt;
  let now = 10;
  const receiver = {
    async inspect() { return { target, protocolVersion: 1, durableCommandLookup: true, atomicTargetAdmission: true }; },
    async submit(input) {
      sends++;
      receipt = {
        commandId: input.commandId, payloadDigest: input.payloadDigest, observedTarget: target,
        phase: 'pty_write_confirmed', at: now, evidence: evidence('receiver_record'),
      };
      return { receipts: [receipt] };
    },
    async lookup() { return { receipts: receipt ? [receipt] : [] }; },
    async observe() { return { target, text: 'PI_SUPERVISOR_STATUS one-delivery DONE result.txt' }; },
  };
  const runtime = createRuntime({ writer, projectId, adapters: { native: receiver }, intervalMs: 1, clock: () => ++now });
  return { config, worktree, writer, task, dispatch, receiver, runtime, status, commit, sends: () => sends };
}

const piSession = id => ({ sessionManager: { getSessionId: () => id } });
const dshSession = id => ({ subagents: { rootOf: () => ({ id }) } });

test('A-01/C-08: a DONE echo plus a reviewer-supplied digest cannot accept a missing artifact', async t => {
  const f = setup(t);
  const pi = attachPi(piSession('first'), f.config);
  f.writer.commit(pi.status().version, { ...pi.requestTask(f.task, pi.status().version).event, at: 3 });
  const { wirePayload, ...binding } = prepareDispatch(pi.status(), f.dispatch);
  f.commit({ type: 'approve_dispatch', ...binding, approvalId: f.dispatch.approvalId, operator: 'operator', ref: 'fixture:human' });
  await f.runtime.dispatch(f.dispatch);
  await f.runtime.tick(100);
  assert.equal(pi.status().tasks[0].delivery.observation.report.kind, 'DONE');
  assert.throws(() => f.commit({
    type: 'review_delivery', taskId: f.task.id, commandId: f.dispatch.commandId, outcome: 'verified',
    reviewer: 'independent', evidenceRefs: [evidence('artifact', join(f.worktree, 'result.txt'))],
  }), { code: 'OBJECTIVE_REVIEW_REQUIRED' });
  assert.equal(pi.status().tasks[0].state, 'submitted');
});

const workflowModule = () => import('../src/workflow-broker.mjs');

for (const [name, attach] of [
  ['pi', (session, client) => attachPi(piSession(session), { client })],
  ['dsh', (session, client) => attachDsh(dshSession(session), {}, { client })],
]) {
  test(`A-02 ${name}: shared proposal, human gate, receipt, DONE, and independent acceptance`, async t => {
    const f = setup(t);
    const { createWorkflowBroker } = await workflowModule();
    const broker = createWorkflowBroker({ writer: f.writer, projectId, runtime: f.runtime, workers: { fixture: {
      target: f.dispatch.expectedTarget, executor: 'worker',
    } } });
    const { supervisor, operator, reviewer } = broker;
    const harness = attach('first', supervisor);
    await harness.invoke('project_propose', { task: f.task, expectedVersion: f.status().version });
    const plan = await harness.invoke('dispatch_prepare', { taskId: f.task.id, workerId: 'fixture' });
    await assert.rejects(harness.invoke('dispatch_submit', { commandId: plan.commandId }), { code: 'APPROVAL_MISMATCH' });
    assert.equal(f.sends(), 0);
    await operator.approve({ commandId: plan.commandId, operator: 'operator', ref: 'fixture:human-confirmation' });
    const delivery = await harness.invoke('dispatch_submit', { commandId: plan.commandId });
    assert.equal(delivery.id, f.task.id);
    assert.equal(delivery.delivery.id, plan.commandId);
    assert.deepEqual(delivery.delivery.receipts.map(x => x.phase), ['intent', 'pty_write_confirmed']);
    f.receiver.observe = async () => ({
      target: f.dispatch.expectedTarget, text: `PI_SUPERVISOR_STATUS ${plan.commandId} DONE result.txt`,
    });
    await f.runtime.tick(100);
    assert.equal(f.status().tasks[0].delivery.observation.report.kind, 'DONE');
    const review = { taskId: f.task.id, commandId: plan.commandId, reviewer: 'independent' };
    await assert.rejects(reviewer.accept(review), { code: 'ARTIFACT_MISSING' });
    writeFileSync(join(f.worktree, 'result.txt'), 'wrong\n');
    await assert.rejects(reviewer.accept(review), { code: 'ARTIFACT_MISMATCH' });
    writeFileSync(join(f.worktree, 'result.txt'), artifactText);
    await assert.rejects(reviewer.accept({ ...review, reviewer: 'worker' }), { code: 'INDEPENDENT_REVIEW_REQUIRED' });
    const accepted = await reviewer.accept(review);
    assert.equal(accepted.state, 'accepted');
    assert.equal(accepted.resolution.evidenceRefs[0].sha256, hash(artifactText));
    f.writer.close();
    const recovered = openProjectWriter(f.config);
    t.after(() => recovered.close());
    const recoveredRuntime = createRuntime({ writer: recovered, projectId, adapters: { native: f.receiver } });
    const restarted = createWorkflowBroker({ writer: recovered, projectId, runtime: recoveredRuntime, workers: { fixture: {
      target: f.dispatch.expectedTarget, executor: 'worker',
    } } });
    const resumed = attach('resumed', restarted.supervisor);
    assert.equal((await resumed.invoke('project_status', {})).tasks[0].state, 'accepted');
    await assert.rejects(resumed.invoke('dispatch_submit', { commandId: plan.commandId }), { code: 'DELIVERY_EXISTS' });
    assert.equal(f.sends(), 1);
  });
}

test('B-02: only registered supervisor methods are callable, including after attaching a new session', async t => {
  const f = setup(t);
  const { createWorkflowBroker } = await workflowModule();
  const { supervisor } = createWorkflowBroker({ writer: f.writer, projectId, runtime: f.runtime, workers: {} });
  for (const id of ['before-compact', 'after-resume']) {
    const pi = attachPi(piSession(id), { client: supervisor });
    for (const method of ['bash', 'ssh', 'subagent', 'subagent_fork', 'subprocess', 'terminal_send', 'agent.prompt',
      'dispatch_approve', 'review_accept', 'claim_dispatch', 'constructor']) {
      await assert.rejects(pi.invoke(method, {}), { code: 'TOOL_DENIED' });
    }
    await assert.rejects(pi.invoke('dispatch_submit', { commandId: 'none', receiver: 'alternate' }), { code: 'INVALID_INPUT' });
  }
  assert.equal(f.sends(), 0);
});

test('D-01: prepared approval survives writer restart and expires while waiting for the same receiver', async t => {
  const f = setup(t);
  const { createWorkflowBroker } = await workflowModule();
  const workers = { fixture: { target: f.dispatch.expectedTarget, executor: 'worker' } };
  let time = 100;
  const clock = () => time;
  let writer = f.writer;
  const makeBroker = () => createWorkflowBroker({ writer, projectId, workers, clock,
    runtime: createRuntime({ writer, projectId, adapters: { native: f.receiver }, clock }),
  });
  const first = makeBroker();
  const pi = attachPi(piSession('original'), { client: first.supervisor });
  await pi.invoke('project_propose', { task: f.task, expectedVersion: f.status().version });
  const plan = await pi.invoke('dispatch_prepare', { taskId: f.task.id, workerId: 'fixture' });
  await first.operator.approve({ commandId: plan.commandId, operator: 'operator', ref: 'fixture:human', expiresAt: 200 });
  writer.close();
  writer = openProjectWriter(f.config);
  t.after(() => writer.close());
  const resumed = attachPi(piSession('resumed'), { client: makeBroker().supervisor });
  f.receiver.inspect = async () => {
    const error = new Error('Core lost');
    error.code = 'CORE_DISCONNECTED';
    throw error;
  };
  await assert.rejects(resumed.invoke('dispatch_submit', { commandId: plan.commandId }), { code: 'CORE_DISCONNECTED' });
  assert.equal(f.sends(), 0);
  assert.equal((await resumed.invoke('project_status', {})).approvals[0].expiresAt, 200);
  time = 200;
  await assert.rejects(resumed.invoke('dispatch_submit', { commandId: plan.commandId }), { code: 'APPROVAL_EXPIRED' });
  const status = await resumed.invoke('project_status', {});
  assert.equal(status.tasks[0].state, 'pending');
  assert.equal(status.tasks[0].delivery, undefined);
  assert.equal(f.sends(), 0);
});
