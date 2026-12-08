import { requireThat } from './contract.mjs';

export const STATUSES = ['pending', 'running', 'done', 'failed'];
// How demanding a task is, from least to most. Each tier has its own worker agent, model and time limit; a failed attempt
// moves the task up one. A task without a tier is DEFAULT_TIER.
export const TIERS = ['lightest', 'light', 'medium', 'tough'];
export const DEFAULT_TIER = 'medium';
// What a task is for, when it is more than ordinary work. baseline: the first complete, end-to-end version of the
// deliverable; until it is accepted, only the tasks it depends on may run.
// experiment: a trial whose result is not known in advance. It is done when it ran as described and committed its
// evidence (experiments/<id>.json), whatever the result; its code reaches the integration branch only when the result
// earns it.
// refactor: work on what already works (restructuring, cleanup, review and hardening, documentation, handover), whose acceptance command may
// already pass before the work is done. Every other task's acceptance command must fail on the integration branch first.
export const KINDS = ['baseline', 'experiment', 'refactor'];
export const OUTCOMES = ['positive', 'negative', 'inconclusive'];
export const evidencePath = id => `experiments/${id}.json`;
const idPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/u;
const list = value => String(value ?? '').split(',').map(item => item.trim()).filter(Boolean);
const oneLine = (value, label, limit) => {
  requireThat(typeof value === 'string' && value.trim() && value.length <= limit && !/[\r\n]/u.test(value),
    'INVALID_PLAN', `${label} must be one non-empty line of at most ${limit} characters`);
  return value.trim();
};

// Normalizes the editable part of a task. Status and attempts belong to the engine.
export function normalizeTask(task) {
  requireThat(task && typeof task === 'object', 'INVALID_PLAN', 'Each task must be an object');
  requireThat(typeof task.id === 'string' && idPattern.test(task.id), 'INVALID_PLAN',
    `Invalid task ID ${JSON.stringify(task.id)}: use letters, digits, dot, dash or underscore`);
  const strings = (value, label) => {
    const items = Array.isArray(value) ? value : list(value);
    requireThat(items.every(item => typeof item === 'string' && /^[^\s,]{1,64}$/u.test(item)), 'INVALID_PLAN',
      `${label} of ${task.id} must be short words without spaces or commas`);
    return [...new Set(items)];
  };
  const description = typeof task.description === 'string' ? task.description.trim() : '';
  requireThat(description.length <= 8000, 'INVALID_PLAN', `Description of ${task.id} is too long`);
  return {
    id: task.id,
    title: oneLine(task.title, `Title of ${task.id}`, 160),
    description,
    depends: strings(task.depends, 'depends'),
    // Tasks whose code must be on the integration branch, not merely finished: an experiment that ended without being
    // merged does not satisfy these.
    ...(strings(task.dependsMerged, 'dependsMerged').length ? { dependsMerged: strings(task.dependsMerged, 'dependsMerged') } : {}),
    needs: strings(task.needs, 'needs').map(item => item.toLowerCase()),
    ...(task.agent ? { agent: oneLine(task.agent, `Agent of ${task.id}`, 64) } : {}),
    ...(task.kind ? { kind: (() => {
      const kind = String(task.kind).trim().toLowerCase();
      requireThat(KINDS.includes(kind), 'INVALID_PLAN', `Kind of ${task.id} must be one of ${KINDS.join(', ')}, or left out`);
      return kind;
    })() } : {}),
    ...(task.tier ? { tier: (() => {
      const tier = String(task.tier).trim().toLowerCase();
      requireThat(TIERS.includes(tier), 'INVALID_PLAN', `Tier of ${task.id} must be one of ${TIERS.join(', ')}`);
      return tier;
    })() } : {}),
    verify: oneLine(task.verify, `Verify command of ${task.id}`, 1000),
  };
}

// The project's objective, when it has one number to improve: a command that prints it, and how results are compared.
// Scores are compared only under the same `protocol`, a name for the data, split, seed and metric the command uses.
export function normalizeObjective(objective) {
  requireThat(objective && typeof objective === 'object' && !Array.isArray(objective), 'INVALID_PLAN', 'The objective must be an object');
  const direction = String(objective.direction ?? '').trim().toLowerCase();
  requireThat(['maximize', 'minimize'].includes(direction), 'INVALID_PLAN', 'The objective\'s direction must be maximize or minimize');
  const amount = (value, label) => {
    const number = Number(value);
    requireThat(Number.isFinite(number) && number >= 0, 'INVALID_PLAN', `The objective's ${label} must be a number of 0 or more`);
    return number;
  };
  const given = value => value !== undefined && value !== null && String(value).trim() !== '';
  return {
    metric: given(objective.metric) ? oneLine(String(objective.metric), 'The objective\'s metric', 64) : 'score',
    direction,
    command: oneLine(objective.command, 'The objective\'s command', 1000),
    protocol: given(objective.protocol) ? oneLine(String(objective.protocol), 'The objective\'s protocol', 200) : 'v1',
    minImprovement: given(objective.minImprovement) ? amount(objective.minImprovement, 'minImprovement') : 0,
    ...(given(objective.regressionTolerance) ? { regressionTolerance: amount(objective.regressionTolerance, 'regressionTolerance') } : {}),
    // The committed file the project hands over (a submission, a report). A merge that changes the score must change it too.
    ...(given(objective.deliverable) ? { deliverable: (() => {
      const path = oneLine(String(objective.deliverable), 'The objective\'s deliverable', 200);
      requireThat(!path.startsWith('/') && !path.split('/').includes('..'), 'INVALID_PLAN', 'The objective\'s deliverable must be a path inside the repository');
      return path;
    })() } : {}),
  };
}

// The project's regression command, when it has a test suite: the engine runs it on every merged result and refuses a
// merge that turns a test it saw passing into a failing one. The command reports each test on a line of its own, as TAP
// ("ok 3 - name", "not ok 4 - name"), as "PASS name" / "FAIL name", or as node --test's default "✔ name" / "✖ name"; its exit code is not used, since a suite that is
// only partly built fails as a whole.
export function normalizeRegression(regression) {
  requireThat(regression && typeof regression === 'object' && !Array.isArray(regression), 'INVALID_PLAN', 'The regression must be an object');
  return { command: oneLine(regression.command, 'The regression command', 1000) };
}

// The tests a regression command reported as passing and as failing. A name reported both ways counts as failing; skipped
// and to-do tests count as neither.
export function testResults(output) {
  const passed = new Set();
  const failed = new Set();
  for (const line of String(output ?? '').split('\n')) {
    const tap = /^\s*(not ok|ok)\b\s*\d*\s*(?:-\s*)?(.*?)\s*$/iu.exec(line);
    const plain = tap ? undefined : /^\s*(PASS|FAIL)(?:\s*[:\-]\s*|\s+)(.+?)\s*$/u.exec(line);
    // node --test's default (spec) reporter: "✔ name (12ms)", "✖ name (3ms)".
    const spec = tap || plain ? undefined : /^\s*(✔|✖)\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/u.exec(line);
    const found = tap ?? plain ?? (spec && [spec[0], spec[1] === '✔' ? 'ok' : 'not ok', spec[2]]);
    if (!found) continue;
    let name = found[2];
    if (/#\s*(SKIP|TODO)\b/iu.test(name)) continue;
    name = name.replace(/\s+#.*$/u, '').trim();
    if (!name) continue;
    (/^(ok|PASS)$/iu.test(found[1]) ? passed : failed).add(name);
  }
  for (const name of failed) passed.delete(name);
  return { passed, failed };
}

export function validateTasks(tasks) {
  requireThat(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 200, 'INVALID_PLAN',
    'A plan needs between 1 and 200 tasks');
  const normalized = tasks.map(normalizeTask);
  const byId = new Map(normalized.map(task => [task.id, task]));
  requireThat(byId.size === normalized.length, 'INVALID_PLAN', 'Task IDs must be unique');
  requireThat(normalized.filter(task => task.kind === 'baseline').length <= 1, 'INVALID_PLAN', 'A plan has at most one baseline task');
  for (const task of normalized) {
    for (const dependency of [...task.depends, ...(task.dependsMerged ?? [])]) {
      requireThat(byId.has(dependency) && dependency !== task.id, 'INVALID_PLAN',
        `${task.id} depends on unknown task ${dependency}`);
    }
  }
  const settled = new Set();
  const visiting = new Set();
  const visit = id => {
    if (settled.has(id)) return;
    requireThat(!visiting.has(id), 'INVALID_PLAN', `Dependency cycle through ${id}`);
    visiting.add(id);
    [...byId.get(id).depends, ...(byId.get(id).dependsMerged ?? [])].forEach(visit);
    visiting.delete(id);
    settled.add(id);
  };
  normalized.forEach(task => visit(task.id));
  return normalized;
}

// plan.md is written in Chinese for the people who read and edit it. The parser also reads the English names that earlier
// versions wrote, so an older plan.md, or one written by hand in English, is still understood.
const STATUS_NAMES = { pending: '待辦', running: '執行中', done: '完成', failed: '失敗' };
const FIELD_NAMES = { status: '狀態', kind: '類型', result: '結果', depends: '依賴', dependsMerged: '需合併', needs: '需要', agent: 'agent', tier: '難度', verify: '驗收', note: '備註' };
const FIELD_KEYS = Object.fromEntries(Object.entries(FIELD_NAMES).flatMap(([key, name]) => [[key, key], [name, key]]));
const STATUS_KEYS = Object.fromEntries(Object.entries(STATUS_NAMES).flatMap(([key, name]) => [[key, key], [name, key]]));
const SECTIONS = { goal: '(?:Goal|目標)', spec: '(?:Spec|規格)', objective: '(?:Objective|指標)', regression: '(?:Regression|回歸)', tasks: '(?:Tasks|任務)' };
const OBJECTIVE_NAMES = { metric: '名稱', direction: '方向', command: '指令', protocol: '協定', minImprovement: '最小改善', regressionTolerance: '容許退步', deliverable: '成果' };
const OBJECTIVE_KEYS = Object.fromEntries(Object.entries(OBJECTIVE_NAMES).flatMap(([key, name]) => [[key, key], [name, key]]));

// Groups tasks into stages by dependency depth: stage 1 needs nothing, stage N waits only for earlier stages. Tasks of one
// stage can run side by side.
export function stagesOf(tasks) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const depth = new Map();
  const depthOf = id => {
    if (!depth.has(id)) depth.set(id, 1 + Math.max(0, ...[...(byId.get(id)?.depends ?? []), ...(byId.get(id)?.dependsMerged ?? [])].filter(dep => byId.has(dep)).map(depthOf)));
    return depth.get(id);
  };
  const stages = [];
  for (const task of tasks) (stages[depthOf(task.id) - 1] ??= []).push(task);
  return stages.filter(Boolean);
}

// One checklist line per stage, ticked when every task in it is done. Written above the goal and recomputed on every
// write; the parser skips it, so ticking a box by hand changes nothing.
function stageLines(tasks) {
  return stagesOf(tasks).map((stage, index) => {
    const done = stage.filter(task => task.status === 'done').length;
    const failed = stage.filter(task => task.status === 'failed').length;
    const what = stage.length === 1 ? `${stage[0].id} ${stage[0].title}` : stage.map(task => task.id).join('、');
    const counts = stage.length > 1 && done < stage.length ? `${done}/${stage.length} 完成` : '';
    const extra = [counts, failed ? `${failed} 失敗` : ''].filter(Boolean).join('，');
    return `[${done === stage.length ? 'x' : ' '}] stage-${index + 1}: ${what}${extra ? `（${extra}）` : ''}`;
  });
}

// `overview` is lines about where the project stands (baseline, scores, budgets), written under the stage checklist as
// "> ..." and, like it, skipped when the file is read back.
export function renderPlan({ goal, spec, tasks, objective, regression, overview = [] }) {
  const field = (key, value) => `- ${FIELD_NAMES[key]}: ${value}`;
  const lines = ['# 計畫', '', ...stageLines(tasks), ...(overview.length ? ['', ...overview.map(line => `> ${line}`)] : []), '', '## 目標', '', goal.trim(), '',
    ...(spec?.trim() ? ['## 規格', '', spec.trim(), ''] : []),
    ...(objective ? ['## 指標', '', ...Object.keys(OBJECTIVE_NAMES).filter(key => objective[key] !== undefined)
      .map(key => `- ${OBJECTIVE_NAMES[key]}: ${['command', 'deliverable'].includes(key) ? `\`${objective[key]}\`` : objective[key]}`), ''] : []),
    ...(regression ? ['## 回歸', '', `- 指令: \`${regression.command}\``, ''] : []),
    '## 任務', ''];
  for (const task of tasks) {
    lines.push(`### ${task.id} — ${task.title}`, '', field('status', STATUS_NAMES[task.status ?? 'pending']));
    if (task.kind) lines.push(field('kind', task.kind));
    // Written by the engine and ignored when read back: how an experiment came out and whether its code was merged.
    if (task.outcome) lines.push(field('result', `${task.outcome}${task.integrated === false ? '（程式未合併）' : '（已合併）'}`));
    if (task.depends.length) lines.push(field('depends', task.depends.join(', ')));
    if (task.dependsMerged?.length) lines.push(field('dependsMerged', task.dependsMerged.join(', ')));
    if (task.needs.length) lines.push(field('needs', task.needs.join(', ')));
    if (task.agent) lines.push(field('agent', task.agent));
    if (task.tier) lines.push(field('tier', task.tier));
    lines.push(field('verify', `\`${task.verify}\``));
    if (task.note) lines.push(field('note', task.note));
    lines.push('');
    if (task.description) lines.push(task.description, '');
  }
  return lines.join('\n');
}

// Reads a plan.md written by renderPlan or edited by hand. Unknown fields are ignored.
export function parsePlan(text) {
  const section = name => new RegExp(`^## ${SECTIONS[name]}[ \\t]*\\n([\\s\\S]*?)(?=^## )`, 'mu').exec(text + '\n## ')?.[1].trim() ?? '';
  const goal = section('goal');
  const spec = section('spec');
  const tasksAt = text.search(new RegExp(`^## ${SECTIONS.tasks}[ \\t]*$`, 'mu'));
  const body = tasksAt < 0 ? '' : text.slice(tasksAt);
  const tasks = [];
  for (const part of body.split(/^### /mu).slice(1)) {
    const [heading, ...rest] = part.split('\n');
    const header = /^(\S+)\s*(?:—|–|-|:)\s*(.+)$/u.exec(heading.trim());
    requireThat(header, 'INVALID_PLAN', `Task heading must look like "### ID — Title": ${heading.trim()}`);
    const fields = {};
    let index = 0;
    while (index < rest.length && rest[index].trim() === '') index++;
    for (; index < rest.length; index++) {
      const found = /^- ([^:：\s]+)\s*[:：]\s*(.*)$/u.exec(rest[index]);
      if (!found) break;
      if (FIELD_KEYS[found[1]]) fields[FIELD_KEYS[found[1]]] = found[2].trim();
    }
    const description = rest.slice(index).join('\n').replace(/^## [\s\S]*$/mu, '').trim();
    tasks.push({
      id: header[1], title: header[2].trim(), description,
      depends: list(fields.depends), needs: list(fields.needs),
      ...(list(fields.dependsMerged).length ? { dependsMerged: list(fields.dependsMerged) } : {}),
      ...(fields.kind ? { kind: fields.kind } : {}),
      ...(fields.agent ? { agent: fields.agent } : {}),
      ...(fields.tier ? { tier: fields.tier } : {}),
      verify: (fields.verify ?? '').replace(/^`([\s\S]*)`$/u, '$1'),
      status: STATUS_KEYS[fields.status] ?? 'pending',
    });
  }
  // The objective section, when the file has one; a file without it leaves the objective as it was.
  let objective;
  const objectiveText = section('objective');
  if (objectiveText) {
    objective = {};
    for (const line of objectiveText.split('\n')) {
      const found = /^- ([^:：\s]+)\s*[:：]\s*(.*)$/u.exec(line);
      if (found && OBJECTIVE_KEYS[found[1]]) objective[OBJECTIVE_KEYS[found[1]]] = found[2].trim().replace(/^`([\s\S]*)`$/u, '$1');
    }
  }
  // The regression section, likewise.
  const regressionText = section('regression');
  const regressionCommand = /^- (?:指令|command)\s*[:：]\s*(.*)$/mu.exec(regressionText)?.[1].trim().replace(/^`([\s\S]*)`$/u, '$1');
  return { goal, spec, tasks, ...(objective ? { objective } : {}), ...(regressionCommand ? { regression: { command: regressionCommand } } : {}) };
}
