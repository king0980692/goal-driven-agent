import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { launchSandboxedPi } from './pi-sandbox.mjs';

const { values } = parseArgs({ options: {
  pi: { type: 'string' }, state: { type: 'string' }, broker: { type: 'string' }, rpc: { type: 'boolean' },
  'model-port': { type: 'string' },
} });
const modelPort = values['model-port'];
launchSandboxedPi({
  ...values, modelPort, inMemory: true,
  entry: fileURLToPath(new URL('./pi-workflow-extension.mjs', import.meta.url)),
  ...(modelPort && { provider: 'workflow-model', model: 'codex/gpt-6.2-sol' }),
});
