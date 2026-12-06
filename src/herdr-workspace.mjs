import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { LOCAL } from './hc.mjs';

const STATUS_LABEL = 'psv-status';
const shq = value => `'${String(value).replaceAll("'", `'\\''`)}'`;
const parse = text => { try { return JSON.parse(text).result; } catch { return undefined; } };
// herdr-native is the presentation server; where it is installed beside an older standalone `herdr`, that `herdr` talks
// to a different socket, so herdr-native is preferred and plain `herdr` is the fallback.
const run = (binary, args) => new Promise(resolve => {
  execFile(binary, args, { timeout: 15_000 }, (error, stdout) => resolve({ missing: error?.code === 'ENOENT', result: error ? undefined : parse(stdout) }));
});
const runHere = async args => {
  const native = await run('herdr-native', args);
  return native.missing ? (await run('herdr', args)).result : native.result;
};
const REMOTE_HERDR = '"$(command -v herdr-native || echo herdr)"';

// Gives every dispatched task its own herdr workspace showing the worker's terminal. They are views only: opening or
// closing one never affects the worker, a machine without a running herdr is skipped, and any failure here is ignored.
//
// Only the worker's machine gets one: the task is opened as a worktree of the project's checkout there, so herdr groups
// all of a project's tasks under one workspace named after the project, whose own pane shows the plan's progress.
// The Supervisor's machine gets none.
export function createWorkspaces({ hc }) {
  // Runs a herdr command on a machine, with that machine's login PATH so herdr and hc are found.
  const herdr = async (machine, args) => {
    if (machine.name === LOCAL) return runHere(args);
    // PATH is set first so the herdr-native lookup sees it, not only the command after it.
    const line = `${machine.path ? `PATH=${shq(machine.path)}; export PATH; ` : ''}${REMOTE_HERDR} ${args.map(shq).join(' ')}`;
    const result = await hc.exec(machine.name, line, { timeoutMs: 20_000 }).catch(() => undefined);
    return result?.code === 0 ? parse(result.stdout) : undefined;
  };
  const attach = async (machine, pane, terminal) => herdr(machine, ['pane', 'run', pane, 'hc', 'attach', terminal]);
  const here = machine => ({ name: machine.name, path: machine.path });

  const openPlain = async (machine, { label, cwd, terminal }) => {
    const created = await herdr(machine, ['workspace', 'create', '--no-focus', '--label', label, ...(cwd ? ['--cwd', cwd] : [])]);
    const pane = created?.root_pane?.pane_id;
    if (!pane) return undefined;
    await attach(machine, pane, terminal);
    return { machine: here(machine), id: created.root_pane.workspace_id };
  };

  // The project's workspace gets a pane of its own, split beside its root shell (which stays free for a person), showing
  // the plan's progress that the Supervisor publishes beside the checkout. The loop replaces the pane's shell, so the pane
  // closes if the loop ever ends; a pane carrying the label is therefore one still showing it, and none is added twice.
  const statusFile = checkout => join(dirname(checkout), 'status.txt');
  const showStatus = async (machine, group, checkout) => {
    const panes = (await herdr(machine, ['pane', 'list', '--workspace', group]))?.panes;
    if (!panes?.length || panes.some(pane => pane.label === STATUS_LABEL)) return;
    const split = await herdr(machine, ['pane', 'split', panes[0].pane_id, '--direction', 'right', '--ratio', '0.45', '--cwd', dirname(checkout)]);
    const pane = split?.pane?.pane_id;
    if (!pane) return;
    await herdr(machine, ['pane', 'rename', pane, STATUS_LABEL]);
    const loop = `while :; do printf '\\033[H\\033[2J'; cat ${shq(statusFile(checkout))} 2>/dev/null || echo 'waiting for the supervisor...'; sleep 2; done`;
    await herdr(machine, ['pane', 'run', pane, `exec sh -c ${shq(loop)}`]);
  };

  // Worker worktrees live at <work>/wt/<name> beside the project's checkout at <work>/repo.
  const openWorktree = async (machine, { project, label, worktree, terminal }) => {
    const checkout = join(dirname(dirname(worktree)), 'repo');
    const opened = await herdr(machine, ['worktree', 'open', '--cwd', checkout, '--path', worktree, '--label', label, '--no-focus']);
    const pane = opened?.root_pane?.pane_id;
    if (!pane) return undefined;
    await attach(machine, pane, terminal);
    // herdr names the project's workspace after the checkout folder, which is always "repo"; give it the project's name.
    const group = (await herdr(machine, ['worktree', 'list', '--cwd', checkout]))?.source?.source_workspace_id;
    if (group) {
      await herdr(machine, ['workspace', 'rename', group, project]);
      await showStatus(machine, group, checkout);
    }
    return { machine: here(machine), id: opened.root_pane.workspace_id, checkout, group };
  };

  return {
    // `terminal` is the address as seen from here, e.g. leon/t7; on the worker's own machine it is just t7.
    async open({ machine, project, label, worktree, terminal }) {
      const local = terminal.replace(/^.*\//u, '');
      const onWorker = await openWorktree(machine, { project, label: `${project}/${label}`, worktree, terminal: machine.name === LOCAL ? terminal : local })
        ?? await openPlain(machine, { label: `${project}/${label}`, cwd: worktree, terminal: machine.name === LOCAL ? terminal : local });
      return [onWorker].filter(Boolean);
    },
    // Writes the plan's progress beside every project checkout that has a workspace open, once per machine.
    async publish(opened = [], text) {
      const targets = new Map(opened.filter(view => view.checkout).map(view => [`${view.machine.name}\n${view.checkout}`, view]));
      for (const { machine, checkout } of targets.values()) {
        const file = statusFile(checkout);
        await hc.exec(machine.name, `printf %s ${shq(text)} > ${shq(file + '.tmp')} && mv ${shq(file + '.tmp')} ${shq(file)}`,
          { timeoutMs: 20_000 }).catch(() => undefined);
      }
    },
    async close(opened = []) {
      for (const { machine, id, checkout, group } of opened) {
        await herdr(machine, ['workspace', 'close', id]);
        if (!group) continue;
        // The project's workspace goes when its last task does. It is always one herdr made for our own checkout.
        const listed = await herdr(machine, ['worktree', 'list', '--cwd', checkout]);
        const busy = (listed?.worktrees ?? []).some(row => row.is_linked_worktree && row.open_workspace_id);
        if (listed && !busy) await herdr(machine, ['workspace', 'close', group]);
      }
    },
  };
}

