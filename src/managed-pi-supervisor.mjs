import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { identifier, localPath, requireThat } from './contract.mjs';
import { launchSandboxedPi } from './pi-sandbox.mjs';
import { startPiModelProxy } from './pi-model-proxy.mjs';

const { values } = parseArgs({ options: {
  pi: { type: 'string' }, state: { type: 'string' }, entry: { type: 'string' }, broker: { type: 'string' },
  project: { type: 'string' }, 'model-port': { type: 'string' },
  session: { type: 'string' }, resume: { type: 'boolean' }, rpc: { type: 'boolean' },
  'existing-magpie': { type: 'boolean' },
} });
const entry = realpathSync(localPath(values.entry, 'Staged Pi Supervisor entry'));
const broker = localPath(values.broker, 'Project Service socket');
const projectId = identifier(values.project, 'Project ID');
const state = localPath(values.state, 'Pi state directory');
requireThat(!values.resume || !values.session, 'INVALID_INPUT', 'Use either --resume or --session');
requireThat(!values['existing-magpie'] || !values['model-port'], 'INVALID_INPUT', 'Choose one model endpoint');
const modelProxy = values['existing-magpie'] ? await startPiModelProxy(state) : undefined;
try {
  const child = launchSandboxedPi({
    ...values, entry, broker, state, projectId,
    modelPort: modelProxy ? String(modelProxy.port) : values['model-port'],
    ...(modelProxy && { provider: modelProxy.provider, model: modelProxy.model }),
    extraRead: [realpathSync(join(dirname(entry), 'node_modules'))],
  });
  child.once('close', () => modelProxy?.close());
} catch (error) {
  modelProxy?.close();
  throw error;
}
