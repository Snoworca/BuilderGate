// FR-SBOARD-017: which git repository a folder belongs to, read from the git files themselves without a git process.
import fs from 'node:fs/promises';
import path from 'node:path';
import { locateGit, readTrimmed, type GitLocation, type WorktreePathMapper } from '../worktreeRoots.js';

export interface FoundRepository {
  /** The same for every worktree of the repository and for every spelling of its folder. */
  key: string;
  name: string;
  rootPath: string;
  /** The origin without user, password and token. */
  remoteUrl: string | null;
}

// @req FR-SBOARD-017 AC-5
export function repositoryKey(commonDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform !== 'win32') return commonDir;
  return commonDir.replace(/\//g, '\\')
    .replace(/^\\\\\?\\UNC\\/i, '\\\\')
    .replace(/^\\\\\?\\/, '')
    .replace(/^\\\\wsl\$\\/i, () => '\\\\wsl.localhost\\')
    .toLowerCase();
}

/** The folder of the main worktree, as far as the place of the git directory tells it. */
function mainFolder({ folder, gitDir, commonDir }: GitLocation): string {
  // Also a submodule, whose git directory is inside the one of its parent.
  if (gitDir === commonDir) return folder;
  return path.basename(commonDir).startsWith('.') ? path.dirname(commonDir) : commonDir;
}

// @req FR-SBOARD-017 AC-1 AC-2 AC-4
/** Throws or answers null for a folder without a readable repository. */
export async function readRepository(cwd: string, mapPath?: WorktreePathMapper): Promise<FoundRepository | null> {
  const location = await locateGit(cwd, mapPath);
  if (location === null) return null;
  const commonDir = await fs.realpath(location.commonDir);
  if (await readTrimmed(path.join(commonDir, 'HEAD')) === null) return null;
  const rootPath = await fs.realpath(mainFolder(location));
  return {
    key: repositoryKey(commonDir),
    name: path.basename(rootPath).replace(/(.)\.git$/i, '$1') || rootPath,
    rootPath,
    remoteUrl: originOf(await readTrimmed(path.join(commonDir, 'config')) ?? ''),
  };
}

// @req FR-SBOARD-017 AC-6
/** The first url of the remote "origin" in a git config, as it may be kept. */
export function originOf(config: string): string | null {
  let inOrigin = false;
  for (const line of config.split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) inOrigin = /^\s*\[remote\s+"origin"\]/i.test(line);
    const url = inOrigin ? /^\s*url\s*=\s*(.+)$/i.exec(line) : null;
    if (url) return addressOf(url[1]);
  }
  return null;
}

// @req FR-SBOARD-017 AC-8
/** null for a value that does not end on this line, as with an open quote: the rest may hold the credentials. */
function addressOf(written: string): string | null {
  // A quoted part, an escaped character, any other one, or a # or ; that starts no comment.
  const [value] = /^(?:"(?:\\.|[^"\\])*"|\\.|[^"\\#;]|(?<!\s)[#;])*/.exec(written)!;
  const rest = written.slice(value.length);
  return rest === '' || /^[#;]/.test(rest) ? withoutCredentials(value.replace(/"/g, '').trim()) : null;
}

/** null when it is not certain which part of the address is a credential. */
function withoutCredentials(address: string): string | null {
  const [, scheme = '', rest] = /^([a-z][a-z0-9+.-]*:\/\/)?(.*)$/i.exec(address)!;
  // An @ after the host part means that a password with / ? or # in it was cut there.
  const authority = scheme ? /^[^/?#]*/.exec(rest)![0] : '';
  const [place] = rest.slice(authority.length).split(/[?#]/, 1);
  if (scheme) {
    if (rest.slice(authority.length).includes('@')) return null;
    const host = authority.slice(authority.lastIndexOf('@') + 1);
    return host === '' && scheme !== 'file://' ? null : `${scheme}${host}${place}`;
  }
  // scp form: user@host:path. A helper like ext:: may carry anything.
  if (place.includes('::') || rest.slice(place.length).includes('@')) return null;
  const kept = /^[^@]*@([^@/\\:]+:[^@]*)$/.exec(place)?.[1] ?? place;
  return kept.includes('@') ? null : kept;
}
