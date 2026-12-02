import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hash, identifier, requireThat, taskById } from './contract.mjs';
import { openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { startSupervisorSocket } from './supervisor-socket.mjs';
import { createWorkflowBroker } from './workflow-broker.mjs';
import { startPiModelProxy } from './pi-model-proxy.mjs';

function seed(writer, projectId, tasks) {
  for (const task of tasks) {
    const state = writer.load(projectId);
    if (taskById(state, task.id)) continue;
    writer.commit(state.version, {
      type: 'create_task', at: Date.now(), task: { ...task, goalVersion: state.goal.version, member: 'claude-primary' },
    });
  }
}

export function parseProjectArgs() {
  return parseArgs({ options: {
    pi: { type: 'string' }, project: { type: 'string' }, directory: { type: 'string' },
    status: { type: 'boolean' }, rpc: { type: 'boolean' },
  } }).values;
}

export async function runPiProject({ projectId, values, tasks = [] }) {
  identifier(projectId, 'Project ID');
  const directory = values.directory ?? join(homedir(), '.local', 'state', 'goal-driven-agent', projectId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const root = await realpath(directory);
  const board = join(root, 'board');
  const database = join(board, 'project.sqlite');
  const initialized = await access(database, constants.F_OK).then(() => true, error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  });
  const writer = openProjectWriter({
    directory: board, projectId, ...(!initialized && { initialize: { at: Date.now(), goal: {
      version: 1, approvalRef: 'draft:operator-approval-pending', acceptanceRef: 'draft:resolve-per-task',
      evidenceRefs: [{ kind: 'draft', ref: 'project:' + projectId, sha256: hash(JSON.stringify({ projectId, tasks })) }],
      dispatchLimit: 0, scope: [],
    } } }),
  });
  let socket;
  let socketDirectory;
  let models;
  try {
    seed(writer, projectId, tasks);
    if (values.status) {
      console.log(JSON.stringify(writer.load(projectId), null, 2));
    } else {
      requireThat(values.pi, 'INVALID_ARGUMENT', 'Pass --pi with the absolute Pi executable path');
      const runtime = createRuntime({ writer, projectId });
      const broker = createWorkflowBroker({ writer, projectId, runtime, workers: {} });
      const state = join(root, 'pi');
      await mkdir(state, { recursive: true, mode: 0o700 });
      models = await startPiModelProxy(state);
      const port = String(models.port);
      socketDirectory = await mkdtemp('/tmp/pi-project-');
      const brokerPath = join(await realpath(socketDirectory), 'broker.sock');
      socket = await startSupervisorSocket(brokerPath, broker.supervisor);
      const launch = fileURLToPath(new URL('./pi-supervisor-launch.mjs', import.meta.url));
      const child = spawn(process.execPath, [launch, '--pi', values.pi, '--state', state, '--broker', brokerPath,
        '--model-port', port, ...(values.rpc ? ['--rpc'] : [])], { stdio: 'inherit' });
      const stop = () => child.kill('SIGTERM');
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        process.exitCode = await new Promise((resolve, reject) => {
          child.once('exit', code => resolve(code ?? 1));
          child.once('error', reject);
        });
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    }
  } finally {
    if (models) {
      models.close();
    }
    try {
      await socket?.close();
      if (socketDirectory) await rmdir(socketDirectory);
    } finally {
      writer.close();
    }
  }
}

if (pathToFileURL(process.argv[1] ?? '').href === import.meta.url) {
  const values = parseProjectArgs();
  await runPiProject({ projectId: values.project, values });
}
