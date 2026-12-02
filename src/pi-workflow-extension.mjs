import { supervisorSocketClient } from './supervisor-socket.mjs';
import { supervisorTools } from './supervisor-tools.mjs';

export default function (pi) {
  const path = process.env.PROJECT_BROKER_SOCKET;
  if (!path) throw new Error('Project Broker socket is required');
  const client = supervisorSocketClient(path);
  for (const [name, definition] of Object.entries(supervisorTools)) {
    pi.registerTool({
      name, label: name, ...definition,
      async execute(_callId, params) {
        const details = await client.invoke(name, params);
        return { content: [{ type: 'text', text: JSON.stringify(details) }], details };
      },
    });
  }
  pi.registerCommand('project-status', {
    description: 'Read the Project Task Board.',
    async handler(_args, ctx) {
      const state = await client.invoke('project_status', {});
      ctx.ui.notify(JSON.stringify(state, null, 2), 'info');
    },
  });
  pi.on('tool_call', event => {
    if (!Object.hasOwn(supervisorTools, event.toolName)) {
      return { block: true, reason: 'Tool is outside the Project Supervisor registry' };
    }
  });
}
