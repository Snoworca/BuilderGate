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

const CONFIG_FOLDER_SECRET = /^(config\b.*\.json5|master\.key)/i;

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
