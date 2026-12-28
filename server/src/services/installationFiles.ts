// SEC-BGSTAB-007 AC-6 (#506): the files of this installation that hold or lead to its secrets. A page
// in the HTML view runs scripts nobody reviewed, so the view serves none of these files, whatever
// name or link they are asked for by: entries are compared as the filesystem identifies them.
import fs from 'node:fs/promises';
import path from 'node:path';

export interface InstallationFiles {
  /** Its folder's other config files, backups and master key count too. */
  configPath: string;
  /** Folders that are secret with everything in them. */
  folders: string[];
  files: string[];
}

/** Decides for a path whose links are already followed. */
export type InstallationFileGuard = (realPath: string) => Promise<boolean>;

const CONFIG_FOLDER_SECRET = /^(config.*\.json5|master\.key)/i;

/**
 * The daemon's state file, which holds its shutdown token: where the launcher says it is, and where
 * tools/daemon/runtime-paths.js puts it for a server started without the launcher's variable, in
 * runtime/ under the server's folder (packaged) or beside it (a checkout, the portable build).
 * @req SEC-BGSTAB-007 AC-6
 */
export function daemonStateFiles(launcherStatePath: string | undefined, serverRoot: string): string[] {
  const byLayout = [serverRoot, path.dirname(path.resolve(serverRoot))].map((root) => path.join(root, 'runtime', 'buildergate.daemon.json'));
  return launcherStatePath ? [launcherStatePath, ...byLayout] : byLayout;
}

export function createInstallationFileGuard(installation: InstallationFiles): InstallationFileGuard {
  const configPath = path.resolve(installation.configPath);
  const configFolder = path.dirname(configPath);
  return async (realPath) => {
    const beside = (await fs.readdir(configFolder).catch(() => [])).filter((name) => CONFIG_FOLDER_SECRET.test(name));
    const files = [configPath, `${configPath}.bak`, ...beside.map((name) => path.join(configFolder, name)), ...installation.files];
    if (await isAnyOf([realPath], files)) return true;
    return isAnyOf(ancestorsOf(realPath), installation.folders);
  };
}

function ancestorsOf(file: string): string[] {
  const found: string[] = [];
  for (let folder = file; ; folder = path.dirname(folder)) {
    found.push(folder);
    if (path.dirname(folder) === folder) return found;
  }
}

async function isAnyOf(entries: string[], secrets: string[]): Promise<boolean> {
  const secretIds = new Set((await Promise.all(secrets.map(identitiesOf))).flat());
  return (await Promise.all(entries.map(identitiesOf))).flat().some((id) => secretIds.has(id));
}

/** The device and file number, where the volume has them, and the real path. */
async function identitiesOf(entry: string): Promise<string[]> {
  const [stat, real] = await Promise.all([
    fs.stat(entry, { bigint: true }).catch(() => null),
    fs.realpath(entry).catch(() => path.resolve(entry)),
  ]);
  const byPath = process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
  return stat === null || stat.ino === 0n ? [byPath] : [byPath, `${stat.dev}:${stat.ino}`];
}
