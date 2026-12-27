/**
 * The options that keep a git read from running a program the repository's own configuration names.
 *
 * The server reads a repository because its folder is on the screen, not because the user typed a
 * git command, so a program may come from the user's configuration (Git LFS) but not from the
 * repository's (.git/config, config.worktree, what they include, and the same of its submodules).
 * Each such setting is covered on the command line, which git also hands to the submodules it
 * reads, by the user's own value or by one that runs nothing.
 *
 * - git itself says which settings are the repository's (config --show-scope, git 2.26).
 * - A native repository is looked at through its files first: one that has no filter, include, hook,
 *   LFS extension or partial clone in its configuration files and no submodule in its index costs no git process.
 *   WSL files are slow from here, and the resident helper is quick, so git is always asked there.
 * - Nothing is kept between reads: the next one may find another repository in the folder.
 *
 * @req SEC-GIT-003 AC-1
 * @req SEC-GIT-003 AC-4
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GitTarget } from './gitRunner.js';

/** FR-GIT-019 AC-1: an index is listed whole to find its gitlinks; a big repository's list passes the read runner's usual 32 MiB. */
export const INDEX_LIST_MAX = 256 * 1024 * 1024;

export type GuardRead = (target: GitTarget, args: readonly string[], maxBuffer?: number) => Promise<string>;
interface Setting { scope: string; key: string; value: string }
interface Look { config: boolean; links: boolean }

const USER_SCOPES: readonly string[] = ['system', 'global', 'command'];
/** Always answers something: every read sets core.quotepath. */
const PROGRAM_SETTINGS = ['config', '--show-scope', '-z', '--get-regexp', '^(filter|lfs|hook|core|credential|remote)\\.'];
const MAX_SUBMODULE_DEPTH = 16;

const FILTER_PROGRAM = /^filter\..*\.(?:clean|smudge|process)$/s;
/** What git-lfs, a filter of the user's, runs before its own. */
const LFS_EXTENSION = /^lfs\.extension\..*\.(?:clean|smudge)$/is;
const HOOK_COMMAND = /^hook\..*\.command$/s;
const CREDENTIAL_HELPER = /^credential\.(?:.*\.)?helper$/s;
// What git may run to fetch an object that a partial clone lacks.
const FETCH_PROGRAMS = new Map([['core.sshcommand', 'ssh'], ['core.alternaterefscommand', 'true']]);
const REMOTE_PROGRAM = /^remote\..*\.(uploadpack|vcs)$/s;

function parseSettings(out: string): Setting[] {
  const parts = out.split('\0');
  const list: Setting[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const nl = parts[i + 1].indexOf('\n');
    list.push({ scope: parts[i], key: nl < 0 ? parts[i + 1] : parts[i + 1].slice(0, nl), value: nl < 0 ? '' : parts[i + 1].slice(nl + 1) });
  }
  return list;
}

function optionsFor(settings: readonly Setting[]): string[] {
  const user = settings.filter((s) => USER_SCOPES.includes(s.scope));
  const userValue = new Map(user.map((s) => [s.key, s.value]));
  const options: string[] = [];
  const set = (key: string, value: string) => {
    // -c ends the name at the first '=', so git would read another setting.
    if (key.includes('=')) throw new Error('the repository configures a program under a name with "=": ' + key);
    options.push('-c', key + '=' + value);
  };
  const refuse = (transport: string) => set('protocol.' + transport + '.allow', 'never');
  for (const { key, value } of settings.filter((s) => !USER_SCOPES.includes(s.scope))) {
    const program = FETCH_PROGRAMS.get(key);
    const remote = REMOTE_PROGRAM.exec(key);
    if (FILTER_PROGRAM.test(key)) {
      set(key, userValue.get(key) ?? '');
      // A required filter without a command is an error.
      if (!userValue.has(key)) set(key.slice(0, key.lastIndexOf('.')) + '.required', 'false');
    } else if (LFS_EXTENSION.test(key)) {
      // Without a command git-lfs fails; cat changes nothing.
      set(key, userValue.get(key) ?? 'cat');
    } else if (HOOK_COMMAND.test(key)) {
      // Hooks of the configuration (git 2.54): core.hooksPath covers only the files.
      set(key.slice(0, key.lastIndexOf('.')) + '.enabled', 'false');
    } else if (CREDENTIAL_HELPER.test(key)) {
      // An empty helper drops the ones before it; the user's follow again.
      set('credential.helper', '');
      for (const s of user) if (CREDENTIAL_HELPER.test(s.key)) set(s.key, s.value);
    } else if (program) {
      set(key, userValue.get(key) ?? program);
    } else if (key === 'core.gitproxy' || remote) {
      // git keeps the first of these it reads, so a later one cannot replace it: no fetch that would use it.
      for (const transport of remote?.[1] === 'vcs' ? [value] : remote ? ['ssh', 'git', 'file'] : ['git']) refuse(transport);
    }
  }
  return options;
}

const isAbsent = (err: unknown) => ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
async function ifPresent<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; } catch (err) { if (isAbsent(err)) return null; throw err; }
}

/** The git directory a folder's .git leads to, links followed as git does. */
async function gitDirOf(folder: string): Promise<string | null> {
  const dotGit = path.join(folder, '.git');
  const st = await ifPresent(fs.stat(dotGit));
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  const m = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(await fs.readFile(dotGit, 'utf8'));
  if (!m) throw new Error('unreadable .git file');
  return path.resolve(folder, m[1]);
}

/** Tested without backslashes: a quoted name may have any character escaped. */
const MAY_NAME_PROGRAM = /\[\s*(?:filter|include|hook|lfs[\s.]+"?extension)|promisor|partialclone/i;
/** A gitlink's mode as an index entry holds it, and a split index, whose entries are in another file. */
const GITLINK_MODE = Buffer.from([0, 0, 0xe0, 0]);
const SPLIT_INDEX = Buffer.from('link\0\0');

/** What git has to be asked about a native folder. Every folder above it counts, whichever git would take. */
async function look(cwd: string, submodule: boolean, links: boolean): Promise<Look> {
  try {
    const found = await ifPresent(fs.realpath(cwd));
    if (found === null) return { config: false, links: false };
    const gitDirs: string[] = [];
    for (let dir = found; ; dir = path.dirname(dir)) {
      const gitDir = await gitDirOf(dir);
      if (gitDir) gitDirs.push(gitDir);
      if (submodule) break;
      // The folder may be a git directory itself.
      if (await ifPresent(fs.stat(path.join(dir, 'HEAD')))) gitDirs.push(dir);
      if (path.dirname(dir) === dir) break;
    }
    const looks = await Promise.all(gitDirs.map(async (gitDir): Promise<Look> => {
      const common = (await ifPresent(fs.readFile(path.join(gitDir, 'commondir'), 'utf8')))?.replace(/[\r\n]+$/, '');
      const texts = await Promise.all([path.join(path.resolve(gitDir, common ?? '.'), 'config'), path.join(gitDir, 'config.worktree')].map((f) => ifPresent(fs.readFile(f, 'utf8'))));
      const index = links ? await ifPresent(fs.readFile(path.join(gitDir, 'index'))) : null;
      return { config: texts.some((t) => t !== null && MAY_NAME_PROGRAM.test(t.replaceAll('\\', ''))), links: index !== null && (index.includes(GITLINK_MODE) || index.includes(SPLIT_INDEX)) };
    }));
    return { config: looks.some((l) => l.config), links: looks.some((l) => l.links) };
  } catch {
    return { config: true, links };
  }
}

/** The program settings of the repository at the target and, with links, of its submodules. */
async function collect(target: GitTarget, links: boolean, read: GuardRead, depth = 0): Promise<Setting[]> {
  if (depth > MAX_SUBMODULE_DEPTH) throw new Error('submodules are nested too deep');
  const submodule = depth > 0;
  // As git reads a submodule. Without a repository of its own, git would find the parent's.
  const at = submodule ? ['--git-dir=.git'] : [];
  const ask = target.kind === 'native' ? await look(target.cwd, submodule, links) : { config: true, links };
  const settings: Setting[] = [];
  try {
    const toplevel = () => read(target, [...at, 'rev-parse', '--show-toplevel']);
    const [config, index, early] = await Promise.all([
      ask.config ? read(target, [...at, ...PROGRAM_SETTINGS]) : '',
      ask.links ? read(target, [...at, 'ls-files', '--stage', '-z', '--full-name', '--', ':/'], INDEX_LIST_MAX) : '',
      // The look at the files makes a submodule all but certain; inside WSL there was none.
      ask.links && target.kind === 'native' ? toplevel() : '',
    ]);
    settings.push(...parseSettings(config));
    const gitlinks = new Set(index.split('\0').filter((r) => r.startsWith('160000 ')).map((r) => r.slice(r.indexOf('\t') + 1)));
    if (!gitlinks.size) return settings;
    const top = (early || await toplevel()).replace(/\r?\n$/, '');
    for (const rel of gitlinks) settings.push(...await collect({ ...target, cwd: top + '/' + rel }, links, read, depth + 1));
  } catch (err) {
    // No repository here: the read itself says so, and git skips such a submodule.
    const stderr = String((err as { stderr?: unknown }).stderr ?? '');
    if (/not a git repository/i.test(stderr) || (submodule && /cannot change to/i.test(stderr))) return settings;
    throw err;
  }
  return settings;
}

/** The options to put before the subcommand of a read; none for a repository that names no program. */
export async function repoGuardOptions(target: GitTarget, args: readonly string[], read: GuardRead): Promise<string[]> {
  const command = args.find((a) => !a.startsWith('-'));
  if (command === undefined || command === 'config') return [];
  // git starts itself inside the submodules for these.
  const links = command === 'status' || (command === 'diff' && !args.includes('--cached'));
  return optionsFor(await collect(target, links, read));
}
