import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export const LOCAL = 'local';
export const EXEC_MAX_SECONDS = 600;

export function executionIdentity(record) {
  const ownerCoreId = record?.owner_core_id;
  const terminalAddress = record?.terminal_address;
  const holderInstance = record?.holder_instance;
  const programInstance = record?.program_instance;
  const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/u.test(value);
  if (!valid(ownerCoreId) || !valid(holderInstance) || !valid(programInstance)
      || typeof terminalAddress !== 'string' || !/^t[1-9][0-9bcdfghjkmnpqrstvwxyz]{0,7}$/u.test(terminalAddress)) return undefined;
  return { owner_core_id: ownerCoreId, terminal_address: terminalAddress, holder_instance: holderInstance, program_instance: programInstance };
}

function run(binary, args, { timeoutMs, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        return reject(Object.assign(new Error(`hc ${args[0]} failed: ${error.message}`), { code: 'HC_UNAVAILABLE' }));
      }
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
    child.stdin?.end();
  });
}

function parse(result, what) {
  let body;
  try { body = JSON.parse(result.stdout || result.stderr); } catch { body = undefined; }
  if (result.code !== 0 || body?.error) {
    const message = body?.error?.message ?? (result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`);
    throw Object.assign(new Error(`hc ${what}: ${message}`), { code: 'HC_ERROR', kind: body?.error?.kind });
  }
  return body;
}

async function queryLegacyOwner(execution, signal) {
  const session = process.env.HC_SESSION || 'default';
  if (!/^[a-zA-Z0-9_-]{1,48}$/u.test(session)) return undefined;
  const state = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
  const socketPath = process.env.HC_SOCKET || await readFile(join(state, 'herdr-core', session, 'core.lock'), 'utf8');
  if (socketPath.length > 108 || socketPath.includes('\0') || !isAbsolute(socketPath)) return undefined;
  // Use the registry's existing socket. Starting a Core here would make this reader stateful.
  const reply = await new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath, signal }).setEncoding('utf8');
    socket.setTimeout(2400, () => socket.destroy(new Error('Owner probe timed out')));
    socket.on('error', reject);
    socket.on('end', () => reject(new Error('Owner probe closed without a reply')));
    socket.once('connect', () => socket.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'machine.exec', params: {
      on: execution.owner_core_id, timeout: 2,
      argv: ['/bin/sh', '-c', 'exec "$HOME/.local/bin/hc" identity --json "$1"', 'project-reader', execution.terminal_address],
    } }) + '\n'));
    let response = '';
    socket.on('data', chunk => {
      response += chunk;
      const end = response.indexOf('\n');
      if (response.length > 65536) socket.destroy(new Error('Owner probe reply exceeded its limit'));
      else if (end >= 0) {
        socket.destroy();
        try { resolve(JSON.parse(response.slice(0, end))); } catch (error) { reject(error); }
      }
    });
  });
  const result = reply?.id === 1 ? reply.result : undefined;
  if (result?.code !== 0 || result.truncated || result.timed_out) return undefined;
  return JSON.parse(Buffer.from(result.stdout, 'base64').toString('utf8'));
}

// A thin, typed view of the herdr-core CLI. Every dispatch, wait and remote command goes through here.
export function createHc({ binary = 'hc' } = {}) {
  const on = machine => (machine && machine !== LOCAL ? ['--on', machine] : []);
  const address = (machine, value) =>
    machine && machine !== LOCAL && !String(value).includes('/') ? `${machine}/${value}` : String(value);
  return {
    async machines() {
      const { machines = [] } = parse(await run(binary, ['machine', 'ls', '--json']), 'machine ls');
      return machines.map(row => (typeof row === 'string' ? { name: row } : row)).filter(row => row?.name)
        .map(({ name, target, via }) => ({ name, target, via: Boolean(via) }));
    },
    // Runs a shell line without a terminal and reports its exit code instead of throwing on non-zero.
    // hc ends the command after its own timeout (60 s unless told, at most 600 s), so the limit is passed on to hc too.
    async exec(machine, line, { timeoutMs = 120_000 } = {}) {
      const seconds = Math.min(EXEC_MAX_SECONDS, Math.max(1, Math.ceil(timeoutMs / 1000)));
      return run(binary, ['exec', ...on(machine), '--timeout', String(seconds), line], { timeoutMs: (seconds + 30) * 1000 });
    },
    async start({ machine, name, cwd, argv, labels = {} }) {
      const args = ['run', '--bg', '--no-parent', '--json', '--name', name, '--cwd', cwd, ...on(machine)];
      for (const [key, value] of Object.entries(labels)) args.push('--label', `${key}=${value}`);
      const started = parse(await run(binary, [...args, '--', ...argv], { timeoutMs: 120_000 }), 'run');
      return { ...started, address: address(machine, started.address) };
    },
    async get(terminal) {
      return parse(await run(binary, ['get', '--json', terminal]), 'get');
    },
    async identity(execution, signal) {
      const target = `${execution.owner_core_id}/${execution.terminal_address}`;
      try {
        return parse(await run(binary, ['identity', '--json', target], { signal, timeoutMs: 2500 }), 'identity');
      } catch (error) {
        if (error.kind !== 'unknown_method'
            && !(error.kind === 'usage' && error.message.includes("unrecognized subcommand 'identity'"))) throw error;
      }
      // The installed registry may predate terminal.identity even when the Worker owner supports it.
      return queryLegacyOwner(execution, signal);
    },
    async wait(terminal, seconds, signal) {
      return parse(await run(binary, ['wait', '--json', '--timeout', String(seconds), terminal],
        { timeoutMs: (seconds + 30) * 1000, signal }), 'wait');
    },
    async read(terminal, lines = 60) {
      const result = await run(binary, ['read', '--lines', String(lines), terminal]);
      return result.code === 0 ? result.stdout : '';
    },
    async keys(terminal, keys) {
      parse(await run(binary, ['keys', '--json', terminal, ...keys]), 'keys');
    },
    // Ends the program and drops the finished terminal from hc's list.
    async kill(terminal) {
      await run(binary, ['kill', terminal]).catch(() => {});
      await run(binary, ['rm', terminal]).catch(() => {});
    },
  };
}
