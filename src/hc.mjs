import { execFile } from 'node:child_process';

export const LOCAL = 'local';

function run(binary, args, { timeoutMs, input, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, signal }, (error, stdout, stderr) => {
      if (error && typeof error.code !== 'number') {
        return reject(Object.assign(new Error(`hc ${args[0]} failed: ${error.message}`), { code: 'HC_UNAVAILABLE' }));
      }
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
    child.stdin?.end(input ?? '');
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
    async exec(machine, line, { timeoutMs = 120_000 } = {}) {
      return run(binary, ['exec', ...on(machine), line], { timeoutMs });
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
