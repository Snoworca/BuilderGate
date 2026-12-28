import { existsSync } from 'node:fs';
import path from 'node:path';

let found: { path: string; file: string } | undefined;

/**
 * The git to start. Given a bare name, Windows takes a git.exe in the folder the program is started in
 * before the one on the PATH, and that folder is the repository; so the PATH is read here.
 * @req SEC-GIT-003 AC-8
 */
export function gitProgram(): string {
  if (process.platform !== 'win32') return 'git';
  const searched = process.env.PATH ?? '';
  if (found?.path === searched) return found.file;
  const folders = searched.split(';').map((entry) => entry.trim().replace(/^"(.*)"$/, '$1')).filter((entry) => /^(?:[a-z]:[\\/]|\\\\)/i.test(entry));
  const file = folders.map((folder) => path.join(folder, 'git.exe')).find((candidate) => existsSync(candidate));
  // Not found: a name that is nowhere, so that the start fails as it does without git. Looked for again next time.
  if (file === undefined) return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'git.exe');
  found = { path: searched, file };
  return file;
}
