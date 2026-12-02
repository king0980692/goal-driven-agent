import { localPath, requireThat, string } from './contract.mjs';
import { loadProject } from './project-store.mjs';

function attach(harness, sessionId, config) {
  string(sessionId, 'session ID', 256);
  const sessionRef = Object.freeze({ harness, sessionId });
  if (config.client) {
    return Object.freeze({
      sessionRef,
      async invoke(method, params) { return config.client.invoke(method, params); },
    });
  }
  const directory = localPath(config.directory, 'Project directory');
  const projectId = string(config.projectId, 'Project ID', 128);
  const status = () => loadProject({ directory, projectId });
  return Object.freeze({
    sessionRef,
    status,
    requestTask(task, expectedVersion) {
      const current = status();
      requireThat(expectedVersion === current.version, 'STALE_VERSION', 'Project version has changed');
      return { projectId, expectedVersion, sessionRef, event: { type: 'create_task', task: structuredClone(task) } };
    },
  });
}

export function attachPi(ctx, config) {
  return attach('pi', ctx.sessionManager.getSessionId(), config);
}

export function attachDsh(ctx, caller, config) {
  return attach('dsh', ctx.subagents.rootOf(caller).id, config);
}
