import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { supervisorTools } from './supervisor-tools.mjs';

const { values } = parseArgs({ options: {
  pi: { type: 'string' }, state: { type: 'string' }, broker: { type: 'string' }, rpc: { type: 'boolean' },
  'model-port': { type: 'string' },
} });
if (process.platform !== 'darwin' || !isAbsolute(values.pi ?? '') || !isAbsolute(values.state ?? '') ||
    (values.broker !== undefined && !isAbsolute(values.broker))) {
  throw new Error('A Darwin test host, absolute Pi binary, and dedicated state directory are required');
}
const pi = realpathSync(values.pi);
const state = realpathSync(values.state);
const stat = statSync(state);
if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
  throw new Error('Pi state directory must be private and owned by the caller');
}
const broker = values.broker && realpathSync(values.broker);
if (broker && !statSync(broker).isSocket()) throw new Error('Broker path must be a Unix socket');
const port = values['model-port'];
if (port !== undefined && (!broker || !/^[1-9][0-9]{3,4}$/u.test(port) || Number(port) > 65535)) {
  throw new Error('A dedicated loopback model proxy requires a broker and a valid port');
}
const extension = fileURLToPath(new URL('./pi-workflow-extension.mjs', import.meta.url));
const literal = path => '(literal ' + JSON.stringify(path) + ')';
const subtree = path => '(subpath ' + JSON.stringify(path) + ')';
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny process-fork)',
  '(deny process-exec)',
  '(allow process-exec ' + literal(pi) + ')',
  '(deny network*)',
  broker && '(allow network-outbound (remote unix-socket ' + literal(broker) + '))',
  port && '(allow network-outbound (remote tcp "localhost:' + port + '"))',
  '(deny file-write*)',
  '(allow file-write* ' + subtree(state) + ' (literal "/dev/null") (regex #"^/dev/ttys[0-9]+$"))',
  '(deny file-read-data ' + subtree(realpathSync(userInfo().homedir)) + ')',
  '(allow file-read-data ' + subtree(state) + ' ' + subtree(dirname(pi)) + ' ' +
    subtree(dirname(extension)) + ' (subpath "/System") (subpath "/usr/share") (subpath "/usr/lib") ' +
    '(subpath "/private/etc") (subpath "/dev"))',
  broker && '(allow file-read-data ' + literal(broker) + ')',
].filter(Boolean).join('\n');

const args = ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files',
  '--no-session', '--no-builtin-tools', ...(values.rpc ? ['--mode', 'rpc'] : [])];
if (broker) args.push('--extension', extension, '--tools', Object.keys(supervisorTools).join(','));
if (port) args.push('--provider', 'workflow-model', '--model', 'codex/gpt-6.2-sol');
const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, pi, ...args], {
  cwd: state, stdio: 'inherit', env: {
    HOME: state, PI_CODING_AGENT_DIR: state, TMPDIR: state, PATH: '/usr/bin:/bin',
    TERM: process.env.TERM ?? 'dumb', ...(broker && { PROJECT_BROKER_SOCKET: broker }),
  },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
