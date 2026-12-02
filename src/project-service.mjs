import { readFile, rename, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { identifier, localPath, object, requireThat } from './contract.mjs';
import { openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { startSupervisorSocket } from './supervisor-socket.mjs';
import { createWorkflowBroker } from './workflow-broker.mjs';

const { values } = parseArgs({ options: { config: { type: 'string' } } });
const config = object(JSON.parse(await readFile(localPath(values.config, 'Project Service config'), 'utf8')), 'Project Service config');
const projectId = identifier(config.projectId, 'Project ID');
const writer = openProjectWriter({ directory: config.directory, projectId });
let server;
let operatorServer;
try {
  const runtime = createRuntime({ writer, projectId });
  await runtime.tick();
  const broker = createWorkflowBroker({ writer, projectId, runtime, workers: {} });
  server = await startSupervisorSocket(localPath(config.socket, 'Project Service socket'), broker.supervisor);
  if (config.operatorSocket) {
    operatorServer = await startSupervisorSocket(localPath(config.operatorSocket, 'Operator socket'), {
      async invoke(method, params) {
        requireThat(method === 'approval_preview' || method === 'approval_confirm',
          'TOOL_DENIED', 'Operator socket accepts approval operations only');
        const commandId = identifier(params?.commandId, 'Delivery command ID');
        const state = writer.load(projectId);
        const plan = state.dispatchPlans?.find(row => row.commandId === commandId);
        requireThat(plan, 'DISPATCH_UNPREPARED', 'No prepared Delivery command. Drafts do not have a dispatch approval yet.');
        if (method === 'approval_preview') {
          return { projectId, plan, task: state.tasks.find(row => row.id === plan.taskId) };
        }
        return broker.operator.approve({
          commandId, operator: config.operator, ref: 'terminal-confirmation:' + commandId,
        });
      },
    });
  }
  if (config.connectionFile) {
    const path = localPath(config.connectionFile, 'Project connection file');
    const temporary = path + '.' + process.pid;
    await writeFile(temporary, JSON.stringify(config), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  }
  process.stdout.write(JSON.stringify({ projectId, version: writer.load(projectId).version, status: 'ready' }) + '\n');
  await new Promise(resolve => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
} finally {
  try { await Promise.all([server?.close(), operatorServer?.close()]); } finally { writer.close(); }
}
