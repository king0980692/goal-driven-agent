import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { identifier, localPath, object } from './contract.mjs';
import { openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { startSupervisorSocket } from './supervisor-socket.mjs';
import { createWorkflowBroker } from './workflow-broker.mjs';

const { values } = parseArgs({ options: { config: { type: 'string' } } });
const config = object(JSON.parse(await readFile(localPath(values.config, 'Project Service config'), 'utf8')), 'Project Service config');
const projectId = identifier(config.projectId, 'Project ID');
const writer = openProjectWriter({ directory: config.directory, projectId });
let server;
try {
  const runtime = createRuntime({ writer, projectId });
  await runtime.tick();
  const broker = createWorkflowBroker({ writer, projectId, runtime, workers: {} });
  server = await startSupervisorSocket(localPath(config.socket, 'Project Service socket'), broker.supervisor);
  process.stdout.write(JSON.stringify({ projectId, version: writer.load(projectId).version, status: 'ready' }) + '\n');
  await new Promise(resolve => {
    process.once('SIGTERM', resolve);
    process.once('SIGINT', resolve);
  });
} finally {
  try { await server?.close(); } finally { writer.close(); }
}
