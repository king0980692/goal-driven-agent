import { identifier, localPath, requireThat } from './contract.mjs';
import { supervisorSocketClient } from './supervisor-socket.mjs';
import { supervisorTools } from './supervisor-tools.mjs';

// The installed DSH defineTool authoring DSL expresses required on each property.
function properties(schema) {
  return Object.fromEntries(Object.entries(schema.properties).map(([name, definition]) => {
    const { required, properties: nested, ...value } = definition;
    return [name, {
      ...value,
      ...(nested && { properties: properties(definition) }),
      ...(schema.required.includes(name) && { required: true }),
    }];
  }));
}

export function registerDshProjectMode(ctx, config, defineTool) {
  const projectId = identifier(config.projectId, 'Project ID');
  const client = supervisorSocketClient(localPath(config.socket, 'Project Service socket'));
  const legacyBoardTools = ['team_task_create', 'team_task_update'];
  const legacyToolsAbsent = () => legacyBoardTools.every(name => !ctx.tools.get(name));
  requireThat(legacyToolsAbsent(), 'PARALLEL_BOARD', 'DSH Project mode requires the legacy Team board tools to be disabled');
  const isProjectOwner = agent => agent && ctx.subagents.rootOf(agent) === agent &&
    !ctx.agentTeams.isEnabled(agent) && legacyToolsAbsent();

  for (const [name, definition] of Object.entries(supervisorTools)) {
    ctx.tools.register(defineTool({
      name,
      description: definition.description,
      parameters: properties(definition.parameters),
      output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute(args, exec) {
        requireThat(isProjectOwner(exec.agent), 'TOOL_DENIED', 'Project tools require the root Agent with the Team board disabled');
        const state = await client.invoke('project_status', {});
        requireThat(state.projectId === projectId, 'PROJECT_MISMATCH', 'Project Service is serving a different Project');
        return name === 'project_status' ? state : await client.invoke(name, args);
      },
    }), { when: ({ agent }) => Boolean(isProjectOwner(agent)) });
  }
}
