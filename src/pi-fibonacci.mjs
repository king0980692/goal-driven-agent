import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { hash, requireThat, taskById } from './contract.mjs';
import { openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { startSupervisorSocket } from './supervisor-socket.mjs';
import { supervisorTools } from './supervisor-tools.mjs';
import { createWorkflowBroker } from './workflow-broker.mjs';

const projectId = 'fibonacci-test';
const modelId = 'codex/gpt-6.2-sol';
const upstream = 'http://127.0.0.1:3425/v1/responses';
const artifacts = {
  implement: { artifact: 'fibonacci-worker-result.txt', sha256: hash('fibonacci-worker: PASS\n') },
  review: { artifact: 'fibonacci-independent-review.txt', sha256: hash('fibonacci-independent-review: PASS\n') },
};
const tasks = [
  {
    id: 'implement-fibonacci', title: 'Implement and test Fibonacci on leon', executor: 'leon-worker',
    kind: 'implement', dependencies: [], acceptance: artifacts.implement,
    mandate: {
      request: 'Implement fibonacci(n: int) -> int with F(0)=0, F(1)=1, and ValueError for negative integers. Add unittest coverage for 0, 1, 2, 10 and negative input. Run python3 -m unittest -v. Hand in the source revision and test output, and write fibonacci-worker-result.txt containing fibonacci-worker: PASS followed by one newline only after the tests pass.',
      scope: 'Use the dedicated Fibonacci worktree on leon only. Local Python, Git and tests are allowed. Keep the source and test output available for the independent Reviewer.',
      risk: 'low', access: 'write',
    },
  },
  {
    id: 'review-fibonacci', title: 'Independently verify Fibonacci on gx10', executor: 'gx10-reviewer',
    kind: 'review', dependencies: ['implement-fibonacci'], acceptance: artifacts.review,
    mandate: {
      request: 'Review the verified leon Worker source revision and test output. Verify the same source in the dedicated gx10 review worktree, rerun python3 -m unittest -v, and independently test fibonacci(20)==6765. Return the exact revision and evidence. Write fibonacci-independent-review.txt containing fibonacci-independent-review: PASS followed by one newline only if the review passes.',
      scope: 'Source and tests remain read-only. Use only the dedicated review worktree on gx10 and write only the review artifact.',
      risk: 'low', access: 'write',
    },
  },
];

function seed(writer) {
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

const { values } = parseArgs({ options: {
  pi: { type: 'string' }, directory: { type: 'string' }, status: { type: 'boolean' }, rpc: { type: 'boolean' },
} });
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
    version: 1, approvalRef: 'operator:fibonacci-test-proposal', acceptanceRef: 'fixture:fibonacci-acceptance',
    evidenceRefs: [{ kind: 'plan', ref: 'fixture:fibonacci-tasks', sha256: hash(JSON.stringify(tasks)) }],
    dispatchLimit: 0, scope: [],
  } } }),
});
let socket;
let models;
try {
  seed(writer);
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
    const brokerPath = join(root, 'broker.sock');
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
  try { await socket?.close(); } finally { writer.close(); }
}
