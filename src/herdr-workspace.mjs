import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { LOCAL } from './hc.mjs';

const shq = value => `'${String(value).replaceAll("'", `'\\''`)}'`;
const parse = text => { try { return JSON.parse(text).result; } catch { return undefined; } };
const runHere = args => new Promise(resolve => {
  execFile('herdr', args, { timeout: 15_000 }, (error, stdout) => resolve(error ? undefined : parse(stdout)));
});

// Gives every dispatched task its own herdr workspace showing the worker's terminal. They are views only: opening or
// closing one never affects the worker, a machine without a running herdr is skipped, and any failure here is ignored.
//
// On the worker's machine the task is opened as a worktree of the project's checkout, so herdr groups all of a
// project's tasks under one workspace named after the project. When the worker runs elsewhere, this machine's herdr
// also gets a plain workspace for it, because the worktree only exists over there.
export function createWorkspaces({ hc }) {
  // Runs a herdr command on a machine, with that machine's login PATH so herdr and hc are found.
  const herdr = async (machine, args) => {
    if (machine.name === LOCAL) return runHere(args);
    const line = `${machine.path ? `PATH=${shq(machine.path)} ` : ''}herdr ${args.map(shq).join(' ')}`;
    const result = await hc.exec(machine.name, line, { timeoutMs: 20_000 }).catch(() => undefined);
    return result?.code === 0 ? parse(result.stdout) : undefined;
  };
  const attach = async (machine, pane, terminal) => herdr(machine, ['pane', 'run', pane, 'hc', 'attach', terminal]);
  const present = async (machine, rootPane, terminal, execution) => {
    if (!execution) return attach(machine, rootPane.pane_id, terminal);
    return herdr(machine, ['pane', 'present-execution', rootPane.workspace_id,
      '--owner-core-id', execution.owner_core_id, '--terminal-address', execution.terminal_address,
      '--holder-instance', execution.holder_instance, '--program-instance', execution.program_instance]);
  };
  const here = machine => ({ name: machine.name, path: machine.path });

  const openPlain = async (machine, { label, cwd, terminal, execution }) => {
    const created = await herdr(machine, ['workspace', 'create', '--no-focus', '--label', label, ...(cwd ? ['--cwd', cwd] : [])]);
    const pane = created?.root_pane?.pane_id;
    if (!pane) return undefined;
    await present(machine, created.root_pane, terminal, execution);
    return { machine: here(machine), id: created.root_pane.workspace_id };
  };

  // Worker worktrees live at <work>/wt/<name> beside the project's checkout at <work>/repo.
  const openWorktree = async (machine, { project, label, worktree, terminal, execution }) => {
    const checkout = join(dirname(dirname(worktree)), 'repo');
    const opened = await herdr(machine, ['worktree', 'open', '--cwd', checkout, '--path', worktree, '--label', label, '--no-focus']);
    const pane = opened?.root_pane?.pane_id;
    if (!pane) return undefined;
    await present(machine, opened.root_pane, terminal, execution);
    // herdr names the project's workspace after the checkout folder, which is always "repo"; give it the project's name.
    const group = (await herdr(machine, ['worktree', 'list', '--cwd', checkout]))?.source?.source_workspace_id;
    if (group) await herdr(machine, ['workspace', 'rename', group, project]);
    return { machine: here(machine), id: opened.root_pane.workspace_id, checkout, group };
  };

  return {
    // `terminal` is the address as seen from here, e.g. leon/t7; on the worker's own machine it is just t7.
    async open({ machine, project, label, worktree, repo, terminal, execution }) {
      const local = terminal.replace(/^.*\//u, '');
      const target = { terminal: machine.name === LOCAL ? terminal : local, execution };
      const onWorker = await openWorktree(machine, { project, label: `${project}/${label}`, worktree, ...target })
        ?? await openPlain(machine, { label: `${project}/${label}`, cwd: worktree, ...target });
      const opened = [onWorker];
      if (machine.name !== LOCAL) {
        opened.push(await openPlain({ name: LOCAL }, { label: `${project}/${label} @ ${machine.name}`, cwd: repo, terminal }));
      }
      return opened.filter(Boolean);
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

