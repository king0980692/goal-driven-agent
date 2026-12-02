import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { identifier, localPath, requireThat } from './contract.mjs';
import { launchSandboxedPi } from './pi-sandbox.mjs';

const { values } = parseArgs({ options: {
  pi: { type: 'string' }, state: { type: 'string' }, entry: { type: 'string' }, broker: { type: 'string' },
  project: { type: 'string' }, 'model-port': { type: 'string' },
  session: { type: 'string' }, resume: { type: 'boolean' }, rpc: { type: 'boolean' },
} });
const entry = realpathSync(localPath(values.entry, 'Staged Pi Supervisor entry'));
const broker = localPath(values.broker, 'Project Service socket');
const projectId = identifier(values.project, 'Project ID');
const state = localPath(values.state, 'Pi state directory');
requireThat(!values.resume || !values.session, 'INVALID_INPUT', 'Use either --resume or --session');
launchSandboxedPi({
  ...values, entry, broker, state, projectId, modelPort: values['model-port'],
  extraRead: [realpathSync(join(dirname(entry), 'node_modules'))],
});
