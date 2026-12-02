import { readdir, readFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { array, digest, hash, hexDigest, object, originKey, requireThat, same, string } from './contract.mjs';

const separator = '\n\n--- herdr-delivery-v1 ---\n';

export function legacyExport({ harness, sessionId, sourceRef, sourceDigest, rows }) {
  requireThat(['pi', 'dsh'].includes(harness), 'INVALID_INPUT', 'Unknown legacy harness');
  string(sessionId, 'legacy session ID', 256);
  string(sourceRef, 'source ref');
  hexDigest(sourceDigest, 'source digest');
  array(rows, 'legacy rows');
  const taskIds = new Set();
  for (const row of rows) {
    object(row, 'legacy row');
    string(row.id, 'legacy task ID', 256);
    requireThat(!taskIds.has(row.id), 'INVALID_INPUT', 'Duplicate task ID in source export');
    taskIds.add(row.id);
  }
  const data = { schemaVersion: 1, harness, sessionId, sourceRef, sourceDigest, rows };
  return { ...data, exportDigest: digest(data) };
}

async function journalManifest(directory, relative = '') {
  const entries = await readdir(join(directory, relative), { withFileTypes: true });
  const files = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    const name = join(relative, entry.name);
    if (entry.isDirectory()) files.push(...await journalManifest(directory, name));
    else {
      requireThat(entry.isFile(), 'INVALID_INPUT', 'Legacy journal must contain only files and directories');
      files.push({ name, sha256: hash(await readFile(join(directory, name))) });
    }
  }
  return files;
}

export async function exportPi({ sessionId, directory, installation }) {
  string(sessionId, 'Pi session ID', 256);
  requireThat(basename(directory) === hash(sessionId), 'INVALID_INPUT',
    'Pi board directory does not match the hash of the selected session ID');
  async function load(name, subpath) {
    const root = join(installation, 'node_modules', '@earendil-works', name);
    const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    const entry = manifest.exports?.[subpath];
    const modulePath = typeof entry === 'string' ? entry : entry?.import ?? entry?.default;
    requireThat(typeof modulePath === 'string' && modulePath.startsWith('./'), 'PI_INSTALLATION_MISMATCH',
      `Pi installation does not export ${name} ${subpath} as an ES module`);
    return import(pathToFileURL(join(root, modulePath)).href);
  }
  const [{ BACKGROUND_CONTEXT: context }, { createModels }, { createRegistry, defineDoc, Harness },
    { openNodeJsonlStorage }] = await Promise.all([
    load('chord', './context'), load('pi-ai', './models'),
    load('pi-durable', '.'), load('pi-durable', './storage/jsonl/node'),
  ]);
  const sourceRef = join(directory, 'journal');
  const before = await journalManifest(sourceRef);
  const storage = await openNodeJsonlStorage(sourceRef, context, { readOnly: true });
  let harness;
  let rows;
  try {
    harness = await Harness.open(storage, { models: createModels(), registry: createRegistry(), readOnly: true }, context);
    const board = defineDoc({
      kind: 'herdr.supervisor.board', version: 1, scope: 'conversation', history: 'rewindable',
      fork: 'initial', initial: () => ({ tasks: [] }), checkpointWhen: () => false,
    });
    const root = await harness.root(context);
    rows = (await harness.snapshot(board, root.id, context))?.tasks ?? [];
  } finally {
    if (harness) await harness.close(context);
    else await storage.close(context);
  }
  requireThat(same(before, await journalManifest(sourceRef)), 'SOURCE_CHANGED', 'Pi journal changed during export');
  return legacyExport({ harness: 'pi', sessionId, sourceRef, sourceDigest: digest(before), rows });
}

export function exportDsh({ ctx, caller, sourceRef }) {
  requireThat(ctx.agentTeams.isEnabled(caller), 'TEAM_DISABLED', 'The selected DSH Team is disabled');
  const sessionId = ctx.subagents.rootOf(caller).id;
  const rows = JSON.parse(JSON.stringify(ctx.agentTeams.listTasks(caller)));
  return legacyExport({ harness: 'dsh', sessionId, sourceRef, sourceDigest: digest(rows), rows });
}

function deliveryFor(harness, sessionId, row) {
  if (harness === 'pi') return row.delivery;
  requireThat(typeof row.description === 'string', 'INVALID_INPUT', 'Missing DSH task description');
  const parts = row.description.split(separator);
  if (parts.length === 1) return;
  requireThat(parts.length === 2, 'INVALID_INPUT', 'Multiple DSH delivery records');
  const delivery = object(JSON.parse(parts[1]), 'DSH delivery');
  requireThat(delivery.schemaVersion === 1 && delivery.taskId === row.id && delivery.rootSessionId === sessionId &&
    ['dispatching', 'submitted', 'uncertain', 'blocked', 'verified'].includes(delivery.state),
  'INVALID_INPUT', 'DSH delivery identity or state mismatch');
  return delivery;
}

export function importLegacy(state, input) {
  const exported = legacyExport(input);
  requireThat(exported.schemaVersion === input.schemaVersion && exported.exportDigest === input.exportDigest,
    'LEGACY_HASH_MISMATCH', 'Legacy export digest mismatch');
  const { harness, sessionId, sourceRef, sourceDigest, exportDigest, rows } = exported;
  let changed = false;
  for (const row of rows) {
    const origin = { harness, sessionId, taskId: row.id, sourceRef, sourceDigest, exportDigest, rowDigest: digest(row) };
    const key = originKey(origin);
    const past = state.tasks.find(task => task.origin && originKey(task.origin) === key);
    if (past) {
      requireThat(past.origin.rowDigest === origin.rowDigest, 'LEGACY_CONFLICT',
        `Legacy task ${row.id} changed since import`);
      continue;
    }
    const id = 'legacy-' + hash(key);
    requireThat(!state.tasks.some(task => task.id === id), 'LEGACY_CONFLICT', 'Legacy task ID collision');
    const delivery = deliveryFor(harness, sessionId, row);
    const task = {
      id, origin, legacyRow: row, goalVersion: state.goal.version, dependencies: [],
      title: row.title ?? row.subject ?? row.id, state: 'pending',
    };
    if (delivery) {
      object(delivery, 'legacy delivery');
      string(delivery.id, 'legacy command ID', 256);
      string(delivery.marker, 'legacy marker', 2048);
      task.delivery = {
        id: delivery.id, commandId: delivery.id, marker: delivery.marker, receipts: [],
        expectedTarget: delivery.target ?? null, receiverAuthority: null, legacy: true, nextCheckAt: null,
      };
      const closed = harness === 'pi'
        ? row.state === 'closed' && ['verified', 'blocked'].includes(row.resolution?.disposition) &&
          typeof row.resolution.evidence === 'string' && row.resolution.evidence.trim()
        : row.status === 'completed' && delivery.state === 'verified' && delivery.evidence?.marker === delivery.marker &&
          typeof delivery.evidence.artifact === 'string' && delivery.evidence.artifact.trim();
      task.state = closed ? 'closed' : 'uncertain';
      if (closed) task.legacyResolution = row.resolution ?? delivery.evidence;
    } else if (['dispatching', 'submitted', 'uncertain', 'blocked', 'closed'].includes(row.state)) {
      // Preserve a broken Pi record for adjudication, including an unknown target.
      task.state = 'uncertain';
      task.delivery = { legacy: true, receipts: [], nextCheckAt: null };
    } else if (['completed', 'deleted'].includes(row.status)) {
      task.state = 'closed';
    }
    state.tasks.push(task);
    changed = true;
  }
  return changed;
}
