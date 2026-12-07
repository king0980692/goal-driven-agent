import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { LOCAL } from './hc.mjs';

export const KNOWN_AGENTS = ['claude', 'codex', 'pi', 'pi-bolt', 'agy', 'gemini', 'opencode', 'aider', 'amp'];

// Prints key=value lines. Works in sh on Linux and macOS without extra tools.
const probeScript = `
# hc starts programs with the service's short PATH; the user's login shell knows where the agents are installed.
# An interactive login shell is tried first because version managers such as mise, nvm and fnm are usually set up in the
# interactive startup file; the last line is taken because those files may print.
login_path=
for flags in -lic -lc; do
  found=$("\${SHELL:-/bin/sh}" $flags 'printf "\\n%s\\n" "$PATH"' 2>/dev/null </dev/null | tail -n 1)
  case "$found" in /*) login_path=$found; break ;; esac
done
case "$login_path" in /*) PATH=$login_path ;; *) login_path=$PATH ;; esac
os=$(uname -s | tr '[:upper:]' '[:lower:]'); arch=$(uname -m)
cpus=$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 0)
if [ "$os" = darwin ]; then mem=$(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1073741824 ))
else mem=$(awk '/MemTotal/ {printf "%d", $2/1048576}' /proc/meminfo 2>/dev/null || echo 0); fi
gpu=
if command -v nvidia-smi >/dev/null 2>&1; then gpu=$(nvidia-smi --query-gpu=name --format=csv,noheader 2>/dev/null | head -1); fi
agents=
for a in ${KNOWN_AGENTS.join(' ')}; do command -v "$a" >/dev/null 2>&1 && agents="$agents $a"; done
git=no; command -v git >/dev/null 2>&1 && git=yes
tools=
for t in node npm pnpm bun python3 uv cargo go docker make gcc; do command -v "$t" >/dev/null 2>&1 && tools="$tools $t"; done
echo "os=$os"; echo "arch=$arch"; echo "cpus=$cpus"; echo "mem_gb=$mem"; echo "gpu=$gpu"; echo "agents=$agents"; echo "git=$git"; echo "tools=$tools"; echo "path=$login_path"
`.trim();

export function parseProbe(text) {
  const row = Object.fromEntries(text.split('\n').map(line => line.split(/=(.*)/su).slice(0, 2)).filter(pair => pair.length === 2));
  const os = row.os === 'darwin' ? 'macos' : row.os || 'unknown';
  const arch = { arm64: 'aarch64', amd64: 'x86_64' }[row.arch] ?? (row.arch || 'unknown');
  return {
    os, arch, cpus: Number(row.cpus) || 0, memGb: Number(row.mem_gb) || 0, gpu: (row.gpu ?? '').trim(),
    agents: (row.agents ?? '').split(/\s+/u).filter(Boolean), git: row.git === 'yes',
    tools: (row.tools ?? '').split(/\s+/u).filter(Boolean), path: row.path ?? '',
  };
}

async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')); } catch { return fallback; }
}

async function writeJson(path, value) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path + '.tmp', JSON.stringify(value, null, 2), { mode: 0o600 });
  await rename(path + '.tmp', path);
}

export function machineTags(machine) {
  const tags = [machine.os, machine.arch, ...(machine.gpu ? ['gpu'] : []), ...machine.agents, ...(machine.tools ?? []), ...(machine.tags ?? [])];
  return [...new Set(tags.map(tag => tag.toLowerCase()))];
}

export const overridesFile = () => join(homedir(), '.config', 'pi-supervisor', 'machines.json');

// Records what the operator says about a machine: tags, slots, notes, hub, and whether it takes work at all.
// A value of undefined leaves a field as it was; null removes it.
export async function labelMachine(name, patch, path = overridesFile()) {
  const all = await readJson(path, {});
  const entry = { ...all[name] };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete entry[key]; else entry[key] = value;
  }
  all[name] = entry;
  await writeJson(path, all);
  return entry;
}

// Lists this machine plus every machine added to hc, with probed traits and the operator's overrides.
// Overrides file: { "<name>": { "tags": ["frontend"], "notes": "...", "slots": 2, "disabled": false, "hub": "<git URL>" } }
// "hub" is for a machine that reaches the shared repository at a different address than origin, such as the host that stores it.
export async function discoverMachines({ hc, refresh = false, now = Date.now,
  cachePath = join(homedir(), '.local', 'state', 'pi-supervisor', 'machines.json'),
  overridesPath = overridesFile(), maxAgeMs = 24 * 3600_000, localOnly = false }) {
  const cache = await readJson(cachePath, {});
  const overrides = await readJson(overridesPath, {});
  // In local mode only this machine is looked at, and it works even when machines.json sets it aside.
  const known = localOnly ? [{ name: LOCAL }] : [{ name: LOCAL }, ...(await hc.machines()).filter(row => row.name !== LOCAL)];
  const machines = await Promise.all(known.map(async ({ name, target, via }) => {
    const extra = overrides[name] ?? {};
    const base = { name, slots: Number.isInteger(extra.slots) && extra.slots > 0 ? extra.slots : 1,
      ...(extra.notes ? { notes: String(extra.notes) } : {}), ...(typeof extra.hub === 'string' && extra.hub ? { hub: extra.hub } : {}), tags: Array.isArray(extra.tags) ? extra.tags.map(String) : [] };
    if (target && !via) base.target = target;
    if (extra.disabled && !localOnly) return { ...base, usable: false, reason: 'marked as not taking work' };
    // A machine takes work only once the operator has said what it is for.
    if (name !== LOCAL && !base.tags.length && !base.notes) {
      return { ...base, usable: false, reason: `not labelled yet: pi-supervisor machine set ${name} --tags <a,b> --notes "<what it is for>"` };
    }
    let probe = cache[name];
    // A probe taken before the list of known agents changed has not looked for the new ones.
    if (refresh || typeof probe?.path !== 'string' || !Array.isArray(probe.tools) || now() - probe.probedAt > maxAgeMs
      || probe.knownAgents !== KNOWN_AGENTS.join(' ')) {
      try {
        const result = await hc.exec(name, probeScript, { timeoutMs: 45_000 });
        if (result.code !== 0) throw new Error(result.stderr.trim() || `probe exited ${result.code}`);
        probe = { ...parseProbe(result.stdout), probedAt: now(), knownAgents: KNOWN_AGENTS.join(' ') };
        cache[name] = probe;
      } catch (error) {
        return { ...base, usable: false, reason: `unreachable: ${error.message}` };
      }
    }
    const machine = { ...base, ...probe };
    machine.labels = base.tags;
    machine.tags = machineTags(machine);
    if (!machine.git) return { ...machine, usable: false, reason: 'git is not installed' };
    if (!machine.agents.length) return { ...machine, usable: false, reason: 'no known coding agent on PATH' };
    return { ...machine, usable: true };
  }));
  await writeJson(cachePath, cache).catch(() => {});
  return machines;
}
