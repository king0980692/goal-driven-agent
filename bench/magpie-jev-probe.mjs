#!/usr/bin/env node
// Checks whether magpie's jev classifier can route requests, using the same magpie gateway and key that pi-bolt uses
// (~/.pi/agent/models.json, provider "magpie"). Run it on a machine with magpie: node magpie-jev-probe.mjs
//
// 1. Lists the gateway's models and asks jev directly (magpie refuses: it only routes).
// 2. Makes a temporary routing group with jev as its classifier: a cheap model for easy turns, a strong one for hard
//    turns, the reasoning effort chosen by jev (effort=auto).
// 3. Sends the group an easy and a hard message and reports which model and effort answered and how long it took.
// 4. Removes the group, whatever happened. The key is never printed.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const GROUP = 'psv-jev-probe';
const CHEAP = process.env.CHEAP ?? 'opencode-go/deepseek-v4.1-flash';
const STRONG = process.env.STRONG ?? 'claude/claude-opus-5-5';
const CLASSIFIER = process.env.CLASSIFIER ?? 'opencode-go/jev-1.14';

const provider = JSON.parse(readFileSync(join(homedir(), '.pi', 'agent', 'models.json'), 'utf8')).providers.magpie;
const base = provider.baseUrl.replace(/\/+$/u, '');
const headers = { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` };
const magpie = (...args) => execFileSync('magpie', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

async function chat(model, text) {
  const started = Date.now();
  const response = await fetch(`${base}/chat/completions`, {
    method: 'POST', headers,
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }], max_tokens: 2000 }),
  });
  const body = await response.text();
  let json; try { json = JSON.parse(body); } catch { /* not JSON */ }
  const routing = Object.fromEntries([...response.headers].filter(([name]) => /magpie|model|route|effort/iu.test(name)));
  return {
    status: response.status, seconds: ((Date.now() - started) / 1000).toFixed(1),
    answeredBy: json?.model, routing,
    reply: (json?.choices?.[0]?.message?.content ?? json?.error?.message ?? body).slice(0, 160).replace(/\s+/gu, ' '),
  };
}

const show = (label, value) => console.log(`\n## ${label}\n${typeof value === 'string' ? value : JSON.stringify(value, null, 2)}`);

const models = await fetch(`${base}/models`, { headers }).then(r => r.json()).catch(error => ({ error: error.message }));
const ids = (models.data ?? []).map(m => m.id);
show('gateway', { base, models: ids.length, jevListed: ids.filter(id => /jev/iu.test(id)), groups: ids.filter(id => id.startsWith('group/')) });
show(`direct call to ${CLASSIFIER}`, await chat(CLASSIFIER, 'Reply with exactly: OK'));

try {
  magpie('group', 'add', GROUP, `models=${CHEAP},${STRONG}`, 'routing=order');
  magpie('group', 'set', GROUP, `classifier=${CLASSIFIER}`, 'effort=auto');
  magpie('group', 'rule', 'add', GROUP, `use=${STRONG}`, 'intent=hard work: designing, debugging, training or tuning models, multi-step changes across files');
  magpie('group', 'rule', 'add', GROUP, `use=${CHEAP}`, 'intent=easy work: a quick question, a rename, a small edit or a configuration change');
  show('group', magpie('group', GROUP));
  const id = `group/${GROUP}`;
  show('easy message', await chat(id, 'Rename the variable `cnt` to `count` in: let cnt = 0; cnt++; Reply with the code only.'));
  show('hard message', await chat(id, 'Design a five-fold stacking ensemble for a three-class authorship task that mixes a char n-gram logistic regression, per-author language models and a fine-tuned transformer; explain how to avoid leakage between levels and how to calibrate the final probabilities. Be brief.'));
} catch (error) {
  show('error', (error.stderr || error.message).toString().slice(0, 600));
} finally {
  try { magpie('group', 'rm', GROUP); console.log(`\nremoved group ${GROUP}`); } catch (error) { console.log(`\ncould not remove group ${GROUP}: ${error.message}`); }
}
