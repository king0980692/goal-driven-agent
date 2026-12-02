import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function sourcePath(relative) {
  return fileURLToPath(new URL(relative, import.meta.url));
}

export async function stagePiSupervisor(installation, destination) {
  const source = await realpath(installation);
  // Create a new install directory. The private dependency tree is only linked, never edited.
  await mkdir(destination, { mode: 0o700 });
  const install = await realpath(destination);
  for (const file of ['index.ts', 'board.mjs', 'supervisor.mjs', 'watch.mjs', 'package.json']) {
    await copyFile(join(source, file), join(install, file));
  }
  await symlink(join(source, 'node_modules'), join(install, 'node_modules'), 'dir');
  await writeFile(join(install, 'project-mode.mjs'),
    'export { projectSessionBinding, registerProjectMode } from ' +
    JSON.stringify(sourcePath('./pi-project-mode.mjs')) + ';\n', { flag: 'wx' });
  execFileSync('/usr/bin/patch', ['-p0', '--batch', '--forward', '-i', sourcePath('../integration/pi-supervisor/index.patch')],
    { cwd: install, stdio: 'pipe' });
  return { entry: join(install, 'index.ts') };
}

export async function stageDshSupervisor(installation, destination) {
  const source = await realpath(installation);
  await mkdir(destination, { mode: 0o700 });
  const install = await realpath(destination);
  const teams = join(install, 'teams');
  await mkdir(teams, { mode: 0o700 });
  for (const file of ['plugin.mjs', 'runtime-api.mjs', 'board-bridge.mjs', 'native-transport.mjs',
    'core-transport.mjs', 'core-status.mjs', 'member-policy.mjs']) {
    await copyFile(join(source, 'teams', file), join(teams, file));
  }
  await symlink(join(source, 'runtime'), join(install, 'runtime'), 'dir');
  await writeFile(join(teams, 'project-mode.mjs'),
    'export { registerDshProjectMode } from ' + JSON.stringify(sourcePath('./dsh-project-mode.mjs')) + ';\n', { flag: 'wx' });
  execFileSync('/usr/bin/patch', ['-p0', '--batch', '--forward', '-i', sourcePath('../integration/dsh-supervisor/plugin.patch')],
    { cwd: teams, stdio: 'pipe' });
  return { entry: join(teams, 'plugin.mjs') };
}
