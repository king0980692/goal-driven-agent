import { execFile } from 'node:child_process';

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
  try { body = JSON.parse(result.stdout); } catch { body = undefined; }
  if (result.code !== 0 || body?.error) {
    const message = body?.error?.message ?? (result.stderr.trim() || result.stdout.trim() || `exit ${result.code}`);
    throw Object.assign(new Error(`hc ${what}: ${message}`), { code: 'HC_ERROR', kind: body?.error?.kind });
  }
  return body;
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
      return parse(await run(binary, ['identity', '--json', target], { signal, timeoutMs: 2500 }), 'identity');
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
