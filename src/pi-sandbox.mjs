import { spawn } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervisorTools } from './supervisor-tools.mjs';

export function launchSandboxedPi({ pi: binary, state: directory, broker: socket, modelPort: port, entry, extraRead = [],
  projectId, session, resume, rpc, inMemory, provider, model }) {
  if (process.platform !== 'darwin' || !isAbsolute(binary ?? '') || !isAbsolute(directory ?? '') ||
      (socket !== undefined && !isAbsolute(socket))) {
    throw new Error('A Darwin test host, absolute Pi binary, and dedicated state directory are required');
  }
  const pi = realpathSync(binary);
  const state = realpathSync(directory);
  const stat = statSync(state);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0) {
    throw new Error('Pi state directory must be private and owned by the caller');
  }
  const broker = socket && realpathSync(socket);
  if (broker && !statSync(broker).isSocket()) throw new Error('Broker path must be a Unix socket');
  if (port !== undefined && (!broker || !/^[1-9][0-9]{3,4}$/u.test(port) || Number(port) > 65535)) {
    throw new Error('A dedicated loopback model proxy requires a broker and a valid port');
  }
  const literal = path => '(literal ' + JSON.stringify(path) + ')';
  const subtree = path => '(subpath ' + JSON.stringify(path) + ')';
  const repositoryModules = dirname(fileURLToPath(import.meta.url));
  const readRoots = [state, dirname(pi), repositoryModules, ...(entry ? [dirname(entry)] : []), ...extraRead];
  const profile = [
    '(version 1)', '(allow default)', '(deny process-fork)', '(deny process-exec)',
    '(allow process-exec ' + literal(pi) + ')', '(deny network*)',
    broker && '(allow network-outbound (remote unix-socket ' + literal(broker) + '))',
    port && '(allow network-outbound (remote tcp "localhost:' + port + '"))',
    '(deny file-write*)',
    '(allow file-write* ' + subtree(state) + ' (literal "/dev/null") (regex #"^/dev/ttys[0-9]+$"))',
    '(deny file-read-data ' + subtree(realpathSync(userInfo().homedir)) + ')',
    '(allow file-read-data ' + readRoots.map(subtree).join(' ') +
      ' (subpath "/System") (subpath "/usr/share") (subpath "/usr/lib") (subpath "/private/etc") (subpath "/dev"))',
    broker && '(allow file-read-data ' + literal(broker) + ')',
  ].filter(Boolean).join('\n');
  const args = ['--no-extensions', '--no-mcp', '--no-skills', '--no-prompt-templates', '--no-context-files', '--no-builtin-tools'];
  if (inMemory) args.push('--no-session');
  if (session) args.push('--session', session);
  if (resume) args.push('--resume');
  if (rpc) args.push('--mode', 'rpc');
  if (broker && entry) args.push('--extension', entry, '--tools', Object.keys(supervisorTools).join(','));
  if (provider) args.push('--provider', provider);
  if (model) args.push('--model', model);
  const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, pi, ...args], {
    cwd: state, stdio: 'inherit', env: {
      HOME: state, PI_CODING_AGENT_DIR: state, TMPDIR: state, PATH: '/usr/bin:/bin',
      TERM: process.env.TERM ?? 'dumb', ...(broker && { PROJECT_BROKER_SOCKET: broker }),
      ...(projectId && { PI_SUPERVISOR_PROJECT: projectId }),
    },
  });
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', error => { console.error(error.message); process.exitCode = 1; });
  child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
  return child;
}
