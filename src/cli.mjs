import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { exportPi } from './legacy.mjs';
import { loadProject, openProjectWriter } from './project-store.mjs';
import { createRuntime } from './runtime.mjs';
import { integer, requireThat } from './contract.mjs';

const manualEvents = new Set(['set_goal', 'set_gate', 'create_task', 'import_legacy', 'approve_dispatch', 'review_delivery']);

async function file(path) {
  requireThat(path, 'INVALID_ARGUMENT', 'A JSON input file is required');
  return JSON.parse(await readFile(path, 'utf8'));
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { directory: { type: 'string' }, project: { type: 'string' }, version: { type: 'string' },
      installation: { type: 'string' } },
  });
  const [command, argument, extra] = positionals;
  if (command === 'export-pi') {
    return exportPi({
      sessionId: argument, directory: extra, installation: values.installation ?? join(homedir(), '.pi/pi-supervisor'),
    });
  }
  const config = { directory: values.directory, projectId: values.project };
  if (command === 'status') return loadProject(config);
  requireThat(['init', 'apply', 'reconcile'].includes(command), 'INVALID_ARGUMENT',
    'Use init <goal.json>, status, apply <event.json>, reconcile, or export-pi <session-id> <board-dir>');
  const writer = openProjectWriter({ ...config, ...(command === 'init' && {
    initialize: { goal: await file(argument), at: Date.now() },
  }) });
  try {
    if (command === 'init') return writer.load(config.projectId);
    if (command === 'reconcile') return await createRuntime({ writer, projectId: config.projectId }).tick();
    requireThat(values.version && /^\d+$/u.test(values.version), 'INVALID_ARGUMENT', 'apply requires --version');
    const version = integer(Number(values.version), 'expected Project version', 1);
    const event = await file(argument);
    requireThat(manualEvents.has(event?.type), 'INVALID_ARGUMENT', 'Unsupported manual event');
    return writer.commit(version, { ...event, at: Date.now() });
  } finally {
    writer.close();
  }
}

try {
  console.log(JSON.stringify(await main(), null, 2));
} catch (error) {
  console.error(`${error.code ?? 'ERROR'}: ${error.message}`);
  process.exitCode = 1;
}
