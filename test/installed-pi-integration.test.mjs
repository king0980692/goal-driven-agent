import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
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

test('T1: installed Pi Supervisor uses one independently running Project Writer', { skip: !pi }, async t => {
  const root = await realpath(await mkdtemp('/tmp/pi-int-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'board');
  const home = join(root, 'pi-home');
  const socket = join(root, 'project.sock');
  const projectId = 'integration-board';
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
  try {
    await waitForBroker(socket, service.child);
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
