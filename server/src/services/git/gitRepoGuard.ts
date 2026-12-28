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
 * - A native repository is looked at through its files first: one that has no filter, include, hook or
 *   LFS extension in its configuration files and no submodule in its index costs no git process.
 *   WSL files are slow from here, and the resident helper is quick, so git is always asked there.
 * - The files are only trusted for a repository of the usual shape: where a path in them could lead git
 *   to another place than this, git is asked.
 * - git goes into the submodules only when git itself has listed them and each one's settings are
 *   covered; else it is told not to, so a submodule this misses costs its mark, not a program run.
 * - A name that cannot be passed on exactly ends the read.
 * - Between reads the submodules of an index and the settings are kept, by the content of the files
 *   they come from: the next read may find another repository in the folder. The user's own
 *   configuration is not looked at, so settings are kept a minute at most.
 *
 * @req SEC-GIT-003 AC-1
 * @req SEC-GIT-003 AC-4
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { GitTarget } from './gitRunner.js';

/** FR-GIT-019 AC-1: an index is listed whole to find its gitlinks; a big repository's list passes the read runner's usual 32 MiB. */
export const INDEX_LIST_MAX = 256 * 1024 * 1024;

export type GuardRead = (target: GitTarget, args: readonly string[], maxBuffer?: number) => Promise<string>;
interface Setting { scope: string; key: string; value: string }
interface Look {
  config: boolean;
  links: boolean;
  repo: boolean;
  /** The configuration files of every repository git may take, hashed; null when there are other files to them. */
  configKey: string | null;
  /** The same with everything the submodules are listed from; null when some of it is in another file. */
  key: string | null;
}
const NO_KEYS = { configKey: null, key: null };
interface Listing { links: string[]; top: string }

/**
 * These open no file of the work tree, so they run no filter and no hook: a repository with a filter
 * costs them no further process. What they could run for a fetch is looked up when they may fetch.
 */
const RUN_NOTHING = new Set(['cat-file', 'check-ref-format', 'config', 'diff-tree', 'for-each-ref', 'log', 'ls-files', 'ls-tree', 'merge-base', 'remote', 'rev-list', 'rev-parse', 'show', 'symbolic-ref', 'worktree']);
const USER_SCOPES: readonly string[] = ['system', 'global', 'command'];
/** Always answers something: every read sets core.quotepath. */
const PROGRAM_SETTINGS = ['config', '--show-scope', '-z', '--get-regexp', '^(filter|lfs|hook|core|credential|remote)\\.'];
const MAX_SUBMODULE_DEPTH = 16;
const MAX_KEPT = 256;
const SETTINGS_KEEP_MS = 60_000;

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
    // -c ends the name at the first '=', and U+FFFD stands for bytes that are not UTF-8: git would read another setting.
    if (key.includes('=') || (key + value).includes('\uFFFD')) throw new Error('the repository configures a program under a name that cannot be passed on: ' + key);
    options.push('-c', key + '=' + value);
  };
  const refuse = (transport: string) => set('protocol.' + transport + '.allow', 'never');
  // Submodules often name the same ones.
  const named = new Map(settings.filter((s) => !USER_SCOPES.includes(s.scope)).map((s) => [s.key + '\n' + s.value, s]));
  for (const { key, value } of named.values()) {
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

const onWindows = process.platform === 'win32';
/** Windows drops a dot or a space at the end of a name, and takes these characters for something else than a part of it. */
const NOT_A_WINDOWS_NAME = /[. ]$|[<>:"|?*\\\u0000-\u001f]/;
const areNames = (names: readonly string[], windows: boolean) => names.every((n) => n !== '' && n !== '.' && n !== '..' && !(windows && NOT_A_WINDOWS_NAME.test(n)));

/**
 * Whether a path that the repository's own files hold leads this and git to the same place, whatever links
 * there are: from the top or from folders above, down by names. git is asked about a repository with any other.
 */
function isPlainPath(text: string): boolean {
  const below = text.replace(onWindows ? /^[a-z]:\//i : /^\//, '');
  return areNames((below === text ? text.replace(/^(?:\.\.?(?:\/|$))+/, '') || 'x' : below).split('/'), onWindows);
}

/** The git directory a folder's .git leads to, links followed as git does. */
async function gitDirOf(folder: string): Promise<string | null> {
  const dotGit = path.join(folder, '.git');
  const st = await ifPresent(fs.stat(dotGit));
  if (!st) return null;
  if (st.isDirectory()) return dotGit;
  const m = /^gitdir: ([^\r\n\uFFFD]+)[\r\n]*$/.exec(await fs.readFile(dotGit, 'utf8'));
  if (!m || !isPlainPath(m[1])) throw new Error('a .git file for git to read');
  return path.resolve(folder, m[1]);
}

/** Tested without backslashes: a quoted name may have any character escaped. */
const MAY_NAME_PROGRAM = /\[\s*(?:filter|include|hook|lfs[\s.]+"?extension)/i;
const MAY_FETCH = /promisor|partialclone/i;
const INCLUDES = /\[\s*include/i;
/**
 * What an index that git writes holds when it has submodules: a gitlink's mode, or the extension of a
 * split or a sparse index, whose entries are elsewhere. Only a hint: without it git enters none.
 */
const MAY_HAVE_LINKS = [Buffer.from([0, 0, 0xe0, 0]), Buffer.from('link\0\0'), Buffer.from('sdir\0\0\0\0')];
/**
 * Whether an index holds entries that are elsewhere, so that it does not say all. git reads no size
 * for a sparse index; that of a split one has to be in the file, to the end of its last page.
 */
function isPartial(index: Buffer): boolean {
  if (index.includes('sdir')) return true;
  for (let at = index.indexOf('link'); at >= 0 && at + 8 <= index.length; at = index.indexOf('link', at + 1)) {
    if (index.readUInt32BE(at + 4) <= index.length - at + 0x10000) return true;
  }
  return false;
}

/**
 * What makes git pass over a repository for one further up: no valid HEAD, no objects or no refs. Kept
 * answers hold only while this is the same. null: a HEAD that is a link, which this does not follow.
 */
async function takenBy(gitDir: string, common: string): Promise<unknown[] | null> {
  const head = path.join(gitDir, 'HEAD');
  if ((await ifPresent(fs.lstat(head)))?.isSymbolicLink()) return null;
  const usable = (dir: string) => fs.access(path.join(common, dir), fs.constants.X_OK).then(() => true, () => false);
  return Promise.all([ifPresent(fs.readFile(head, 'utf8')), usable('objects'), usable('refs')]);
}

/** What git has to be asked about a native folder. Every folder above it counts, whichever git would take. */
async function look(cwd: string, submodule: boolean, links: boolean, fetch: boolean): Promise<Look> {
  try {
    // Windows starts git in another folder than the one looked at here when it reads the name otherwise.
    if (!submodule && onWindows && !isPlainPath(cwd.replaceAll('\\', '/').replace(/\/+$/, ''))) throw new Error('a folder for git to find');
    const found = await fs.realpath(cwd).catch((err: NodeJS.ErrnoException) => {
      // Some drives answer another code for a folder that is there.
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return null;
      throw err;
    });
    if (found === null) return { config: false, links: false, repo: false, ...NO_KEYS };
    const gitDirs: string[] = [];
    for (let dir = found; ; dir = path.dirname(dir)) {
      const gitDir = await gitDirOf(dir);
      if (gitDir) gitDirs.push(gitDir);
      if (submodule) break;
      // The folder may be a git directory itself.
      if (await ifPresent(fs.stat(path.join(dir, 'HEAD')))) gitDirs.push(dir);
      if (path.dirname(dir) === dir) break;
    }
    const looks = await Promise.all(gitDirs.map(async (gitDir) => {
      const common = (await ifPresent(fs.readFile(path.join(gitDir, 'commondir'), 'utf8')))?.replace(/[\r\n]+$/, '');
      if (common !== undefined && (common.includes('\uFFFD') || !isPlainPath(common) || path.relative(gitDir, await fs.realpath(gitDir)) !== '')) throw new Error('a commondir for git to read');
      const commonDir = path.resolve(gitDir, common ?? '.');
      const texts = await Promise.all([path.join(commonDir, 'config'), path.join(gitDir, 'config.worktree')].map((f) => ifPresent(fs.readFile(f, 'utf8'))));
      // Every repository has one, so git may well see one that this does not.
      if (texts[0] === null) throw new Error('no configuration');
      const index = links ? await ifPresent(fs.readFile(path.join(gitDir, 'index'))) : null;
      const text = texts.join('\n').replaceAll('\\', '');
      // With another repository around it, git may take either.
      const taken = gitDirs.length > 1 ? await takenBy(gitDir, commonDir) : [];
      return {
        config: MAY_NAME_PROGRAM.test(text) || (fetch && MAY_FETCH.test(text)),
        links: index !== null && MAY_HAVE_LINKS.some((b) => index.includes(b)),
        state: INCLUDES.test(text) || !taken ? null : [gitDir, texts, taken],
        index,
      };
    }));
    const mayHaveLinks = looks.some((l) => l.links);
    const hash = looks.some((l) => !l.state) ? null : createHash('sha256').update(JSON.stringify([found, looks.map((l) => l.state)]));
    const configKey = hash?.copy().digest('hex') ?? null;
    let key: string | null = null;
    if (hash && (submodule || mayHaveLinks) && !looks.some((l) => l.index && isPartial(l.index))) {
      for (const { index } of looks) hash.update((index?.length ?? 'none') + '\0').update(index ?? '');
      key = hash.digest('hex');
    }
    return { config: looks.some((l) => l.config), links: mayHaveLinks, repo: gitDirs.length > 0, configKey, key };
  } catch {
    return { config: true, links, repo: true, ...NO_KEYS };
  }
}

/** The folders of the gitlinks in ls-files --stage output. git takes any mode of that kind for one. */
function gitlinksOf(out: string): string[] {
  const links = out.split('\0').filter((r) => Math.floor(parseInt(r, 8) / 0o10000) % 0o20 === 0o16);
  return [...new Set(links.map((r) => r.slice(r.indexOf('\t') + 1)))];
}

/** No repository there: git skips such a submodule, and the read itself says so of the folder. */
const isNoRepository = (err: unknown) => /not a git repository|cannot change to/i.test(String((err as { stderr?: unknown }).stderr ?? ''));

function keep<T>(kept: Map<string, T>, key: string, value: T): void {
  kept.delete(key);
  if (kept.size >= MAX_KEPT) kept.delete(kept.keys().next().value!);
  kept.set(key, value);
}

const keptSettings = new Map<string, { at: number; settings: Setting[] }>();

/** The program settings git reads there. */
async function programSettings(target: GitTarget, submodule: boolean, read: GuardRead, key: string | null): Promise<Setting[]> {
  const kept = key === null ? undefined : keptSettings.get(key);
  if (kept && Date.now() - kept.at < SETTINGS_KEEP_MS) return kept.settings;
  const settings = parseSettings(await read(target, [...(submodule ? ['--git-dir=.git'] : []), ...PROGRAM_SETTINGS]));
  // Kept only when git read what was looked at.
  if (key !== null && (await look(target.cwd, submodule, false, false)).configKey === key) keep(keptSettings, key, { at: Date.now(), settings });
  return settings;
}

const listings = new Map<string, Listing>();

/** The submodules in a repository's index as git lists them, and its top folder (left out when there are none). */
async function listSubmodules(target: GitTarget, read: GuardRead, depth: number, key: string | null): Promise<Listing> {
  const kept = key === null ? undefined : listings.get(key);
  if (kept) return kept;
  // As git reads a submodule. Without a repository of its own, git would find the parent's.
  const at = depth ? ['--git-dir=.git'] : [];
  const toplevel = () => read(target, [...at, 'rev-parse', '--show-toplevel']);
  const [index, early] = await Promise.all([
    read(target, [...at, 'ls-files', '--stage', '-z', '--full-name', '--', ':/'], INDEX_LIST_MAX),
    // The look at the files makes a submodule all but certain; inside WSL there was none.
    !depth && target.kind === 'native' ? toplevel() : '',
  ]);
  const links = gitlinksOf(index);
  const listing = { links, top: links.length ? (early || await toplevel()).replace(/\n$/, '') : '' };
  // Kept only when git listed what was looked at.
  if (key !== null && (await look(target.cwd, depth > 0, true, false)).key === key) keep(listings, key, listing);
  return listing;
}

/** The settings of every submodule git would start itself in, at any depth; null: it must not. fetch: as for guardedArgs. */
async function submoduleSettings(target: GitTarget, read: GuardRead, key: string | null, fetch: boolean, depth = 0): Promise<Setting[] | null> {
  if (depth > MAX_SUBMODULE_DEPTH) return null;
  const { links, top } = await listSubmodules(target, read, depth, key);
  if (!links.length) return depth ? [] : null;
  const settings: Setting[] = [];
  for (const rel of links) {
    // git goes to any path the index holds, also out of the repository.
    if (!areNames(rel.split('/'), onWindows && target.kind === 'native')) return null;
    const sub = { ...target, cwd: top + '/' + rel };
    // Bytes that are not UTF-8: this would look at another folder than git.
    if (sub.cwd.includes('\uFFFD')) return null;
    const ask = sub.kind === 'native' ? await look(sub.cwd, true, true, fetch) : { config: true, repo: true, ...NO_KEYS };
    if (!ask.repo) continue;
    try {
      const [own, below] = await Promise.all([ask.config ? programSettings(sub, true, read, ask.configKey) : [], submoduleSettings(sub, read, ask.key, fetch, depth + 1)]);
      if (!below) return null;
      settings.push(...own, ...below);
    } catch (err) {
      if (!isNoRepository(err)) throw err;
    }
  }
  return settings;
}

const IGNORE = '--ignore-submodules';

/** The arguments of a read with the options that keep it from running a program. fetch: it may fetch what a partial clone lacks. */
export async function guardedArgs(target: GitTarget, args: readonly string[], read: GuardRead, fetch = false): Promise<string[]> {
  const at = args.findIndex((a) => !a.startsWith('-'));
  const command = args[at];
  if (command === undefined || (RUN_NOTHING.has(command) && !fetch)) return [...args];
  // git starts itself inside the submodules for these.
  const enters = (command === 'status' || (command === 'diff' && !args.includes('--cached'))) && !args.includes(IGNORE + '=all');
  const ask = target.kind === 'native' ? await look(target.cwd, false, enters, fetch) : { config: true, links: enters, ...NO_KEYS };
  const [own, below] = await Promise.all([
    ask.config ? programSettings(target, false, read, ask.configKey) : [],
    ask.links ? submoduleSettings(target, read, ask.key, fetch).catch((err) => { if (isNoRepository(err)) return null; throw err; }) : null,
  ]);
  let options = optionsFor(own);
  let enter = below !== null;
  // A submodule with a name that cannot be passed on is not entered; the repository itself still shows.
  if (below) try { options = optionsFor([...own, ...below]); } catch { enter = false; }
  if (!enters || enter) return [...options, ...args];
  const paths = args.indexOf('--');
  const end = paths < 0 ? args.length : paths;
  return [...options, ...args.slice(0, end).filter((a) => !a.startsWith(IGNORE)), IGNORE + '=dirty', ...args.slice(end)];
}
