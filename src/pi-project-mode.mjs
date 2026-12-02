import { identifier, localPath, requireThat } from './contract.mjs';
import { supervisorSocketClient } from './supervisor-socket.mjs';
import { supervisorTools } from './supervisor-tools.mjs';

const bindingEntry = 'pi-supervisor-project';

export function projectSessionBinding(ctx) {
  return ctx.sessionManager.getEntries().find(entry => entry.type === 'custom' && entry.customType === bindingEntry)?.data;
}

export function registerProjectMode(pi, config) {
  const projectId = identifier(config.projectId, 'Project ID');
  const client = supervisorSocketClient(localPath(config.socket, 'Project Service socket'));

  async function invoke(ctx, method, params = {}) {
    requireThat(ctx.sessionManager.getSessionFile(), 'SESSION_REQUIRED', 'Project mode requires a persistent Pi session');
    const previous = projectSessionBinding(ctx);
    requireThat(!previous || previous.projectId === projectId, 'PROJECT_MISMATCH',
      'This Pi session is already bound to a different Project');
    const state = await client.invoke('project_status', {});
    requireThat(state.projectId === projectId, 'PROJECT_MISMATCH', 'Project Service is serving a different Project');
    if (!previous) pi.appendEntry(bindingEntry, { projectId });
    if (method === 'project_status') return state;
    return await client.invoke(method, params);
  }

  for (const [name, definition] of Object.entries(supervisorTools)) {
    pi.registerTool({
      name, label: name, ...definition,
      async execute(_callId, parameters, _signal, _update, ctx) {
        const details = await invoke(ctx, name, parameters);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      },
    });
  }

  for (const command of ['supervisor', 'project-status']) {
    pi.registerCommand(command, {
      description: 'Read the bound Project Task Board',
      async handler(_args, ctx) {
        const state = await invoke(ctx, 'project_status');
        ctx.ui.notify(JSON.stringify(state, null, 2), 'info');
      },
    });
  }
  pi.registerCommand('supervisor-check', {
    description: 'Reconcile recorded Project deliveries',
    async handler(_args, ctx) {
      const result = await invoke(ctx, 'dispatch_reconcile');
      ctx.ui.notify(JSON.stringify(result, null, 2), 'info');
    },
  });
}
