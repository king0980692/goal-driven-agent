// Finds the LightPanda browser, downloading it on first use, and starts its CDP server.
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const ASSETS = {
  'darwin-arm64': 'lightpanda-aarch64-macos',
  'darwin-x64': 'lightpanda-x86_64-macos',
  'linux-x64': 'lightpanda-x86_64-linux',
  'linux-arm64': 'lightpanda-aarch64-linux',
};

// $LIGHTPANDA_BIN, then `lightpanda` on PATH, then ~/.cache/lightpanda/lightpanda (downloaded from the nightly release,
// or from $LIGHTPANDA_URL, when missing).
export async function lightpandaBinary(log) {
  if (process.env.LIGHTPANDA_BIN) return process.env.LIGHTPANDA_BIN;
  const onPath = spawnSync('sh', ['-c', 'command -v lightpanda'], { encoding: 'utf8' }).stdout.trim();
  if (onPath) return onPath;
  const cached = join(homedir(), '.cache', 'lightpanda', 'lightpanda');
  if (existsSync(cached)) return cached;
  const asset = ASSETS[`${process.platform}-${process.arch}`];
  const url = process.env.LIGHTPANDA_URL ?? (asset && `https://github.com/lightpanda-io/browser/releases/download/nightly/${asset}`);
  if (!url) throw new Error(`LightPanda has no build for ${process.platform}-${process.arch}; set LIGHTPANDA_BIN`);
  log(`downloading LightPanda from ${url}`);
  const response = await fetch(url);
  if (!response.ok) throw new Error(`downloading ${url} failed: HTTP ${response.status}`);
  mkdirSync(join(homedir(), '.cache', 'lightpanda'), { recursive: true });
  const partial = `${cached}.${process.pid}.part`;
  writeFileSync(partial, Buffer.from(await response.arrayBuffer()));
  chmodSync(partial, 0o755);
  renameSync(partial, cached);
  return cached;
}

// Starts `lightpanda serve` on the port and resolves once its CDP endpoint answers.
export async function startLightpanda(binary, port) {
  const child = spawn(binary, ['serve', '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: 'true' },
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`lightpanda exited with ${child.exitCode}: ${stderr}`);
    try {
      if ((await fetch(`http://127.0.0.1:${port}/json/version`)).ok) return child;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  child.kill('SIGKILL');
  throw new Error(`lightpanda did not answer on port ${port} within 15 s: ${stderr}`);
}
