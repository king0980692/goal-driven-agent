import { spawn } from 'node:child_process';
import { mkdir, realpath, symlink, writeFile, lstat } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { identifier, requireThat } from './contract.mjs';
import { startPiModelProxy } from './pi-model-proxy.mjs';

const disabled = [
  'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-fs', 'tool-fs-search', 'tool-working-directory',
  'tool-goal', 'tool-ralph', 'tool-skill', 'tool-todo', 'tool-web', 'tool-workflow', 'tool-plugin-manager',
  'tool-agent-team', 'tool-subagent', 'tool-subagent-control', 'tool-subagent-fork', 'tool-subagent-list-agents',
  'subagent-spawn-in-process', 'subagent-fork-in-process', 'tool-executor-ptc', 'mcp-resources',
  'dsh-tui-auth', 'dsh-tui-webserver', 'session-title-llm', 'session-telemetry-otel', 'working-activity',
];
const literal = value => '(literal ' + JSON.stringify(value) + ')';
const subtree = value => '(subpath ' + JSON.stringify(value) + ')';

export async function launchDshProject({ install, home, entry, socket: socketPath, projectId, session }) {
  requireThat(process.platform === 'darwin', 'UNSUPPORTED_PLATFORM', 'The isolated DSH launcher uses macOS sandbox-exec');
  if (session) identifier(session, 'DSH Session ID', 256);
  const socket = await realpath(socketPath);
  const state = await realpath(home);
  const runtime = await realpath(join(install, 'runtime'));
  const node = await realpath(process.execPath);
  const profileDirectory = join(state, 'profiles', 'dsh-tui');
  await mkdir(profileDirectory, { recursive: true, mode: 0o700 });
  const packages = join(profileDirectory, 'node_modules');
  try { await symlink(join(runtime, 'node_modules'), packages, 'dir'); }
  catch (error) {
    if (error.code !== 'EEXIST' || !(await lstat(packages)).isSymbolicLink() ||
        await realpath(packages) !== join(runtime, 'node_modules')) throw error;
  }
  await writeFile(join(profileDirectory, 'package.json'), JSON.stringify({
    name: 'project-test-dsh-profile', private: true,
    dependencies: { '@deepseek-harness-tui/dsh-tui': '0.20.1' },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-harness-tui/dsh-tui'] } },
  }), { mode: 0o600 });

  const proxy = await startPiModelProxy(state);
  try {
    await writeFile(join(profileDirectory, 'cordis.patch.yml'), JSON.stringify([
      ...disabled.map(id => ({ id, disabled: true })),
      { id: 'agent-team', config: { defaultEnabled: false } },
      { id: 'agent-default-model', config: { provider: proxy.provider, model: proxy.model } },
      { id: 'llm-pi-ai', config: { providers: {
        [proxy.provider]: { apiKeyEnv: 'PROJECT_MODEL_KEY', baseURL: 'http://127.0.0.1:' + proxy.port + '/v1',
          api: 'openai-responses', models: [{ id: proxy.model, contextWindow: proxy.contextWindow, maxTokens: proxy.maxTokens }] },
      } } },
      { id: 'dsh-tui', config: { provider: proxy.provider, model: proxy.model, fullscreen: false } },
      { insert: [{ id: 'project-supervisor', name: entry, config: { projectService: { projectId, socket } } }] },
    ]), { mode: 0o600 });

    const readable = [state, runtime, install, dirname(node), dirname(fileURLToPath(import.meta.url))];
    const profile = [
      '(version 1)', '(allow default)', '(deny process-fork)', '(deny process-exec)',
      '(allow process-exec ' + literal(node) + ')', '(deny network*)',
      '(allow network-outbound (remote unix-socket ' + literal(socket) + ') (remote tcp "localhost:' + proxy.port + '"))',
      '(deny file-read-data ' + subtree(await realpath(userInfo().homedir)) + ')',
      '(allow file-read-data ' + readable.map(subtree).join(' ') + ' ' + literal(socket) + ')',
      '(deny file-write*)',
      '(allow file-write* ' + subtree(state) + ' (literal "/dev/null") (regex #"^/dev/ttys[0-9]+$"))',
    ].join('\n');
    const child = spawn('/usr/bin/sandbox-exec', ['-p', profile, node, join(runtime, 'node_modules', '@deepseek-ai', 'dsh',
      'lib', 'bin.js'), '--profile', 'dsh-tui'], {
      cwd: state, stdio: 'inherit', env: {
        HOME: state, TMPDIR: state, PATH: '/usr/bin:/bin', TERM: process.env.TERM ?? 'dumb',
        DSH_HOME: state, DSH_TUI_BACKEND: 'dsh', DSH_TUI_PRESET: 'standard',
        DSH_TUI_WORKSPACE_TARGET: state, DSH_TUI_UPDATE_ENGINE: '0', DSH_TUI_UPDATE_LAUNCHER: '0',
        PROJECT_MODEL_KEY: proxy.clientKey, ...(session && { DSH_TUI_RESUME_SESSION: session, DSH_TUI_RESUME_BACKEND: 'dsh' }),
      },
    });
    const stop = () => child.kill('SIGTERM');
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    try {
      return await new Promise((resolve, reject) => {
        child.once('exit', code => resolve(code ?? 1));
        child.once('error', reject);
      });
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  } finally {
    proxy.close();
  }
}
