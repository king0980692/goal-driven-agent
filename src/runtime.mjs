import { canonical, integer, matchingObservation, object, pendingDelivery, requireThat, same, target, taskById } from './contract.mjs';
import { authorize, bindPayload } from './policy.mjs';

// The Pi watch protocol is retained alongside the project marker. Terminal reports are observations.
function watchInstruction(commandId) {
  return `Check-in protocol: print a single line starting with PI_SUPERVISOR_STATUS and then the ID ${commandId}, a status (PROGRESS, DECISION or DONE), and a concise summary, separated by spaces. Use DECISION and pause if blocked or if you need new scope, permissions or a consequential decision. Use DONE with the result or evidence location.`;
}

function deliveryReport(commandId, text) {
  const prefix = `PI_SUPERVISOR_STATUS ${commandId} `;
  for (const line of text.split(/\r?\n/).reverse()) {
    if (!line.trim().startsWith(prefix)) continue;
    const match = /^(PROGRESS|DECISION|DONE) (.+)$/u.exec(line.trim().slice(prefix.length));
    if (!match) continue;
    const summary = match[2].replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 260).trim();
    if (summary) return { kind: match[1], summary };
  }
}

const statusCode = error => typeof error?.code === 'string' && /^[A-Z0-9_]{1,128}$/u.test(error.code)
  ? error.code : 'RECEIVER_UNAVAILABLE';

export function prepareDispatch(state, request) {
  const { taskId, commandId, expectedTarget } = request;
  const task = taskById(state, taskId);
  requireThat(task?.mandate, 'TASK_INELIGIBLE', 'Dispatch requires an existing Project task mandate');
  const wirePayload = {
    ...object(request.payload, 'dispatch payload'),
    mandate: task.mandate,
    marker: `[project:${state.projectId}/${taskId}/${commandId}]`,
    watchInstruction: watchInstruction(commandId),
  };
  return {
    ...bindPayload({ taskId, commandId, expectedTarget, payload: wirePayload }),
    goalVersion: state.goal.version, allowTerminalBinding: request.allowTerminalBinding ?? false, wirePayload,
  };
}

export function createRuntime({ writer, projectId, adapters = {}, clock = Date.now, intervalMs = 300_000,
  timeoutMs = 15_000 }) {
  integer(intervalMs, 'observation interval', 1);
  integer(timeoutMs, 'receiver timeout', 1);
  const active = new Set();
  let running;
  let recovered = false;
  const load = () => writer.load(projectId);
  const getAdapter = expected => adapters[expected.receiverAuthority.transport];

  async function call(action) {
    const controller = new AbortController();
    let timer;
    try {
      return await Promise.race([new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = Object.assign(new Error('Receiver request timed out'), { code: 'RECEIVER_TIMEOUT' });
          reject(error);
          controller.abort(error);
        }, timeoutMs);
      }), Promise.resolve().then(() => action(controller.signal))]);
    } finally {
      clearTimeout(timer);
    }
  }

  function observeDelivery(taskId, commandId, result, now) {
    const current = load();
    if (!pendingDelivery(taskById(current, taskId) ?? {})) return current;
    const event = { type: 'observe_delivery', taskId, commandId, at: now, nextCheckAt: now + intervalMs, ...result };
    try {
      return writer.commit(current.version, event);
    } catch (error) {
      if (!['INVALID_INPUT', 'INVALID_RECEIPT', 'RECEIPT_MISMATCH', 'RECEIPT_CONFLICT'].includes(error.code)) throw error;
      return writer.commit(current.version, {
        ...event, receipts: [], observation: { status: error.code },
      });
    }
  }

  async function checkDue(now, force) {
    for (const task of load().tasks) {
      const { delivery } = task;
      if (!pendingDelivery(task) || delivery.legacy || active.has(delivery.commandId) ||
          (!force && task.state !== 'dispatching' && delivery.nextCheckAt > now)) continue;
      const original = delivery.expectedTarget;
      const adapter = getAdapter(original);
      let receipts = [];
      let observation = { status: 'RECEIVER_UNAVAILABLE' };
      try {
        requireThat(typeof adapter?.lookup === 'function', 'RECEIVER_UNAVAILABLE', 'Receiver lookup is unavailable');
        const result = await call(signal => adapter.lookup({
          commandId: delivery.commandId, payloadDigest: delivery.payloadDigest, expectedTarget: structuredClone(original), signal,
        }));
        receipts = result?.receipts ?? [];
        observation = { status: receipts.length ? 'receipt_found' : 'receipt_missing' };
        if (typeof adapter.observe === 'function') {
          const terminal = await call(signal => adapter.observe({
            commandId: delivery.commandId, marker: delivery.marker, expectedTarget: structuredClone(original), signal,
          }));
          requireThat(matchingObservation(terminal?.target, original), 'TARGET_CHANGED', 'Observed target changed');
          const report = deliveryReport(delivery.commandId, terminal.text);
          if (report) observation.report = report;
        }
      } catch (error) {
        observation = { status: statusCode(error) };
      }
      observeDelivery(task.id, delivery.commandId, { receipts, observation }, now);
    }
    const state = load();
    return {
      projectId, version: state.version,
      unresolved: state.tasks.filter(pendingDelivery).map(task => ({
        taskId: task.id, commandId: task.delivery.commandId ?? null, state: task.state,
        status: task.delivery.observation?.status ?? 'pending_review',
      })),
    };
  }

  function tick(now = clock()) {
    running ??= checkDue(now, !recovered).then(result => {
      recovered = true;
      return result;
    }).finally(() => { running = undefined; });
    return running;
  }

  async function dispatch(input) {
    // Copy the caller's exact request before any await so the approved bytes cannot change mid-flight.
    const request = JSON.parse(canonical(input));
    if (!recovered) await tick();
    const initial = load();
    const prepared = prepareDispatch(initial, request);
    const binding = {
      taskId: prepared.taskId, commandId: prepared.commandId, expectedTarget: prepared.expectedTarget,
      payloadDigest: prepared.payloadDigest, approvalId: request.approvalId, goalVersion: request.goalVersion,
      allowTerminalBinding: prepared.allowTerminalBinding,
    };
    const { commandId, taskId, expectedTarget } = binding;
    const now = clock();
    let adapter;
    try {
      authorize(initial, { ...binding, at: now });
      adapter = getAdapter(expectedTarget);
      requireThat(typeof adapter?.inspect === 'function' && typeof adapter.submit === 'function' &&
        typeof adapter.lookup === 'function', 'RECEIVER_UNAVAILABLE', 'Versioned receiver is unavailable');
      const inspected = await call(signal => adapter.inspect({ expectedTarget: structuredClone(expectedTarget), signal }));
      requireThat(inspected?.protocolVersion === 1 && inspected.durableCommandLookup === true &&
        inspected.atomicTargetAdmission === true, 'RECEIVER_UNSUPPORTED', 'Receiver lacks required dispatch capabilities');
      requireThat(same(target(inspected.target), expectedTarget), 'TARGET_CHANGED', 'Approved target identity or version changed');
      const at = clock();
      writer.commit(load().version, { ...binding, type: 'claim_dispatch', at, nextCheckAt: at + intervalMs });
    } catch (error) {
      if (error.code === 'ERR_SQLITE_ERROR' || error.code === 'WRITER_CLOSED') throw error;
      const reason = statusCode(error);
      writer.commit(load().version, { type: 'deny_dispatch', taskId, commandId, reason, at: now });
      throw error;
    }
    active.add(commandId);
    try {
      let receipts = [];
      let observation = { status: 'receipt_missing' };
      try {
        const result = await call(signal => adapter.submit({
          commandId, payloadDigest: prepared.payloadDigest, expectedTarget: structuredClone(expectedTarget),
          payload: structuredClone(prepared.wirePayload), signal,
        }));
        receipts = result?.receipts ?? [];
        if (receipts.length) observation = { status: 'receipt_found' };
      } catch (error) {
        observation = { status: statusCode(error) };
      }
      const state = observeDelivery(taskId, commandId, { receipts, observation }, clock());
      return taskById(state, taskId);
    } finally {
      active.delete(commandId);
    }
  }

  return { dispatch, tick };
}
