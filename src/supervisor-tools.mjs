const text = { type: 'string' };
const tool = (description, properties) => ({
  description, parameters: { type: 'object', properties, required: Object.keys(properties), additionalProperties: false },
});

export const supervisorTools = Object.freeze({
  project_status: tool('Read the durable Project Task Board.', {}),
  project_draft_task: tool('Save a task proposal with plain-language acceptance criteria for operator review. A draft cannot be dispatched.', {
    expectedVersion: { type: 'integer' },
    id: text, title: text, kind: text, executor: text,
    dependencies: { type: 'array', items: text },
    request: text, scope: text, acceptanceCriteria: text,
    access: { type: 'string', enum: ['read-only', 'write'] },
    risk: { type: 'string', enum: ['low', 'medium', 'high'] },
  }),
  project_propose: tool('Propose a worktree task with measurable artifact criteria. This does not approve or dispatch.', {
    expectedVersion: { type: 'integer' },
    task: {
      type: 'object', properties: {
        id: text, title: text, kind: text, member: text, executor: text,
        goalVersion: { type: 'integer' }, dependencies: { type: 'array', items: text },
        mandate: {
          type: 'object', properties: { request: text, scope: text, risk: text, access: text },
          required: ['request', 'scope', 'risk', 'access'], additionalProperties: false,
        },
        acceptance: {
          type: 'object', properties: { artifact: text, sha256: text },
          required: ['artifact', 'sha256'], additionalProperties: false,
        },
      },
      required: ['id', 'title', 'kind', 'member', 'executor', 'goalVersion', 'dependencies', 'mandate', 'acceptance'],
      additionalProperties: false,
    },
  }),
  dispatch_prepare: tool('Prepare the exact command and worker binding for an operator to review.', { taskId: text, workerId: text }),
  dispatch_submit: tool('Submit one prepared command after approval from the separate operator channel.', { commandId: text }),
  dispatch_reconcile: tool('Perform read-only reconciliation of recorded deliveries.', {}),
});
