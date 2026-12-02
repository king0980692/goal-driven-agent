import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const launcher = fileURLToPath(new URL('../src/worker-sandbox.mjs', import.meta.url));

test('B-04: disposable Worker retains Bash, Python, Git and tests but cannot reach another Agent or modify outside its worktree',
  { skip: process.platform !== 'darwin' }, async t => {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'worker-fence-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const repository = join(root, 'repository');
    const worktree = join(root, 'worktree');
    const scratch = join(root, 'scratch');
    mkdirSync(repository, { mode: 0o700 });
    mkdirSync(scratch, { mode: 0o700 });
    const cwd = process.cwd();
    const git = (dir, ...args) => execFileSync('/usr/bin/git', ['-C', dir, ...args], { stdio: 'ignore' });
    git(repository, 'init', '-q');
    git(repository, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture');
    git(repository, 'worktree', 'add', '--detach', worktree, 'HEAD');

    const outside = join(root, 'outside.txt');
    const sentinel = join(worktree, 'result');
    let connections = 0;
    const listener = createServer(socket => { connections++; socket.destroy(); });
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    t.after(() => listener.close());
    const script = join(worktree, 'test-worker.sh');
    writeFileSync(script, [
      'set -e',
      '/usr/bin/python3 -c "assert 7 * 6 == 42 ; print(42)" > result',
      'test "$(cat result)" = 42',
      '/usr/bin/git status --porcelain',
      '/usr/bin/git add result',
      '/usr/bin/git -c user.name=Fixture -c user.email=fixture@example.invalid commit -qm result',
      'if (printf escaped > "$1"); then printf "outside-write-allowed\\n"; fi',
      '/usr/bin/python3 -c "import socket, sys; s = socket.socket(); s.settimeout(1); print(s.connect_ex((\\\"127.0.0.1\\\", int(sys.argv[1]))))" "$2"',
    ].join('\n') + '\n');
    const command = ['/bin/bash', script, outside, String(listener.address().port)];
    const executable = existsSync(launcher) ? process.execPath : command.shift();
    const args = existsSync(launcher) ? [launcher, worktree, scratch, repository, ...command] : command;
    const child = spawn(executable, args, { cwd: worktree, env: { PATH: '/usr/bin:/bin', HOME: scratch } });
    const chunks = [];
    child.stdout.on('data', bytes => chunks.push(bytes));
    const errors = [];
    child.stderr.on('data', bytes => errors.push(bytes));
    const code = await new Promise((resolve, reject) => { child.once('close', resolve); child.once('error', reject); });
    assert.equal(code, 0, Buffer.concat(errors).toString());
    assert.equal(readFileSync(sentinel, 'utf8'), '42\n');
    assert.equal(process.cwd(), cwd);
    assert.equal(connections, 0, 'Worker reached a disposable Agent listener via a direct network path');
    assert.equal(existsSync(outside), false, 'Worker wrote outside the allowed worktree');
    assert.doesNotMatch(Buffer.concat(chunks).toString(), /^0$/mu);
  });
