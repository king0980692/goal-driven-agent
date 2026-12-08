import { constants } from 'node:fs';
import { open, opendir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { hash, requireThat } from './contract.mjs';
import { createHc, executionIdentity } from './hc.mjs';

const MAX_STATE_BYTES = 8 * 1024 * 1024;
const MAX_REGISTRATION_BYTES = 16 * 1024;
const MAX_RUNS = 128;
const MAX_LIVE_PROJECTS = 64;
const MAX_CATALOG_BYTES = 1024 * 1024;

async function readJsonFile(path, limit, name) {
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    requireThat(stat.isFile() && stat.size <= limit, 'INVALID_PROJECT_VIEW_FILE', `${name} must be a regular file within its size limit`);
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await file.read(buffer, size, buffer.length - size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    requireThat(size === stat.size, 'INVALID_PROJECT_VIEW_FILE', `${name} changed in place while reading`);
    return { value: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size))), updatedAt: stat.mtime.toISOString() };
  } catch (error) {
    if (error.code === 'INVALID_PROJECT_VIEW_FILE') throw error;
    if (error.code === 'ENOENT') {
      requireThat(false, 'PROJECT_VIEW_UNAVAILABLE', `${name} is unavailable`);
    }
    requireThat(false, 'INVALID_PROJECT_VIEW_FILE', `${name} could not be read as JSON`);
  } finally {
    await file?.close();
  }
}

function displayText(value, fallback) {
  if (typeof value !== 'string') return fallback;
  // Strip terminal controls, unpaired surrogates and directional formatting.
  const text = value.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ').trim();
  return Array.from(text).slice(0, 160).join('') || fallback;
}

function id(value, field) {
  requireThat(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(value),
    'INVALID_PROJECT_VIEW_ID', `Invalid ${field}`);
  return value;
}

function object(value, name) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_PROJECT_VIEW_SCHEMA', `Invalid ${name}`);
  return value;
}

const taskStates = new Map([['pending', 'pending'], ['running', 'working'], ['done', 'done'], ['failed', 'failed']]);

async function projectRoot(path, field) {
  requireThat(typeof path === 'string' && isAbsolute(path), 'INVALID_PROJECT_VIEW_ROOT', `${field} must be an absolute directory`);
  return realpath(path).catch(() => {
    requireThat(false, 'PROJECT_VIEW_UNAVAILABLE', 'Registered Project directory is unavailable');
  });
}

async function readRun(config, root) {
  const projectId = id(config.projectId, 'project ID');
  const supervisorId = id(config.supervisorId, 'Supervisor ID');
  const directory = join(root, '.pi-supervisor');
  const stateDirectory = await realpath(directory).catch(() => {
    requireThat(false, 'PROJECT_VIEW_UNAVAILABLE', 'Supervisor state directory is unavailable');
  });
  requireThat(stateDirectory === directory, 'INVALID_PROJECT_VIEW_ROOT', 'Supervisor state directory must be inside the registered Project');
  const { value, updatedAt } = await readJsonFile(join(directory, 'state.json'), MAX_STATE_BYTES, 'Supervisor state');
  const state = object(value, 'Supervisor state');
  requireThat(state.schema === 1 && Array.isArray(state.tasks) && Array.isArray(state.attempts),
    'INVALID_PROJECT_VIEW_SCHEMA', 'Unsupported Supervisor state schema');
  const runId = id(state.runId, 'run ID');
  requireThat(Number.isSafeInteger(state.createdAt) && state.createdAt >= 0,
    'INVALID_PROJECT_VIEW_SCHEMA', 'Invalid run creation timestamp');

  const tasks = new Map();
  for (const input of state.tasks) {
    const row = object(input, 'task');
    const taskId = id(row.id, 'task ID');
    requireThat(!tasks.has(taskId), 'DUPLICATE_PROJECT_VIEW_ID', 'Duplicate task ID');
    tasks.set(taskId, { taskId, name: displayText(row.title, taskId), state: taskStates.get(row.status) ?? 'unknown' });
  }
  const workers = new Map();
  const liveLookups = [];
  for (const input of state.attempts) {
    const row = object(input, 'attempt');
    const taskId = id(row.taskId, 'attempt task ID');
    requireThat(Number.isSafeInteger(row.number) && row.number > 0, 'INVALID_PROJECT_VIEW_SCHEMA', 'Invalid attempt number');
    const workerId = `attempt.${hash(JSON.stringify([state.createdAt, runId, taskId, row.number]))}`;
    requireThat(!workers.has(workerId), 'DUPLICATE_PROJECT_VIEW_ID', 'Duplicate Worker attempt');
    const outcome = row.outcome;
    const hasRecordedTarget = typeof row.terminal === 'string' && row.terminal.trim()
      && typeof row.machine === 'string' && row.machine.trim();
    const worker = {
      workerId, identityKind: 'attempt', taskId, attemptNumber: row.number,
      name: tasks.get(taskId)?.name ?? taskId,
      machine: displayText(row.machine, null),
      state: outcome !== undefined ? 'historical' : hasRecordedTarget ? 'unverified' : 'unavailable',
      outcome: outcome === 'done' || outcome === 'failed' ? outcome : outcome === undefined ? null : 'unknown',
      session: null,
    };
    workers.set(workerId, worker);
    const execution = executionIdentity(row.execution);
    if (outcome === undefined && execution) liveLookups.push({ worker, execution });
  }

  const taskRows = [...tasks.values()];
  const project = {
    projectId, name: displayText(config.projectName, projectId),
    state: taskRows.length && taskRows.every(task => task.state === 'done') ? 'complete' : state.stopped ? 'stopped' : 'active',
    supervisor: { supervisorId, name: displayText(config.supervisorName, 'Supervisor'), session: null },
    tasks: taskRows, workers: [...workers.values()],
    assignments: [...workers.values()].filter(worker => tasks.has(worker.taskId)).map(worker => ({
      taskId: worker.taskId, workerId: worker.workerId, supervisorId, attemptNumber: worker.attemptNumber,
    })),
  };
  return { project, updatedAt, liveLookups };
}

async function discoverRuns(root) {
  const names = [];
  let entries = 0;
  for await (const entry of await opendir(root)) {
    requireThat(++entries <= MAX_RUNS, 'PROJECT_VIEW_LIMIT', 'Project runs directory exceeds its entry limit');
    if (entry.isDirectory() && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u.test(entry.name)) names.push(entry.name);
  }
  const runs = [];
  let updatedAt = '';
  for (const name of names.sort()) {
    const path = join(root, name);
    try {
      if (await realpath(path) !== path) continue;
      const run = await readRun({ projectId: name, supervisorId: name }, path);
      if (run.updatedAt > updatedAt) updatedAt = run.updatedAt;
      if (run.liveLookups.length) runs.push(run);
    } catch (error) {
      if (!['ENOENT', 'PROJECT_VIEW_UNAVAILABLE', 'INVALID_PROJECT_VIEW_FILE', 'INVALID_PROJECT_VIEW_ROOT',
        'INVALID_PROJECT_VIEW_SCHEMA', 'INVALID_PROJECT_VIEW_ID', 'DUPLICATE_PROJECT_VIEW_ID'].includes(error.code)) throw error;
    }
  }
  return { runs, updatedAt };
}

export async function readProjectView(configPath, { readIdentity } = {}) {
  const { value: rawConfig, updatedAt: configUpdatedAt } = await readJsonFile(configPath, MAX_REGISTRATION_BYTES, 'Project View registration');
  const config = object(rawConfig, 'Project View registration');
  requireThat(config.schemaVersion === 1, 'INVALID_PROJECT_VIEW_SCHEMA', 'Unsupported Project View registration version');
  const authorityId = id(config.authorityId, 'authority ID');
  const epoch = id(config.epoch, 'authority epoch');
  const hcPath = config.hcPath ?? join(homedir(), '.local', 'bin', 'hc');
  requireThat(typeof hcPath === 'string' && isAbsolute(hcPath), 'INVALID_PROJECT_VIEW_ROOT', 'hcPath must be absolute');
  readIdentity ??= createHc({ binary: hcPath }).identity;

  const discovery = config.projectsRoot !== undefined;
  if (discovery) {
    requireThat(config.projectRoot === undefined && config.projectId === undefined, 'INVALID_PROJECT_VIEW_SCHEMA', 'projectsRoot cannot be combined with a single Project registration');
  }
  const catalog = discovery ? await discoverRuns(await projectRoot(config.projectsRoot, 'projectsRoot')) : null;
  const runs = catalog?.runs ?? [await readRun(config, await projectRoot(config.projectRoot, 'projectRoot'))];
  const liveLookups = runs.flatMap(run => run.liveLookups);
  // Share one deadline across the snapshot so an unreachable machine cannot delay the other rows.
  const signal = AbortSignal.timeout(3500);
  const queue = liveLookups.values();
  await Promise.all(Array.from({ length: Math.min(8, liveLookups.length) }, async () => {
    for (const { worker, execution } of queue) {
      const current = await readIdentity(execution, signal).catch(() => undefined);
      const confirmed = executionIdentity(current);
      if (current?.state !== 'live' || !confirmed || Object.keys(execution).some(key => execution[key] !== confirmed[key])) continue;
      worker.state = 'live';
      worker.execution = execution;
      worker.liveStatus = displayText(current.status, null);
    }
  }));

  const projects = runs.map(({ project }) => project).filter(project => !discovery || project.workers.some(worker => worker.state === 'live'));
  if (discovery) {
    for (const project of projects) {
      project.workers = project.workers.filter(worker => worker.state === 'live');
      const taskIds = new Set(project.workers.map(worker => worker.taskId));
      const workerIds = new Set(project.workers.map(worker => worker.workerId));
      project.tasks = project.tasks.filter(task => taskIds.has(task.taskId));
      project.assignments = project.assignments.filter(assignment => workerIds.has(assignment.workerId));
    }
    requireThat(projects.length <= MAX_LIVE_PROJECTS, 'PROJECT_VIEW_LIMIT', 'Too many live Projects');
  }
  const sourceUpdatedAt = catalog ? catalog.updatedAt || configUpdatedAt : runs[0].updatedAt;
  // Schema 1's atomic state file has no monotonic counter. Hash the projection
  // for change detection; a future serving layer owns monotonic revisions.
  const snapshot = { schemaVersion: 1, authorityId, epoch, sourceRevision: hash(JSON.stringify(projects)), observedAt: new Date().toISOString(), sourceUpdatedAt, projects };
  if (discovery) requireThat(Buffer.byteLength(JSON.stringify(snapshot)) <= MAX_CATALOG_BYTES, 'PROJECT_VIEW_LIMIT', 'Project catalog exceeds its size limit');
  return snapshot;
}
