#!/usr/bin/env node
// Runs the acceptance tests against this repository's app: ./setup.sh (if any), then ./serve.sh and, for e2e tests, a
// LightPanda browser, all on free ports; then node:test, a per-requirement summary, and an exit code that is 0 only when
// every selected test passed. See PRD.md §5.
//
//   node acceptance/run.mjs [file ...] [--grep PATTERN] [--report FILE] [--trace]
//
// A file is a path under acceptance/ without .test.mjs (e.g. api/cart, or a folder such as e2e).
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lightpandaBinary, startLightpanda } from './lib/lightpanda.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = dirname(here);
const LAYERS = ['contract', 'api', 'e2e'];
const log = message => process.stderr.write(`[acceptance] ${message}\n`);

// ---- arguments
const args = process.argv.slice(2);
const option = name => {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const [, value] = args.splice(index, 2);
  if (value === undefined) usage(`${name} needs a value`);
  return value;
};
function usage(problem) {
  process.stderr.write(`${problem}\nusage: node acceptance/run.mjs [file ...] [--grep PATTERN] [--report FILE] [--trace]\n`);
  process.exit(2);
}
const grep = option('--grep');
const reportFile = option('--report');
const trace = args.includes('--trace');
const selectors = args.filter(arg => arg !== '--trace');
for (const arg of selectors) if (arg.startsWith('--')) usage(`unknown option ${arg}`);

// ---- which tests
const allFiles = LAYERS.flatMap(layer => existsSync(join(here, layer))
  ? readdirSync(join(here, layer)).filter(name => name.endsWith('.test.mjs')).sort().map(name => `${layer}/${name}`)
  : []);
const files = selectors.length
  ? allFiles.filter(file => selectors.some(selector => {
      const wanted = selector.replace(/^acceptance\//, '').replace(/\.test\.mjs$/, '').replace(/\/$/, '');
      return file.replace(/\.test\.mjs$/, '') === wanted || file.startsWith(`${wanted}/`);
    }))
  : allFiles;
if (!files.length) usage(`no test file matches ${selectors.join(' ')}; files: ${allFiles.map(f => f.replace(/\.test\.mjs$/, '')).join(', ')}`);

// ---- requirements and acceptance criteria from PRD.md
const prd = readFileSync(join(root, 'PRD.md'), 'utf8');
const requirements = [...prd.matchAll(/^### (R-\d+) (.+)$/gm)].map(([, id, title]) => ({ id, title }));
const criteria = [...prd.matchAll(/\*\*(AC-\d+[a-z])\*\*/g)].map(([, id]) => id);
const requirementOf = name => (name.match(/^AC-(\d+)[a-z]/) ? `R-${name.match(/^AC-(\d+)/)[1]}` : null);
const criterionOf = name => name.match(/^(AC-\d+[a-z])\b/)?.[1] ?? null;

if (trace) {
  // Static: which test names (from the source) start with which criterion.
  const covering = new Map(criteria.map(id => [id, []]));
  for (const file of allFiles) {
    const source = readFileSync(join(here, file), 'utf8');
    for (const [, name] of source.matchAll(/test\(\s*[`'"]((AC-\d+[a-z])[^`'"]*)[`'"]/g)) {
      const id = criterionOf(name);
      if (!covering.has(id)) covering.set(id, []);
      covering.get(id).push(`${file.replace(/\.test\.mjs$/, '')}: ${name}`);
    }
  }
  console.log('| Criterion | Tests |\n|---|---|');
  for (const [id, tests] of covering) console.log(`| ${id}${criteria.includes(id) ? '' : ' (not in PRD.md)'} | ${tests.join('<br>') || '**none**'} |`);
  const uncovered = criteria.filter(id => !covering.get(id).length);
  if (uncovered.length) console.log(`\nNot covered: ${uncovered.join(', ')}`);
  process.exit(uncovered.length ? 1 : 0);
}

// ---- start the system under test
const freePort = () => new Promise((resolve, reject) => {
  const server = createServer().listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close(() => resolve(port));
  }).on('error', reject);
});

const work = mkdtempSync(join(tmpdir(), 'shop-acceptance-'));
const children = [];
function stopAll() {
  for (const child of children) {
    try { process.kill(-child.pid, 'SIGTERM'); } catch { try { child.kill('SIGTERM'); } catch {} }
  }
  const deadline = Date.now() + 3000;
  for (const child of children) {
    while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) spawnSync('sleep', ['0.1']);
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}
process.on('SIGINT', () => { stopAll(); process.exit(130); });
process.on('SIGTERM', () => { stopAll(); process.exit(143); });

function fail(message, logFile) {
  log(message);
  if (logFile && existsSync(logFile)) process.stderr.write(`--- last lines of ${logFile}\n${readFileSync(logFile, 'utf8').split('\n').slice(-40).join('\n')}\n`);
  stopAll();
  process.exit(1);
}

// Resolves when url answers 200; rejects with the reason otherwise.
async function waitForHttp(url, child, seconds, what) {
  const end = Date.now() + seconds * 1000;
  while (Date.now() < end) {
    if (child.exitCode !== null) throw new Error(`${what}: ./serve.sh exited with ${child.exitCode} before ${url} answered`);
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(2000) })).ok) return;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 300));
  }
  throw new Error(`${what}: ${url} did not answer with 200 within ${seconds} s of ./serve.sh starting`);
}

if (existsSync(join(root, 'setup.sh'))) {
  log('running ./setup.sh');
  const setup = spawnSync('sh', ['./setup.sh'], { cwd: root, stdio: ['ignore', 2, 2] });
  if (setup.status !== 0) fail(`./setup.sh failed with exit code ${setup.status}`);
}
if (!existsSync(join(root, 'serve.sh'))) fail('there is no ./serve.sh at the repository root (PRD.md §2)');

const apiPort = await freePort();
const webPort = await freePort();
// The backend's DATA_DIR (PRD.md §7 when the PRD has it): empty at the start, kept across restarts within this run.
const dataDir = join(work, 'data');
const serveLog = join(work, 'serve.log');
let serve;
async function startServe() {
  const serveOut = createWriteStream(serveLog, { flags: 'a' });
  await new Promise(resolve => serveOut.on('open', resolve));
  serve = spawn('sh', ['./serve.sh'], {
    cwd: root, detached: true, stdio: ['ignore', serveOut, serveOut],
    env: { ...process.env, API_PORT: String(apiPort), WEB_PORT: String(webPort), DATA_DIR: dataDir },
  });
  children.push(serve);
  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, serve, 60, 'backend');
  await waitForHttp(`http://127.0.0.1:${webPort}/`, serve, 60, 'frontend');
}
// Stops ./serve.sh with SIGTERM, as an operator would, and starts it again with the same ports and DATA_DIR.
async function restartServe() {
  const old = serve;
  const exited = new Promise(resolve => (old.exitCode !== null || old.signalCode !== null) ? resolve() : old.on('exit', resolve));
  try { process.kill(-old.pid, 'SIGTERM'); } catch { old.kill('SIGTERM'); }
  const stopped = await Promise.race([exited.then(() => true), new Promise(resolve => setTimeout(resolve, 10000, false))]);
  if (!stopped) throw new Error('./serve.sh did not exit within 10 s of SIGTERM');
  // Its children may take a moment to release the ports.
  for (let i = 0; i < 50 && (await fetch(`http://127.0.0.1:${apiPort}/api/health`).then(() => true, () => false)); i++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  children.splice(children.indexOf(old), 1);
  await startServe();
}
log(`./serve.sh with API_PORT=${apiPort} WEB_PORT=${webPort} DATA_DIR=${dataDir} (log: ${serveLog})`);
try {
  await startServe();
} catch (error) {
  fail(error.message, serveLog);
}
// Tests that need a restart (R-13) POST to $SHOP_CONTROL/restart: 204 once ./serve.sh is back, 500 with the reason.
const control = createHttpServer(async (req, res) => {
  if (req.method !== 'POST' || req.url !== '/restart') { res.writeHead(404); res.end(); return; }
  try {
    await restartServe();
    res.writeHead(204); res.end();
  } catch (error) {
    res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(error.message);
  }
});
const controlPort = await freePort();
await new Promise(resolve => control.listen(controlPort, '127.0.0.1', resolve));

const env = { ...process.env, SHOP_API: `http://127.0.0.1:${apiPort}`, SHOP_WEB: `http://127.0.0.1:${webPort}`, SHOP_CONTROL: `http://127.0.0.1:${controlPort}` };
if (files.some(file => file.startsWith('e2e/'))) {
  let binary;
  try {
    binary = await lightpandaBinary(log);
    const cdpPort = await freePort();
    children.push(await startLightpanda(binary, cdpPort));
    env.SHOP_CDP = `http://127.0.0.1:${cdpPort}`;
  } catch (error) {
    fail(`cannot start the LightPanda browser: ${error.message}`);
  }
}

// ---- run the tests
const rawReport = join(work, 'node-test.json');
const testArgs = ['--test', '--test-concurrency=1', '--test-timeout=60000',
  '--test-reporter=spec', '--test-reporter-destination=stdout',
  `--test-reporter=${join(here, 'lib', 'reporter.mjs')}`, `--test-reporter-destination=${rawReport}`,
  ...(grep ? [`--test-name-pattern=${grep}`] : []),
  ...files.map(file => join(here, file))];
const tests = spawn(process.execPath, testArgs, { cwd: root, stdio: ['ignore', 'inherit', 'inherit'], env });
const testExit = await new Promise(resolve => tests.on('exit', code => resolve(code ?? 1)));
control.close();
stopAll();

// ---- summary
let results = [];
try {
  results = JSON.parse(readFileSync(rawReport, 'utf8')).tests;
} catch (error) {
  log(`no test report (${error.message})`);
}
const byRequirement = new Map(requirements.map(r => [r.id, { ...r, passed: 0, failed: 0, failures: [] }]));
for (const result of results) {
  const id = requirementOf(result.name) ?? 'other';
  if (!byRequirement.has(id)) byRequirement.set(id, { id, title: id === 'other' ? 'tests without a criterion (e.g. a file that failed to load)' : '', passed: 0, failed: 0, failures: [] });
  const entry = byRequirement.get(id);
  if (result.status === 'passed') entry.passed++;
  if (result.status === 'failed') {
    entry.failed++;
    entry.failures.push(`${result.file ? `${relative(here, join(root, result.file))}: ` : ''}${result.name}`);
  }
}
const ran = [...byRequirement.values()].filter(entry => entry.passed + entry.failed);
const passed = results.filter(r => r.status === 'passed').length;
const failed = results.filter(r => r.status === 'failed').length;
const ranCriteria = new Set(results.map(r => criterionOf(r.name)).filter(Boolean));
const fullRun = !selectors.length && !grep;
const uncovered = fullRun ? criteria.filter(id => !ranCriteria.has(id)) : [];

console.log('\n=== acceptance summary ===');
for (const entry of ran) {
  const state = entry.failed ? (entry.passed ? 'PARTIAL' : 'FAIL') : 'PASS';
  // Requirement first, so a test-result parser never reads these lines as a test called "R-01 ...".
  console.log(`${entry.id.padEnd(5)} ${state.padEnd(7)} ${entry.title}  (${entry.passed} passed, ${entry.failed} failed)`);
  for (const failure of entry.failures) console.log(`          ✗ ${failure}`);
}
if (uncovered.length) console.log(`criteria without a test that ran: ${uncovered.join(', ')}`);
console.log(`${passed} passed, ${failed} failed${testExit !== 0 && !failed ? ` (node --test exited with ${testExit})` : ''}`);

if (reportFile) {
  writeFileSync(reportFile, JSON.stringify({
    passed, failed, exitCode: testExit,
    selection: { files, grep: grep ?? null },
    requirements: ran.map(({ id, title, passed, failed, failures }) => ({ id, title, status: failed ? (passed ? 'partial' : 'fail') : 'pass', passed, failed, failures })),
    uncoveredCriteria: uncovered,
    tests: results,
  }, null, 2));
  log(`report written to ${reportFile}`);
}
process.exit(testExit === 0 && failed === 0 ? 0 : 1);
