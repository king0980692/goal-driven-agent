import { spawn } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { userInfo } from 'node:os';

const [worktreeArg, scratchArg, repositoryArg, program, ...args] = process.argv.slice(2);
if (process.platform !== 'darwin' || ![worktreeArg, scratchArg, repositoryArg, program].every(path => path && isAbsolute(path))) {
  throw new Error('Expected a Darwin test host, absolute worktree, scratch, isolated repository and executable');
}
const [worktree, scratch, repository] = [worktreeArg, scratchArg, repositoryArg].map(path => realpathSync(path));
const metadata = join(repository, '.git');
const pointer = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(readFileSync(join(worktree, '.git'), 'utf8'));
const gitdir = pointer && realpathSync(pointer[1]);
if (new Set([worktree, scratch, repository]).size !== 3 || !gitdir?.startsWith(join(metadata, 'worktrees') + '/') ||
    realpathSync(metadata) !== metadata ||
    (statSync(scratch).mode & 0o077) !== 0 || (statSync(repository).mode & 0o077) !== 0) {
  throw new Error('Worker requires private scratch and a linked worktree of its dedicated repository');
}

const subtree = path => '(subpath ' + JSON.stringify(path) + ')';
const writable = [worktree, scratch, metadata].map(subtree).join(' ');
const profile = [
  '(version 1)',
  '(allow default)',
  '(deny network*)',
  '(deny mach-lookup)',
  '(deny mach-register)',
  '(deny file-read-data ' + subtree(realpathSync(userInfo().homedir)) + ')',
  '(deny file-write*)',
  '(allow file-read-data ' + writable + ')',
  '(allow file-write* ' + writable + ' (literal "/dev/null") (regex #"^/dev/ttys[0-9]+$"))',
].join('\n');
const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, program, ...args], {
  cwd: worktree, stdio: 'inherit', env: {
    HOME: scratch, TMPDIR: scratch, PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1',
    TERM: process.env.TERM ?? 'dumb',
  },
});
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
child.on('error', error => { console.error(error.message); process.exitCode = 1; });
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal ? 1 : 0); });
