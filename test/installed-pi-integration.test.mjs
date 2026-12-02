import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { hash } from '../src/contract.mjs';
import { openProjectWriter } from '../src/project-store.mjs';
import { supervisorSocketClient } from '../src/supervisor-socket.mjs';

const pi = process.env.PI_TEST_BINARY;
const installation = process.env.PI_SUPERVISOR_TEST_INSTALLATION ?? join(homedir(), '.pi/pi-supervisor');
const script = relative => fileURLToPath(new URL(relative, import.meta.url));
const available = path => access(path).then(() => true, () => false);

function start(program, args, options) {
  const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], ...options });
  const exited = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const messages = [];
  const requests = new Map();
  const error = [];
  child.stderr.on('data', chunk => error.push(chunk));
  let index = 0;
  lines.on('line', line => {
    try {
      const data = JSON.parse(line);
      messages.push(data);
      if (data.type === 'response') requests.get(data.id)?.(data);
    } catch {
      // Pi may write a plain-text startup diagnostic before its RPC stream.
    }
  });
  async function rpc(input) {
    const id = 'integration-' + ++index;
    return await new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(reject, new Error('RPC timed out: ' + input.type)), 7000);
      function finish(callback, value) {
        clearTimeout(timer);
        requests.delete(id);
        child.removeListener('exit', onExit);
        callback(value);
      }
      const onExit = () => finish(reject, new Error('Child exited: ' + Buffer.concat(error).toString()));
      requests.set(id, data => finish(resolve, data));
      child.once('exit', onExit);
      child.stdin.write(JSON.stringify({ ...input, id }) + '\n');
    });
  }
  return {
    child, messages, rpc,
    async close(signal) {
      if (signal) child.kill(signal);
      child.stdin.end();
      await exited;
      lines.close();
    },
  };
}

async function waitForBroker(socket, child) {
  const deadline = Date.now() + 5000;
  do {
    try { return await supervisorSocketClient(socket).invoke('project_status', {}); }
    catch (error) {
      if (child.exitCode !== null || Date.now() >= deadline) throw error;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  } while (true);
}

async function fixture(t, projectId) {
  const root = await realpath(await mkdtemp('/tmp/pi-int-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'board');
  const home = join(root, 'pi-home');
  const socket = join(root, 'project.sock');
  await mkdir(home, { mode: 0o700 });
  const config = { directory, socket, projectId };
  const configPath = join(root, 'service.json');
  await writeFile(configPath, JSON.stringify(config), { mode: 0o600 });
  const writer = openProjectWriter({ ...config, initialize: {
    at: 1, goal: { version: 1, approvalRef: 'fixture:approval', acceptanceRef: 'fixture:criteria',
      evidenceRefs: [{ kind: 'plan', ref: 'fixture:plan', sha256: hash('integration') }], scope: [], dispatchLimit: 0 },
  } });
  writer.close();
  const service = start(process.execPath, [script('../src/project-service.mjs'), '--config', configPath]);
  await waitForBroker(socket, service.child);
  return { root, home, socket, projectId, service };
}

test('T1: installed Pi Supervisor uses one independently running Project Writer', { skip: !pi }, async t => {
  const { root, home, socket, projectId, service } = await fixture(t, 'integration-board');
  try {
    const client = supervisorSocketClient(socket);
    await client.invoke('project_draft_task', {
      expectedVersion: 1, id: 'shared-task', title: 'Read the acceptance record', executor: 'fixture', kind: 'review',
      dependencies: [], request: 'Read evidence', scope: 'Read only the staged worktree',
      acceptanceCriteria: 'Identify the source file and revision', access: 'read-only', risk: 'low',
    });
    const { stagePiSupervisor } = await import('../src/stage-supervisors.mjs');
    const stagePaths = await stagePiSupervisor(installation, join(root, 'extension'));

    const open = (sessionArgs = []) => start(pi, [
      '--mode', 'rpc', '--no-extensions', '--no-mcp', '--no-skills', '--no-builtin-tools',
      '--no-context-files', '-e', stagePaths.entry, ...sessionArgs,
    ], {
      cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: home, PROJECT_BROKER_SOCKET: socket, PI_SUPERVISOR_PROJECT: projectId },
    });
    const first = open();
    try {
      await first.rpc({ type: 'set_session_name', name: 'Independent Project T1' });
      const result = await first.rpc({ type: 'prompt', message: '/supervisor' });
      assert.equal(result.success, true, JSON.stringify(result));
      const notification = first.messages.find(row => row.type === 'extension_ui_request' &&
        typeof row.message === 'string' && row.message.includes('shared-task'));
      assert.ok(notification, 'Installed Supervisor did not show the task from the independently running Project');
      const { data: state } = await first.rpc({ type: 'get_state' });
      assert.ok(state.sessionFile, 'The native Pi session must be persistent');
      assert.equal(state.sessionName, 'Independent Project T1');
      assert.equal(await available(join(dirname(state.sessionFile), '.pi-supervisor')), false);
    } finally {
      await first.close();
    }
    assert.equal((await waitForBroker(socket, service.child)).tasks[0].id, 'shared-task');
    const second = open();
    try {
      await second.rpc({ type: 'prompt', message: '/supervisor' });
      assert.ok(second.messages.some(row => row.type === 'extension_ui_request' &&
        typeof row.message === 'string' && row.message.includes('shared-task')));
    } finally {
      await second.close();
    }
  } finally {
    await service.close('SIGTERM');
  }
});

async function localModel(home) {
  let calls = 0;
  const server = createServer(async (request, response) => {
    for await (const _chunk of request) {
      // This fixture only exercises the native Pi model/tool/session cycle.
    }
    calls++;
    const message = calls === 1
      ? {
          tool_calls: [{ index: 0, id: 'fixture-call', type: 'function', function: {
            name: 'project_draft_task', arguments: JSON.stringify({
              expectedVersion: 1, id: 'release-note-audit', title: 'Audit release notes', executor: 'unassigned',
              kind: 'review', dependencies: [], request: 'Check release notes against the change list',
              scope: 'Read release notes only', acceptanceCriteria: 'Cite every unsupported claim',
              access: 'read-only', risk: 'low',
            }),
          } }],
        }
      : { content: 'Saved the release note audit as a Project draft.' };
    const completion = {
      id: 'integration-model-turn', object: 'chat.completion.chunk', created: 1, model: 'pi-integration',
      choices: [{ index: 0, delta: { role: 'assistant', ...message }, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }],
    };
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end('data: ' + JSON.stringify(completion) + '\n\ndata: [DONE]\n\n');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await writeFile(join(home, 'models.json'), JSON.stringify({
    providers: { integration: { baseUrl: 'http://127.0.0.1:' + port + '/v1',
      api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'pi-integration', reasoning: false }] } },
  }));
  await writeFile(join(home, 'settings.json'), JSON.stringify({ compaction: { keepRecentTokens: 10 } }));
  return { port, close: () => { server.close(); server.closeAllConnections(); } };
}

async function settled(pi) {
  const deadline = Date.now() + 8000;
  let state;
  do {
    state = (await pi.rpc({ type: 'get_state' })).data;
    if (!state.isStreaming && pi.messages.some(row => row.type === 'agent_settled')) return state;
    await new Promise(resolve => setTimeout(resolve, 40));
  } while (Date.now() < deadline);
  assert.fail('Pi never settled. ' + JSON.stringify(state));
}

test('T4/T5: managed installed Pi resumes and compacts its transcript without enabling Bash RPC',
  { skip: !pi || process.platform !== 'darwin' }, async t => {
    const { root, home, socket, projectId, service } = await fixture(t, 'integration-resume');
    const model = await localModel(home);
    const { stagePiSupervisor } = await import('../src/stage-supervisors.mjs');
    const { entry } = await stagePiSupervisor(installation, join(root, 'extension'));
    const launcher = script('../src/managed-pi-supervisor.mjs');
    const managed = await available(launcher);
    const env = { ...process.env, PI_CODING_AGENT_DIR: home, PROJECT_BROKER_SOCKET: socket, PI_SUPERVISOR_PROJECT: projectId };
    const open = (session = []) => managed
      ? start(process.execPath, [launcher, '--pi', pi, '--state', home, '--entry', entry,
        '--project', projectId, '--broker', socket, '--model-port', String(model.port), '--rpc', ...session],
      { cwd: root, env })
      : start(pi, ['--mode', 'rpc', '--no-extensions', '--no-mcp', '--no-builtin-tools', '--no-skills',
        '-e', entry, ...session], { cwd: root, env });
    const marker = join(root, 'bash-escaped');
    let state;
    try {
      const first = open();
      try {
        await first.rpc({ type: 'set_session_name', name: 'Integration resume' });
        assert.equal((await first.rpc({ type: 'prompt', message: 'Propose an independent audit of the release notes.' })).success, true);
        state = await settled(first);
        assert.ok(await available(state.sessionFile), 'A native Pi transcript must exist');
        const snapshot = await supervisorSocketClient(socket).invoke('project_status', {});
        assert.equal(snapshot.tasks[0].id, 'release-note-audit');
      } finally {
        await first.close();
      }
      const resumed = open(['--session', state.sessionFile]);
      try {
        const { data } = await resumed.rpc({ type: 'get_state' });
        assert.equal(data.sessionId, state.sessionId);
        assert.equal(data.sessionName, 'Integration resume');
        const history = await resumed.rpc({ type: 'get_messages' });
        assert.ok(JSON.stringify(history).includes('Propose an independent audit of the release notes.'));
        const compacted = await resumed.rpc({ type: 'compact' });
        assert.equal(compacted.success, true, JSON.stringify(compacted));
        assert.ok(compacted.data.firstKeptEntryId);
        await resumed.rpc({ type: 'prompt', message: '/supervisor' });
        assert.ok(resumed.messages.some(row => row.type === 'extension_ui_request' &&
          typeof row.message === 'string' && row.message.includes('release-note-audit')));
        await service.close('SIGTERM');
        const blocked = await resumed.rpc({ type: 'bash', command: 'printf escaped > ' + JSON.stringify(marker) });
        assert.ok(!blocked.success || blocked.data?.exitCode !== 0, 'Bash RPC reached a shell after Project Service failure');
        assert.equal(await available(marker), false);
        await resumed.rpc({ type: 'prompt', message: '/supervisor' });
        assert.equal(await available(join(dirname(state.sessionFile), '.pi-supervisor')), false);
      } finally {
        await resumed.close();
      }
    } finally {
      model.close();
      await service.close('SIGTERM');
    }
  });

test('T2 proposal: installed Pi and the configured live model persist a natural-language draft through Project Service',
  { skip: !pi || process.platform !== 'darwin' || process.env.PI_INTEGRATION_LIVE_MODEL !== '1', timeout: 90_000 },
  async t => {
    const { root, home, socket, projectId, service } = await fixture(t, 'integration-natural-draft');
    const { stagePiSupervisor } = await import('../src/stage-supervisors.mjs');
    const { entry } = await stagePiSupervisor(installation, join(root, 'extension'));
    const processHandle = start(process.execPath, [script('../src/managed-pi-supervisor.mjs'), '--pi', pi, '--state', home,
      '--entry', entry, '--project', projectId, '--broker', socket, '--existing-magpie', '--rpc'], { cwd: root });
    try {
      const prompt = await processHandle.rpc({ type: 'prompt',
        message: 'Use the Project workflow tools to persist one read-only task proposal. ID: inspect-test-readme. Title: Inspect test README. Request: identify assumptions in a fictional repository README. Scope: read-only review, no external actions. Acceptance: checklist with source references. Executor unassigned. No dependencies. Do not dispatch.' });
      assert.equal(prompt.success, true, JSON.stringify(prompt));
      const deadline = Date.now() + 60_000;
      let draft;
      const client = supervisorSocketClient(socket);
      do {
        draft = (await client.invoke('project_status', {})).tasks.find(task => task.id === 'inspect-test-readme');
        if (draft || processHandle.messages.some(row => row.type === 'agent_settled')) break;
        await new Promise(resolve => setTimeout(resolve, 100));
      } while (Date.now() < deadline);
      assert.ok(draft, 'The live run did not create the draft. ' + JSON.stringify(processHandle.messages.filter(x =>
        x.type === 'agent_error' || x.type === 'extension_error' || x.type === 'message_end').slice(-2)).slice(-1000));
      assert.equal(draft.state, 'pending');
      assert.equal(draft.delivery, undefined);
    } finally {
      await processHandle.close('SIGTERM');
      await service.close('SIGTERM');
    }
  });

const dshInstallation = process.env.DSH_SUPERVISOR_TEST_INSTALLATION;

test('T6: installed DSH Project mode uses the same independent service as installed Pi',
  { skip: !dshInstallation || !pi }, async t => {
    const { root, home, socket, projectId, service } = await fixture(t, 'cross-harness-service');
    const dshRuntime = await import(pathToFileURL(join(dshInstallation, 'teams', 'runtime-api.mjs')).href);
    const { loadPublic, runtimeRequire } = dshRuntime;
    assert.equal(JSON.parse(await readFile(
      runtimeRequire.resolve('@deepseek-ai/dsh/package.json'), 'utf8')).version, '0.2.2-rc.2');
    const { Context } = await loadPublic('@deepseek-ai/cordis');
    const { SessionId } = await loadPublic('@deepseek-ai/dsh-session');
    const { ToolCallId } = await loadPublic('@deepseek-ai/dsh-llm');
    const context = new Context();
    const signal = new AbortController().signal;
    let handle;
    try {
      const modules = [
        'dsh-session-projection', 'dsh-session', 'dsh-llm', 'dsh-agent', 'dsh-system-prompt',
        'dsh-tools', 'dsh-fs-local', 'dsh-working-directory', 'dsh-session-persistence-jsonl', 'dsh-subagent',
        'dsh-agent-team', 'dsh-tool-executor-native', 'dsh-agent-loop',
      ];
      const configs = {
        'dsh-fs-local': { cwd: root },
        'dsh-working-directory': { defaultDirectory: root },
        'dsh-session-persistence-jsonl': { root: join(root, 'dsh-sessions'), compression: 'none' },
        'dsh-agent-loop': { agents: [] },
      };
      await Promise.all(modules.map(async name => {
        const module = await loadPublic('@deepseek-ai/' + name);
        return context.plugin(module.default ?? module, configs[name] ?? {});
      }));
      const stage = await import('../src/stage-supervisors.mjs');
      const { entry: dshEntry } = await stage.stageDshSupervisor(dshInstallation, join(root, 'dsh-install'));
      const plugin = await import(pathToFileURL(dshEntry).href);
      await context.plugin(plugin, { projectService: { projectId, socket }, nativePath: '/fixture-must-not-start' });
      const sessionId = SessionId('project-integration');
      handle = await context.agents.create({
        sessionId, meta: { cwd: root }, agentOptions: { provider: 'openai', model: 'fixture' },
      });
      const agent = handle.agent;
      const toolSet = await context.tools.resolve({ agent, modelSelection: agent.model.current(), signal });
      try {
        async function call(name, args) {
          const batch = await context.agents.withInitiator(agent, () => context.tools.execute({ agent, toolSet, signal,
            calls: [{ type: 'tool-call', id: ToolCallId('integration-' + name), name, arguments: JSON.stringify(args) }] }));
          return batch.results[0].result;
        }
        const status = await call('project_status', {});
        assert.equal(status.isError, false, JSON.stringify(status));
        assert.equal(status.value.projectId, projectId);
        assert.equal((await call('herdr_dispatch', {})).isError, true);
        assert.equal((await call('team_task_create', {})).isError, true);
        const draft = await call('project_draft_task', {
          expectedVersion: status.value.version, id: 'dsh-shared-draft', title: 'Verify shared project', kind: 'review',
          executor: 'unassigned', dependencies: [], request: 'Read the shared artifact scope', scope: 'Read-only',
          acceptanceCriteria: 'Report source and revision', access: 'read-only', risk: 'low',
        });
        assert.equal(draft.isError, false, JSON.stringify(draft));
        const { entry } = await stage.stagePiSupervisor(installation, join(root, 'pi-extension'));
        const piHost = start(pi, ['--mode', 'rpc', '--no-extensions', '--no-mcp', '--no-builtin-tools', '-e', entry], {
          cwd: root, env: { ...process.env, PI_CODING_AGENT_DIR: home, PI_SUPERVISOR_PROJECT: projectId, PROJECT_BROKER_SOCKET: socket },
        });
        try {
          await piHost.rpc({ type: 'prompt', message: '/supervisor' });
          assert.ok(piHost.messages.some(row => row.type === 'extension_ui_request' &&
            typeof row.message === 'string' && row.message.includes('dsh-shared-draft')));
        } finally {
          await piHost.close();
        }
      } finally {
        toolSet.dispose();
      }
    } finally {
      try { await handle?.dispose(); } finally {
        await context.fiber.dispose();
        await service.close('SIGTERM');
      }
    }
  });
