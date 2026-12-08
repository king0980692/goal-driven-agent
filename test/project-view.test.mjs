import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { readProjectView } from '../src/project-view.mjs';

const cli = fileURLToPath(new URL('../bin/pi-supervisor', import.meta.url));
const run = promisify(execFile);
const privateText = 'private-content-not-for-project-view';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'supervisor-project-view-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'repo', '.pi-supervisor');
  await mkdir(directory, { recursive: true });
  const statePath = join(directory, 'state.json');
  const configPath = join(root, 'view.json');
  const config = {
    schemaVersion: 1, authorityId: 'supervisor-home', epoch: 'first', projectId: 'spooky',
    projectRoot: join(root, 'repo'), projectName: 'Spooky', supervisorId: 'supervisor-1',
  };
  const state = {
    schema: 1, createdAt: 1796626461000, runId: 'bbb8', goal: privateText,
    tasks: [{ id: 'model', title: 'Model\x1b\u202e training', status: 'running', verify: privateText }],
    attempts: [
      { taskId: 'model', number: 1, machine: 'gx10', terminal: privateText, outcome: 'failed', reason: privateText },
      { taskId: 'model', number: 2, machine: 'leon', terminal: privateText, workspaces: [privateText] },
      { taskId: 'removed', number: 1, outcome: 'done' },
      { taskId: 'model', number: 3, machine: 'leon' },
    ],
  };
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(statePath, JSON.stringify(state));
  return { root, directory, statePath, configPath, config, state };
}

test('CLI reads only the allowlisted Project and retains separate historical attempts', async t => {
  const f = await fixture(t);
  const before = await readFile(f.statePath, 'utf8');
  const { stdout, stderr } = await run(process.execPath, [cli, 'project-view', '--config', f.configPath], {
    cwd: f.root, env: { PATH: '' },
  });
  assert.equal(stderr, '');
  assert.ok(!stdout.includes(privateText));
  assert.ok(!stdout.includes(f.root));
  const snapshot = JSON.parse(stdout);
  assert.equal(snapshot.schemaVersion, 1);
  assert.equal(snapshot.authorityId, 'supervisor-home');
  assert.equal(snapshot.epoch, 'first');
  assert.match(snapshot.sourceRevision, /^[a-f0-9]{64}$/u);
  const [project] = snapshot.projects;
  assert.equal(project.projectId, 'spooky');
  assert.equal(project.supervisor.session, null);
  assert.deepEqual(project.tasks, [{ taskId: 'model', name: 'Model   training', state: 'working' }]);
  assert.deepEqual(project.workers.map(worker => [worker.state, worker.outcome, worker.session]), [
    ['historical', 'failed', null], ['unverified', null, null], ['historical', 'done', null], ['unavailable', null, null],
  ]);
  assert.equal(new Set(project.workers.map(worker => worker.workerId)).size, 4);
  assert.equal(project.assignments.length, 3);
  assert.ok(project.assignments.every(assignment => assignment.taskId === 'model'));
  assert.equal(await readFile(f.statePath, 'utf8'), before);
  assert.deepEqual((await readdir(f.root)).sort(), ['repo', 'view.json']);
  assert.deepEqual(await readdir(f.directory), ['state.json']);
});

test('only the launch receipt for the current hc program can be live', async t => {
  const f = await fixture(t);
  const execution = { owner_core_id: 'owner', terminal_address: 't1b', holder_instance: 'holder', program_instance: 'original' };
  f.state.attempts[1].execution = execution;
  await writeFile(f.statePath, JSON.stringify(f.state));
  const read = async overrides => {
    const view = await readProjectView(f.configPath, { readIdentity: async receipt => {
      assert.deepEqual(receipt, execution);
      if (!overrides) throw new Error('Core unreachable');
      return { ...execution, state: 'live', status: 'working', ...overrides };
    } });
    return view.projects[0].workers[1];
  };
  const active = await read({});
  assert.equal(active.state, 'live');
  assert.equal(active.liveStatus, 'working');
  assert.deepEqual(active.execution, execution);
  for (const overrides of [{ program_instance: 'different' }, { holder_instance: 'different' },
    { owner_core_id: 'different' }, { terminal_address: 't2' }, { state: 'unavailable' }, null]) {
    const unverified = await read(overrides);
    assert.equal(unverified.state, 'unverified');
    assert.equal(unverified.execution, undefined);
    assert.equal(unverified.liveStatus, undefined);
  }
  f.state.attempts[1].outcome = 'done';
  await writeFile(f.statePath, JSON.stringify(f.state));
  let probes = 0;
  const history = await readProjectView(f.configPath, { readIdentity: async () => { probes++; } });
  assert.equal(history.projects[0].workers[1].state, 'historical');
  assert.equal(probes, 0);
});

test('discovers live Projects from one Supervisor runs directory without Project IDs in configuration', async t => {
  const f = await fixture(t);
  const runsRoot = join(f.root, 'runs');
  const states = new Map();
  for (const name of ['spooky', 'spaceship-titanic', 'legacy']) {
    const directory = join(runsRoot, name, '.pi-supervisor');
    await mkdir(directory, { recursive: true });
    const path = join(directory, 'state.json');
    const state = structuredClone(f.state);
    if (name !== 'legacy') {
      state.attempts[1].execution = { owner_core_id: 'gx10', terminal_address: name === 'spooky' ? 't1' : 't2', holder_instance: 'holder', program_instance: 'program' };
    }
    await writeFile(path, JSON.stringify(state));
    states.set(name, { state, path });
  }
  await symlink(join(runsRoot, 'spaceship-titanic'), join(runsRoot, 'alias'));
  await mkdir(join(runsRoot, 'partial', '.pi-supervisor'), { recursive: true });
  await writeFile(join(runsRoot, 'partial', '.pi-supervisor', 'state.json'), '{');
  await writeFile(f.configPath, JSON.stringify({ schemaVersion: 1, authorityId: 'local', epoch: 'catalog', projectsRoot: runsRoot }));
  let live = true;
  const read = () => readProjectView(f.configPath, { readIdentity: async execution => ({ ...execution, state: live ? 'live' : 'exited' }) });
  const first = await read();
  assert.deepEqual(first.projects.map(project => project.projectId), ['spaceship-titanic', 'spooky']);
  assert.ok(first.projects.every(project => project.workers.length === 1 && project.workers[0].state === 'live' && project.assignments.length === 1));
  const done = states.get('spooky');
  done.state.attempts[1].outcome = 'done';
  await writeFile(done.path, JSON.stringify(done.state));
  assert.deepEqual((await read()).projects.map(project => project.projectId), ['spaceship-titanic']);
  live = false;
  assert.deepEqual((await read()).projects, []);
});

test('an older registry can query the exact remote Worker owner', async t => {
  const f = await fixture(t);
  const execution = { owner_core_id: 'owner-core', terminal_address: 't1b', holder_instance: 'holder', program_instance: 'program' };
  f.state.attempts[1].execution = execution;
  const hcPath = join(f.root, 'hc');
  const stdout = Buffer.from(JSON.stringify({ ...execution, state: 'live', status: 'working' })).toString('base64');
  await writeFile(hcPath, `#!/bin/sh
printf '%s\\n' '${JSON.stringify({ error: { kind: 'unknown_method', message: 'unknown method' } })}' >&2
exit 1
`, { mode: 0o755 });
  const socketPath = join(f.root, 'registry.sock');
  const server = createServer(socket => {
    socket.once('data', data => {
      const request = JSON.parse(data.toString());
      assert.equal(request.method, 'machine.exec');
      assert.equal(request.params.on, 'owner-core');
      assert.equal(request.params.argv.at(-1), 't1b');
      socket.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { code: 0, stdout } }) + '\n');
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => server.close());
  await writeFile(f.statePath, JSON.stringify(f.state));
  await writeFile(f.configPath, JSON.stringify({ ...f.config, hcPath }));
  const reply = await run(process.execPath, [cli, 'project-view', '--config', f.configPath], {
    env: { HC_SOCKET: socketPath },
  });
  const worker = JSON.parse(reply.stdout).projects[0].workers[1];
  assert.equal(worker.liveStatus, 'working');
  assert.deepEqual(worker.execution, execution);
});

test('projection revisions follow visible changes, and attempt IDs survive an atomic save', async t => {
  const f = await fixture(t);
  const initial = await readProjectView(f.configPath);
  const [workerId] = initial.projects[0].workers.map(worker => worker.workerId);
  async function replace() {
    await writeFile(`${f.statePath}.tmp`, JSON.stringify(f.state));
    await rename(`${f.statePath}.tmp`, f.statePath);
    return readProjectView(f.configPath);
  }
  f.state.goal = 'different unexported goal';
  assert.equal((await replace()).sourceRevision, initial.sourceRevision);
  f.state.tasks[0].status = 'done';
  const settled = await replace();
  assert.notEqual(settled.sourceRevision, initial.sourceRevision);
  assert.equal(settled.projects[0].state, 'complete');
  assert.equal(settled.projects[0].workers[0].workerId, workerId);
  // Even if the Supervisor's short run ID repeats after reset, the new run is separate.
  f.state.createdAt++;
  assert.notEqual((await replace()).projects[0].workers[0].workerId, workerId);
});

test('invalid, missing, and oversized source data never return a partial snapshot', async t => {
  const f = await fixture(t);
  await rename(f.statePath, `${f.statePath}.backup`);
  await assert.rejects(readProjectView(f.configPath), { code: 'PROJECT_VIEW_UNAVAILABLE' });
  await writeFile(f.statePath, `{"secret":"${privateText}",bad JSON`);
  await assert.rejects(run(process.execPath, [cli, 'project-view', '--config', f.configPath]), error => {
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /INVALID_PROJECT_VIEW_FILE/u);
    assert.ok(!error.stderr.includes(privateText));
    return true;
  });
  await truncate(f.statePath, 8 * 1024 * 1024 + 1);
  await assert.rejects(readProjectView(f.configPath), { code: 'INVALID_PROJECT_VIEW_FILE' });
  await writeFile(f.statePath, JSON.stringify({ ...f.state, schema: 2 }));
  await assert.rejects(readProjectView(f.configPath), { code: 'INVALID_PROJECT_VIEW_SCHEMA' });
  f.state.attempts.push(f.state.attempts[0]);
  await writeFile(f.statePath, JSON.stringify(f.state));
  await assert.rejects(readProjectView(f.configPath), { code: 'DUPLICATE_PROJECT_VIEW_ID' });
});

test('a symlink cannot substitute another file or directory for the registered state', async t => {
  const f = await fixture(t);
  const moved = join(f.root, 'outside-state');
  await rename(f.statePath, moved);
  await symlink(moved, f.statePath);
  await assert.rejects(readProjectView(f.configPath), { code: 'INVALID_PROJECT_VIEW_FILE' });
  const separate = join(f.root, 'outside-directory');
  await rename(f.directory, separate);
  await symlink(separate, f.directory, 'dir');
  await assert.rejects(readProjectView(f.configPath), { code: 'INVALID_PROJECT_VIEW_ROOT' });
});
