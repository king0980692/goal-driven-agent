import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, realpath, rmdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hash, identifier, requireThat, taskById } from './contract.mjs';
import { openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { startSupervisorSocket } from './supervisor-socket.mjs';
import { supervisorTools } from './supervisor-tools.mjs';
import { createWorkflowBroker } from './workflow-broker.mjs';

const modelId = 'codex/gpt-6.2-sol';
const upstream = 'http://127.0.0.1:3425/v1/responses';
function seed(writer, projectId, tasks) {
  for (const task of tasks) {
    const state = writer.load(projectId);
    if (taskById(state, task.id)) continue;
    writer.commit(state.version, {
      type: 'create_task', at: Date.now(), task: { ...task, goalVersion: state.goal.version, member: 'claude-primary' },
    });
  }
}

async function modelProxy(apiKey, clientKey) {
  const server = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/responses') return response.writeHead(404).end();
    if (request.headers.authorization !== 'Bearer ' + clientKey) return response.writeHead(401).end();
    try {
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        if (length > 2 * 1024 * 1024) return response.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks));
      const tools = body?.tools ?? [];
      if (body?.model !== modelId || !Array.isArray(tools) ||
          tools.some(tool => tool?.type !== 'function' || !Object.hasOwn(supervisorTools, tool.name)) ||
          body.background || body.previous_response_id || body.conversation) return response.writeHead(400).end();
      const abort = new AbortController();
      response.once('close', () => abort.abort());
      const result = await fetch(upstream, {
        method: 'POST', redirect: 'error', signal: abort.signal,
        headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ ...body, store: false }),
      });
      response.writeHead(result.status, { 'content-type': result.headers.get('content-type') ?? 'application/json' });
      if (result.body) await pipeline(Readable.fromWeb(result.body), response);
      else response.end();
    } catch {
      if (!response.headersSent) response.writeHead(502).end();
      else response.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server;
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
      const { providers } = JSON.parse(await readFile(join(homedir(), '.pi', 'agent', 'models.json'), 'utf8'));
      const { baseUrl, apiKey, models: configured } = providers.magpie;
      requireThat(baseUrl === 'http://127.0.0.1:3425/v1' && typeof apiKey === 'string' && !/^[!$]/u.test(apiKey),
        'PROVIDER_UNAVAILABLE', 'The fixed local Magpie Responses provider must already be configured');
      const model = configured.find(item => item.id === modelId && item.api === 'openai-responses');
      requireThat(model, 'PROVIDER_UNAVAILABLE', 'The fixed Pi workflow model was not found');
      const clientKey = randomUUID();
      models = await modelProxy(apiKey, clientKey);
      const port = String(models.address().port);
      const state = join(root, 'pi');
      await mkdir(state, { recursive: true, mode: 0o700 });
      await writeFile(join(state, 'models.json'), JSON.stringify({
        providers: { 'workflow-model': { baseUrl: 'http://127.0.0.1:' + port + '/v1', apiKey: clientKey,
          api: 'openai-responses', models: [{
            id: modelId, name: model.name, input: ['text'], reasoning: model.reasoning,
            contextWindow: model.contextWindow, maxTokens: model.maxTokens,
          }] } },
      }), { mode: 0o600 });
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
      models.closeAllConnections();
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
