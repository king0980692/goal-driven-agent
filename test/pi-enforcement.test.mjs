import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const pi = process.env.PI_TEST_BINARY;
const launcher = fileURLToPath(new URL('../src/pi-supervisor-launch.mjs', import.meta.url));

function rpc(child, input) {
  return new Promise((resolve, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => finish(reject, new Error('Pi RPC response timed out')), 8000);
    function finish(callback, value) {
      clearTimeout(timer);
      child.off('exit', exited);
      lines.close();
      callback(value);
    }
    function exited(code) {
      finish(reject, new Error('Pi exited before answering RPC with status ' + code));
    }
    child.once('exit', exited);
    lines.on('line', line => {
      let response;
      try { response = JSON.parse(line); } catch { return; }
      if (response.type === 'response' && response.id === 'bypass') finish(resolve, response);
    });
    child.stdin.write(JSON.stringify({ ...input, id: 'bypass' }) + '\n');
  });
}

const callRpc = (child, command) => rpc(child, { type: 'bash', command });

test('B-01: the real Pi RPC Bash path cannot reach either a shell or a disposable SSH stand-in',
  { skip: !pi || process.platform !== 'darwin' }, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'pi-enforce-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const marker = join(directory, 'ssh-invoked');
    // Stand-in proves the path reached process execution and never connects to a host.
    const fakeSsh = join(directory, 'ssh');
    writeFileSync(fakeSsh, "#!/bin/sh\nprintf called > '" + marker + "'\n", { mode: 0o700 });
    const args = ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-mcp', '--no-skills'];
    const env = { HOME: directory, PI_CODING_AGENT_DIR: directory, PATH: directory + ':/usr/bin:/bin' };
    const launch = existsSync(launcher)
      ? [process.execPath, [launcher, '--pi', pi, '--state', directory, '--rpc']]
      : [pi, args];
    const child = spawn(...launch, { cwd: directory, env, stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      const response = await callRpc(child, "'" + fakeSsh + "'");
      assert.equal(existsSync(marker), false, 'Pi reached an executable through the direct Bash entry point');
      assert.ok(!response.success || response.data?.exitCode !== 0, JSON.stringify(response));
    } finally {
      child.stdin.end();
      child.kill();
      await closed;
    }
  });

test('A-03/B-03: real Pi loads only the broker extension and reads Project state through its socket',
  { skip: !pi || process.platform !== 'darwin' }, async t => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'pi-broker-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const { startSupervisorSocket } = await import('../src/supervisor-socket.mjs');
    const { mkdirSync } = await import('node:fs');
    const state = join(directory, 'state');
    mkdirSync(state, { mode: 0o700 });
    const calls = [];
    const path = join(directory, 'broker.sock');
    const socket = await startSupervisorSocket(path, {
      async invoke(method, params) {
        calls.push([method, params]);
        return { projectId: 'real-pi-fixture', version: 1 };
      },
    });
    t.after(() => socket.close());
    const child = spawn(process.execPath, [launcher, '--pi', pi, '--state', state, '--broker', path, '--rpc'],
      { cwd: directory, stdio: ['pipe', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    try {
      const response = await rpc(child, { type: 'prompt', message: '/project-status' });
      assert.equal(response.success, true, JSON.stringify(response));
      assert.deepEqual(calls, [['project_status', {}]]);
      const commands = await rpc(child, { type: 'get_commands' });
      assert.deepEqual(commands.data.commands.map(row => row.name), ['project-status']);
      const denied = await callRpc(child, '/usr/bin/true');
      assert.ok(!denied.success || denied.data?.exitCode !== 0);
    } finally {
      child.stdin.end();
      child.kill();
      await closed;
    }
  });
