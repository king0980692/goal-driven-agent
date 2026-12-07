import { requireThat } from './contract.mjs';

export const STATUSES = ['pending', 'running', 'done', 'failed'];
// How demanding a task is, from least to most. Each tier has its own worker agent, model and time limit; a failed attempt
// moves the task up one. A task without a tier is DEFAULT_TIER.
export const TIERS = ['lightest', 'light', 'medium', 'tough'];
export const DEFAULT_TIER = 'medium';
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
    needs: strings(task.needs, 'needs').map(item => item.toLowerCase()),
    ...(task.agent ? { agent: oneLine(task.agent, `Agent of ${task.id}`, 64) } : {}),
    ...(task.tier ? { tier: (() => {
      const tier = String(task.tier).trim().toLowerCase();
      requireThat(TIERS.includes(tier), 'INVALID_PLAN', `Tier of ${task.id} must be one of ${TIERS.join(', ')}`);
      return tier;
    })() } : {}),
    verify: oneLine(task.verify, `Verify command of ${task.id}`, 1000),
  };
}

export function validateTasks(tasks) {
  requireThat(Array.isArray(tasks) && tasks.length > 0 && tasks.length <= 200, 'INVALID_PLAN',
    'A plan needs between 1 and 200 tasks');
  const normalized = tasks.map(normalizeTask);
  const byId = new Map(normalized.map(task => [task.id, task]));
  requireThat(byId.size === normalized.length, 'INVALID_PLAN', 'Task IDs must be unique');
  for (const task of normalized) {
    for (const dependency of task.depends) {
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
    byId.get(id).depends.forEach(visit);
    visiting.delete(id);
    settled.add(id);
  };
  normalized.forEach(task => visit(task.id));
  return normalized;
}

export function renderPlan({ goal, spec, tasks }) {
  const lines = ['# Plan', '', '## Goal', '', goal.trim(), '', ...(spec?.trim() ? ['## Spec', '', spec.trim(), ''] : []), '## Tasks', ''];
  for (const task of tasks) {
    lines.push(`### ${task.id} — ${task.title}`, '', `- status: ${task.status ?? 'pending'}`);
    if (task.depends.length) lines.push(`- depends: ${task.depends.join(', ')}`);
    if (task.needs.length) lines.push(`- needs: ${task.needs.join(', ')}`);
    if (task.agent) lines.push(`- agent: ${task.agent}`);
    if (task.tier) lines.push(`- tier: ${task.tier}`);
    lines.push(`- verify: \`${task.verify}\``);
    if (task.note) lines.push(`- note: ${task.note}`);
    lines.push('');
    if (task.description) lines.push(task.description, '');
  }
  return lines.join('\n');
}

// Reads a plan.md written by renderPlan or edited by hand. Unknown fields are ignored.
export function parsePlan(text) {
  const goalMatch = /^## Goal[ \t]*\n([\s\S]*?)(?=^## )/mu.exec(text + '\n## ');
  const goal = goalMatch ? goalMatch[1].trim() : '';
  const specMatch = /^## Spec[ \t]*\n([\s\S]*?)(?=^## )/mu.exec(text + '\n## ');
  const spec = specMatch ? specMatch[1].trim() : '';
  const tasksAt = text.search(/^## Tasks[ \t]*$/mu);
  const body = tasksAt < 0 ? '' : text.slice(tasksAt);
  const tasks = [];
  for (const section of body.split(/^### /mu).slice(1)) {
    const [heading, ...rest] = section.split('\n');
    const header = /^(\S+)\s*(?:—|–|-|:)\s*(.+)$/u.exec(heading.trim());
    requireThat(header, 'INVALID_PLAN', `Task heading must look like "### ID — Title": ${heading.trim()}`);
    const fields = {};
    let index = 0;
    while (index < rest.length && rest[index].trim() === '') index++;
    for (; index < rest.length; index++) {
      const field = /^- ([a-z]+):\s*(.*)$/u.exec(rest[index]);
      if (!field) break;
      fields[field[1]] = field[2].trim();
    }
    const description = rest.slice(index).join('\n').replace(/^## [\s\S]*$/mu, '').trim();
    tasks.push({
      id: header[1], title: header[2].trim(), description,
      depends: list(fields.depends), needs: list(fields.needs),
      ...(fields.agent ? { agent: fields.agent } : {}),
      ...(fields.tier ? { tier: fields.tier } : {}),
      verify: (fields.verify ?? '').replace(/^`([\s\S]*)`$/u, '$1'),
      status: STATUSES.includes(fields.status) ? fields.status : 'pending',
    });
  }
  return { goal, spec, tasks };
}
