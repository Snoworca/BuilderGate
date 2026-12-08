/**
 * Branch list, create, switch and delete: the parsers, checks and job steps behind them.
 * GitService runs the commands; the reads for the screen go through the read runner, the checks
 * inside a write job through the writer (REL-GIT-001 AC-6).
 *
 * - The list is one for-each-ref and the worktree list (FR-GIT-015 AC-6).
 * - A new branch name is checked by the server before anything is written (FR-GIT-016 AC-3).
 * - Every write names a branch after --end-of-options and its start point as a sha the server
 *   checked (SEC-GIT-002 AC-1); the only forced command is branch -D after the screen's
 *   confirmation (SEC-GIT-002 AC-2).
 * - A write is judged by HEAD and the refs read again after it, not by git's exit code
 *   (REL-GIT-001 AC-5, FR-GIT-017 AC-11).
 *
 * @req FR-GIT-015 AC-2
 * @req FR-GIT-015 AC-4
 * @req FR-GIT-015 AC-5
 * @req FR-GIT-015 AC-6
 * @req FR-GIT-016 AC-2
 * @req FR-GIT-016 AC-3
 * @req FR-GIT-016 AC-4
 * @req FR-GIT-016 AC-5
 * @req FR-GIT-017 AC-2
 * @req FR-GIT-017 AC-3
 * @req FR-GIT-017 AC-4
 * @req FR-GIT-017 AC-5
 * @req FR-GIT-017 AC-6
 * @req FR-GIT-017 AC-7
 * @req FR-GIT-017 AC-9
 * @req FR-GIT-017 AC-10
 * @req FR-GIT-017 AC-11
 * @req FR-GIT-018 AC-2
 * @req FR-GIT-018 AC-5
 * @req FR-GIT-018 AC-6
 * @req FR-GIT-018 AC-7
 * @req SEC-GIT-002 AC-1
 * @req SEC-GIT-002 AC-2
 * @req SEC-GIT-002 AC-6
 * @req REL-GIT-001 AC-2
 * @req REL-GIT-001 AC-5
 * @req FR-GIT-022 AC-2
 */

import { createHash } from 'node:crypto';
import { LOG_FORMAT, parseLog, type LogCommit } from './gitParsers.js';
import { GitError } from './gitRunner.js';
import type { RefState, WriteGitResult, WriteRunOptions } from './gitWriteJobs.js';

export interface Worktree {
  path: string;
  /** null: no commit yet, or a bare repository. */
  head: string | null;
  /** Full ref name; null when detached or bare. */
  branch: string | null;
  bare: boolean;
  detached: boolean;
}

/** `git worktree list --porcelain` */
export function parseWorktrees(out: string): Worktree[] {
  const list: Worktree[] = [];
  let cur: Worktree | null = null;
  for (const line of out.replace(/\r/g, '').split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice(9), head: null, branch: null, bare: false, detached: false };
      list.push(cur);
    } else if (!cur) {
      continue;
    } else if (line.startsWith('HEAD ')) {
      const sha = line.slice(5).trim();
      cur.head = /^0+$/.test(sha) ? null : sha;
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice(7);
    } else if (line === 'detached') {
      cur.detached = true;
    } else if (line === 'bare') {
      cur.bare = true;
    }
  }
  return list;
}

/** One for-each-ref per list: NUL between fields, a line per ref (a subject has no line break). */
export const BRANCH_FORMAT = [
  '%(refname)', '%(objectname)', '%(HEAD)', '%(upstream)', '%(upstream:track)', '%(symref)', '%(committerdate:raw)', '%(contents:subject)',
].join('%00');

export interface RefRow {
  ref: string;
  sha: string;
  /** HEAD of the worktree the list was read in points to it. */
  head: boolean;
  /** The configured upstream's tracking ref, even when it does not exist. */
  upstream: string;
  track: string;
  symref: string;
  time: number;
  subject: string;
}

export function parseRefRows(out: string): RefRow[] {
  const rows: RefRow[] = [];
  for (const line of out.replace(/\r/g, '').split('\n')) {
    if (!line) continue;
    const [ref = '', sha = '', head = '', upstream = '', track = '', symref = '', date = '', ...subject] = line.split('\0');
    if (!ref || !sha) continue;
    rows.push({ ref, sha, head: head === '*', upstream, track, symref, time: Number(date.split(' ')[0]) || 0, subject: subject.join('\0') });
  }
  return rows;
}

export interface BranchRow { name: string; ref: string; sha: string; subject: string; time: number }
export interface Upstream { ref: string; name: string; gone: boolean; ahead: number; behind: number }
export interface LocalBranch extends BranchRow {
  current: boolean;
  upstream: Upstream | null;
  /** FR-GIT-015 AC-5: the other worktree that has it checked out. */
  worktree: string | null;
}
export interface RemoteBranch extends BranchRow {
  /** FR-GIT-022 AC-2: the local <remote>/HEAD points to it; the screen turns its delete off. */
  remoteDefault?: true;
}
export interface BranchList {
  head: { branch: string | null; detached: boolean; sha: string | null };
  local: LocalBranch[];
  remote: RemoteBranch[];
}

export const shortBranch = (ref: string) => ref.replace(/^refs\/(?:heads|remotes)\//, '');

/** %(upstream:track) with LC_ALL=C: "[ahead 1, behind 2]", "[gone]" or nothing. */
function upstreamOf(row: RefRow): Upstream | null {
  if (!row.upstream) return null;
  const gone = /\bgone\b/.test(row.track);
  const n = (word: string) => Number(new RegExp(word + ' (\\d+)').exec(row.track)?.[1] ?? 0);
  return { ref: row.upstream, name: shortBranch(row.upstream), gone, ahead: gone ? 0 : n('ahead'), behind: gone ? 0 : n('behind') };
}

/** FR-GIT-015 AC-4: <remote>/HEAD is a pointer, not a branch; origin/feature/HEAD is a branch. */
const isRemoteHead = (row: RefRow) => !!row.symref || /^refs\/remotes\/[^/]+\/HEAD$/.test(row.ref);

/** current: the worktree entry of the folder the list was read for. */
export function branchList(rows: readonly RefRow[], worktrees: readonly Worktree[], current: Worktree | null): BranchList {
  const others = new Map<string, string>();
  for (const w of worktrees) if (w !== current && w.branch && !others.has(w.branch)) others.set(w.branch, w.path);
  const row = (r: RefRow): BranchRow => ({ name: shortBranch(r.ref), ref: r.ref, sha: r.sha, subject: r.subject, time: r.time });
  const local = rows.filter((r) => r.ref.startsWith('refs/heads/')).map((r): LocalBranch => ({
    ...row(r),
    current: current ? current.branch === r.ref : r.head,
    upstream: upstreamOf(r),
    worktree: others.get(r.ref) ?? null,
  }));
  const defaults = new Set(rows.filter((r) => r.ref.startsWith('refs/remotes/') && r.symref && r.ref.endsWith('/HEAD')).map((r) => r.symref));
  const remote = rows.filter((r) => r.ref.startsWith('refs/remotes/') && !isRemoteHead(r))
    .map((r): RemoteBranch => (defaults.has(r.ref) ? { ...row(r), remoteDefault: true } : row(r)));
  const headRow = rows.find((r) => r.head && r.ref.startsWith('refs/heads/'));
  const head = current
    ? { branch: current.branch ? shortBranch(current.branch) : null, detached: current.detached, sha: current.head }
    : { branch: headRow ? shortBranch(headRow.ref) : null, detached: false, sha: headRow?.sha ?? null };
  return { head, local, remote };
}

/** FR-GIT-017 AC-3: tracked changes, with the submodule fields; untracked files come from UNTRACKED_ARGS. */
export const STATUS_ARGS: readonly string[] = ['status', '--porcelain=v2', '--branch', '-z', '-uno'];
/** Untracked folders expanded; a nested repository or a linked worktree is one "dir/" entry (left out). */
export const UNTRACKED_ARGS: readonly string[] = ['ls-files', '-o', '--exclude-standard', '-z'];

export interface WorkTreeChanges { staged: number; unstaged: number; untracked: number; conflicted: number; total: number }
export interface WorkTreeState {
  head: { ref: string | null; sha: string | null };
  changes: WorkTreeChanges;
  /** Every path with an uncommitted change (both sides of a rename): what a switch carries. */
  paths: Set<string>;
  /** FR-GIT-017 AC-4: submodules with any change; a stash holds none of it. */
  submodules: string[];
  /** FR-GIT-017 AC-10: submodules not at the commit the parent records. */
  submoduleCommits: string[];
}

export function workTreeState(statusZ: string, untrackedZ: string): WorkTreeState {
  const head: WorkTreeState['head'] = { ref: null, sha: null };
  const changes: WorkTreeChanges = { staged: 0, unstaged: 0, untracked: 0, conflicted: 0, total: 0 };
  const paths = new Set<string>();
  const counted = new Set<string>();
  const submodules: string[] = [];
  const submoduleCommits: string[] = [];
  const records = statusZ.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const r = records[i];
    if (r.startsWith('# branch.oid ')) { const v = r.slice(13); head.sha = v === '(initial)' ? null : v; continue; }
    if (r.startsWith('# branch.head ')) { const v = r.slice(14); head.ref = v === '(detached)' ? null : 'refs/heads/' + v; continue; }
    const type = r[0];
    if (type !== '1' && type !== '2' && type !== 'u') continue;
    const f = r.split(' ');
    const p = f.slice(type === '1' ? 8 : type === '2' ? 9 : 10).join(' ');
    if (type === '2') { paths.add(records[i + 1]); i += 1; }
    paths.add(p);
    counted.add(p);
    if (type === 'u') changes.conflicted += 1;
    else {
      if (f[1][0] !== '.') changes.staged += 1;
      if (f[1][1] !== '.') changes.unstaged += 1;
    }
    if (f[2].startsWith('S')) {
      submodules.push(p);
      if (f[2][1] === 'C') submoduleCommits.push(p);
    }
  }
  for (const p of untrackedZ.split('\0')) {
    if (!p || p.endsWith('/')) continue;
    changes.untracked += 1;
    paths.add(p);
    counted.add(p);
  }
  changes.total = counted.size;
  return { head, changes, paths, submodules, submoduleCommits };
}

/** FR-GIT-017 AC-4, AC-5: the files a refused switch names, tab-indented in every language. */
export function overwriteList(stderr: string): string[] {
  const files = new Set<string>();
  for (const line of stderr.replace(/\r/g, '').split('\n')) if (line.length > 1 && line[0] === '\t') files.add(line.slice(1));
  return [...files];
}

export interface AgentSession { sessionId: string; name: string }
export interface SwitchTarget {
  ref: string;
  sha: string;
  /** The local branch the switch ends on. */
  branch: string;
  /** Its sha when it exists already: where the switch lands (REL-GIT-001 AC-2: part of the token). */
  branchSha: string | null;
  /** FR-GIT-017 AC-2: a remote branch no local branch is named after: one is made to track it. */
  create: boolean;
  /** The upstream of the existing local branch. */
  upstream: string | null;
  /** FR-GIT-017 AC-2: that upstream is not the chosen remote branch. */
  upstreamDiffers: boolean;
  /** FR-GIT-017 AC-9: checked out in another worktree. */
  worktree: string | null;
}
export interface SwitchCheck {
  head: { ref: string | null; sha: string | null };
  target: SwitchTarget | null;
  changes: WorkTreeChanges;
  submodules: string[];
  operation: string | null;
  /** FR-GIT-017 AC-7: HEAD is detached at a commit no branch, remote-tracking ref or tag holds. */
  detachedUnreachable: boolean;
  /** FR-GIT-017 AC-8 */
  agents: AgentSession[];
  /** What the screen saw; a switch runs only while the state still gives the same token (AC-3). */
  token: string;
}

export function switchToken(c: Omit<SwitchCheck, 'token'>): string {
  const t = c.target;
  const state = [
    c.head.ref, c.head.sha, t && [t.ref, t.sha, t.branch, t.branchSha, t.create, t.upstream, t.worktree],
    c.changes, c.submodules, c.operation, c.detachedUnreachable, c.agents.map((a) => a.sessionId).sort(),
  ];
  return createHash('sha1').update(JSON.stringify(state)).digest('hex').slice(0, 20);
}

/**
 * FR-GIT-017 AC-11: reads `git cat-file --batch --filters` output. Its header gives the size before
 * the filters (git 2.45, measured), so the content cannot be counted out: every request is followed
 * by one for an object that does not exist, whose "<sentinel> missing" line ends the content.
 */
export class FilteredBatchReader {
  private pending = Buffer.alloc(0);
  private state: 'header' | 'content' | 'sentinel' = 'header';
  private parts: Buffer[] = [];
  private size = 0;
  /** The last bytes of the content so far, where a delimiter cut by a chunk may begin. */
  private tail = Buffer.alloc(0);
  private readonly sentinelLine: Buffer;
  private readonly delim: Buffer;

  constructor(sentinel: string) {
    this.sentinelLine = Buffer.from(sentinel + ' missing\n');
    this.delim = Buffer.concat([Buffer.from('\n'), this.sentinelLine]);
  }

  /** The content of each object finished in this chunk, in request order; null: no such object. */
  push(chunk: Buffer): Array<Buffer | null> {
    const out: Array<Buffer | null> = [];
    let data = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    this.pending = Buffer.alloc(0);
    while (data.length) {
      if (this.state === 'header') {
        const nl = data.indexOf(10);
        if (nl < 0) { this.pending = Buffer.from(data); break; }
        const line = data.subarray(0, nl).toString('latin1');
        data = data.subarray(nl + 1);
        if (/ (?:missing|ambiguous)$/.test(line)) { out.push(null); this.state = 'sentinel'; continue; }
        this.state = 'content';
        this.parts = [];
        this.size = 0;
        this.tail = Buffer.alloc(0);
      } else if (this.state === 'sentinel') {
        if (data.length < this.sentinelLine.length) { this.pending = Buffer.from(data); break; }
        if (!data.subarray(0, this.sentinelLine.length).equals(this.sentinelLine)) throw new Error('cat-file --batch: unexpected output');
        data = data.subarray(this.sentinelLine.length);
        this.state = 'header';
      } else {
        const window = this.tail.length ? Buffer.concat([this.tail, data]) : data;
        const at = window.indexOf(this.delim);
        if (at < 0) {
          this.parts.push(data);
          this.size += data.length;
          this.tail = Buffer.from(window.subarray(Math.max(0, window.length - (this.delim.length - 1))));
          break;
        }
        // A whole delimiter never fits in the tail, so it ends inside this chunk.
        const end = this.size - this.tail.length + at;
        out.push(Buffer.concat([...this.parts, data]).subarray(0, end));
        data = window.subarray(at + this.delim.length);
        this.state = 'header';
      }
    }
    return out;
  }
}

export interface RawDiffEntry { srcMode: string; dstMode: string; dstSha: string; status: string; path: string }

/** `git diff --raw -z --no-renames --no-abbrev` */
export function parseRawDiff(out: string): RawDiffEntry[] {
  const t = out.split('\0');
  const list: RawDiffEntry[] = [];
  for (let i = 0; i < t.length; i += 1) {
    if (!t[i].startsWith(':')) continue;
    const [srcMode = '', dstMode = '', , dstSha = '', status = ''] = t[i].slice(1).split(' ');
    const two = status[0] === 'R' || status[0] === 'C';
    list.push({ srcMode, dstMode, dstSha, status: status[0] ?? '', path: t[i + (two ? 2 : 1)] ?? '' });
    i += two ? 2 : 1;
  }
  return list;
}

/** A git read: stdout; a failure is a GitError. */
export type GitRead = (args: readonly string[]) => Promise<string>;

/**
 * What the branch checks read. GitService builds it on the read runner for the screen and on the
 * writer inside a job (REL-GIT-001 AC-6).
 */
export interface BranchReads {
  read: GitRead;
  /** FR-GIT-017 AC-6: the operation in progress, from the markers in the git directory. */
  operation(): Promise<string | null>;
  /** FR-GIT-017 AC-8: the sessions working in this worktree that run a coding agent. */
  agents(): Promise<AgentSession[]>;
}

/** A write job's view of its repository: the reads above and the writes. */
export interface BranchJob extends BranchReads {
  /** One write; the caller judges the result (REL-GIT-001 AC-5). A network write has a time limit (REL-GIT-001 AC-4). */
  git(args: readonly string[], opts?: WriteRunOptions): Promise<WriteGitResult>;
  step(name: string): void;
  /** SEC-GIT-002 AC-6: fields of the job's log line. */
  note(fields: Record<string, string | number | null>): void;
  /** FR-GIT-017 AC-4: on the job's status however it ends. */
  keep(fields: Record<string, unknown>): void;
  readRefs(refs?: readonly string[]): Promise<RefState>;
  /** REL-GIT-001 AC-2: STALE when HEAD or a ref is not what the screen saw. */
  assertUnchanged(expected: { head?: string | null; refs?: Record<string, string | null> }): Promise<RefState>;
  /** FR-GIT-017 AC-11: each blob as `git cat-file --filters` gives it for its path, in order (null: not found). */
  filtered(items: ReadonlyArray<{ sha: string; path: string }>, each: (index: number, content: Buffer | null) => Promise<void>): Promise<void>;
  /** A work tree file's bytes (a link: its target); null when there is no file or it cannot be read. */
  workFile(rel: string): Promise<Buffer | null>;
  /** What a work tree path holds: a folder, something else (a file, a link, a file held open) or nothing ("no such file" only). */
  entry(rel: string): Promise<'dir' | 'other' | null>;
  now(): number;
}

/** null when git said no (an exit code); a timeout or a git that cannot run stays an error. */
export const tryRead = (read: GitRead, args: readonly string[]) => read(args).then((s): string | null => s, (err: unknown) => {
  if (err instanceof GitError && err.code === 'GIT_FAILED') return null;
  throw err;
});
/** git's own message, shown as it is (FR-GIT-016 AC-3). */
export const gitMessage = (stderr: string) => stderr.replace(/\r/g, '').trim();
const HEX_NAME = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const REF_ROWS: readonly string[] = ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads', 'refs/remotes'];
const LOCAL_ROWS: readonly string[] = ['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads'];
/** FR-GIT-017 AC-5, AC-10: never over ignored files, never into submodules. */
const SWITCH_OPTIONS: readonly string[] = ['--no-overwrite-ignore', '--no-recurse-submodules'];

/**
 * FR-GIT-016 AC-3: the trimmed name (AC-2), or the reason no branch of that name is made.
 * rows: the local branches as they are now.
 */
export async function checkNewBranchName(read: GitRead, input: string, rows: readonly RefRow[]): Promise<string> {
  const name = input.trim();
  if (!name || name.startsWith('-') || HEX_NAME.test(name)) throw new GitError('BRANCH_NAME_INVALID');
  // A name git expands (@{-1}) comes back different.
  const out = await tryRead(read, ['check-ref-format', '--branch', name]);
  if (out === null || out.replace(/\r?\n$/, '') !== name) throw new GitError('BRANCH_NAME_INVALID');
  const ignoreCase = (await tryRead(read, ['config', '--bool', 'core.ignorecase']))?.trim() === 'true';
  const fold = (s: string) => (ignoreCase ? s.toLowerCase() : s);
  const mine = fold(name);
  for (const r of rows) {
    if (!r.ref.startsWith('refs/heads/')) continue;
    const other = fold(r.ref.slice(11));
    if (other === mine) throw new GitError('BRANCH_EXISTS');
    if (other.startsWith(mine + '/') || mine.startsWith(other + '/')) throw new GitError('BRANCH_NAME_CONFLICT');
  }
  return name;
}

/** SEC-GIT-002 AC-1: the commit a sha names, checked with rev-parse --verify; COMMIT_NOT_FOUND otherwise. */
export async function commitOf(read: GitRead, sha: string): Promise<string> {
  const out = (await tryRead(read, ['rev-parse', '-q', '--verify', sha + '^{commit}']))?.trim();
  if (!out) throw new GitError('COMMIT_NOT_FOUND');
  return out;
}

/** A check with what a job needs besides: the paths a switch carries, the refs read. */
export interface SwitchSnapshot { check: SwitchCheck; state: WorkTreeState; rows: RefRow[] }

/** FR-GIT-017 AC-3: the state a switch to ref (null: to a new branch, FR-GIT-016 AC-4) would run in. */
export async function switchSnapshot(r: BranchReads, ref: string | null): Promise<SwitchSnapshot> {
  const [statusZ, untrackedZ, refsOut, worktreesOut, operation, agents] = await Promise.all([
    r.read(STATUS_ARGS), r.read(UNTRACKED_ARGS), r.read(REF_ROWS),
    ref === null ? '' : r.read(['worktree', 'list', '--porcelain']),
    r.operation(), r.agents(),
  ]);
  const state = workTreeState(statusZ, untrackedZ);
  const rows = parseRefRows(refsOut);
  const target = ref === null ? null : await switchTarget(r, ref, rows, parseWorktrees(worktreesOut), state.head.ref);
  // FR-GIT-017 AC-7: rev-list prints the commit only when no branch, remote-tracking ref or tag has it.
  const detachedUnreachable = !state.head.ref && !!state.head.sha
    && !!(await r.read(['rev-list', '-n', '1', state.head.sha, '--not', '--branches', '--remotes', '--tags', '--'])).trim();
  const check = { head: state.head, target, changes: state.changes, submodules: state.submodules, operation, detachedUnreachable, agents };
  return { check: { ...check, token: switchToken(check) }, state, rows };
}

async function switchTarget(r: BranchReads, ref: string, rows: readonly RefRow[], worktrees: readonly Worktree[], headRef: string | null): Promise<SwitchTarget> {
  const row = rows.find((x) => x.ref === ref);
  if (!row || isRemoteHead(row)) throw new GitError('BRANCH_NOT_FOUND');
  let local = ref;
  if (ref.startsWith('refs/remotes/')) {
    // FR-GIT-017 AC-2: the local name is the remote branch's name without the remote, whose name may hold a slash.
    const rest = ref.slice(13);
    const remotes = (await r.read(['remote'])).replace(/\r/g, '').split('\n').filter((n) => n && rest.startsWith(n + '/'));
    const remote = remotes.sort((a, b) => b.length - a.length)[0] ?? rest.split('/')[0];
    local = 'refs/heads/' + rest.slice(remote.length + 1);
    if (local === 'refs/heads/') throw new GitError('BRANCH_NOT_FOUND');
  }
  const localRow = rows.find((x) => x.ref === local);
  const create = !localRow;
  if (create) await checkNewBranchName(r.read, shortBranch(local), rows);
  const upstream = localRow?.upstream || null;
  return {
    ref, sha: row.sha, branch: shortBranch(local), branchSha: localRow?.sha ?? null, create, upstream,
    upstreamDiffers: local !== ref && !create && upstream !== ref,
    worktree: local === headRef ? null : worktrees.find((w) => w.branch === local)?.path ?? null,
  };
}

export type SwitchMode = 'clean' | 'carry' | 'stash';
/** The answer to the switch check: its token, and what to do with the changes (FR-GIT-017 AC-4). */
export interface SwitchChoice { token: string; mode: SwitchMode }
export interface StashInfo { sha: string; message: string }
export interface SwitchOutcome {
  head: { ref: string | null; sha: string | null };
  /** FR-GIT-017 AC-4: kept, not applied again. */
  stash?: StashInfo;
  /** AC-11: HEAD moved but git failed (a post-checkout hook): git's output. */
  hookError?: string;
  /** AC-11: paths the switch did not change. */
  notUpdated?: string[];
  /** AC-11: the check of the paths could not finish (stopped, or git failed): switched, not checked. */
  unverified?: true;
  /** AC-10: submodules not at the commit the parent records. */
  submodules?: string[];
}

/** FR-GIT-017 AC-3 ~ AC-6, AC-10, AC-11: the blocks, the token, the stash, the switch and what it did. */
async function runSwitch(job: BranchJob, s: SwitchSnapshot, choice: SwitchChoice, args: readonly string[], branchRef: string): Promise<SwitchOutcome> {
  const { check } = s;
  if (check.operation) throw new GitError('OPERATION_IN_PROGRESS', check.operation);
  if (check.changes.conflicted) throw new GitError('CONFLICTED_FILES');
  if (choice.token !== check.token) throw new GitError('STALE');
  const changed = check.changes.total > 0;
  if (choice.mode === 'clean' && changed) throw new GitError('INVALID_INPUT', 'mode');
  let stash: StashInfo | undefined;
  if (choice.mode === 'stash' && changed) {
    if (check.submodules.length) throw new GitError('STASH_SUBMODULES', '', { submodules: check.submodules });
    stash = await stashChanges(job, check.head);
  }
  job.step('switch');
  let res: WriteGitResult;
  try {
    res = await job.git(args);
  } catch (err) {
    // AC-11: a hook can fail on a lock after HEAD moved; HEAD decides, not the failure. On the branch
    // HEAD was on already, HEAD did not move.
    if (!(err instanceof GitError && err.code === 'GIT_LOCKED') || check.head.ref === branchRef || (await job.readRefs()).head.ref !== branchRef) throw err;
    res = { code: 1, stdout: '', stderr: err.detail };
  }
  const after = await job.readRefs();
  const kept = stash ? { stash } : {};
  if (after.head.ref !== branchRef) {
    const files = overwriteList(res.stderr);
    if (files.length) throw new GitError('WOULD_OVERWRITE', '', { files, ...kept });
    throw new GitError('GIT_FAILED', gitMessage(res.stderr), stash ? kept : undefined);
  }
  job.step('verify');
  // The switch is done: a check that cannot finish says so rather than failing the job.
  const notUpdated = await notUpdatedPaths(job, check.head.sha, after.head.sha, choice.mode === 'carry' ? s.state.paths : new Set())
    .catch((): null => null);
  const submodules = workTreeState(await job.read(STATUS_ARGS).catch(() => ''), '').submoduleCommits;
  return {
    head: after.head,
    ...kept,
    ...(res.code !== 0 ? { hookError: gitMessage(res.stderr) } : {}),
    ...(notUpdated === null ? { unverified: true as const } : notUpdated.length ? { notUpdated } : {}),
    ...(submodules.length ? { submodules } : {}),
  };
}

/** FR-GIT-017 AC-4: the switch goes on only after git succeeded, refs/stash moved and no change is left. */
async function stashChanges(job: BranchJob, head: SwitchCheck['head']): Promise<StashInfo> {
  job.step('stash');
  const stashSha = async () => (await tryRead(job.read, ['rev-parse', '-q', '--verify', 'refs/stash']))?.trim() || null;
  const before = await stashSha();
  const from = head.ref ? shortBranch(head.ref) : (head.sha ?? '').slice(0, 12);
  const message = `BuilderGate ${from} ${new Date(job.now()).toISOString()}`;
  let made: StashInfo | null = null;
  let res: WriteGitResult;
  try {
    res = await job.git(['stash', 'push', '--include-untracked', '-m', message]);
  } finally {
    // git can store the stash and still fail (a lock, a file held open) or be stopped: the stash is
    // reported however the job ends.
    const after = await stashSha().catch(() => null);
    if (after && after !== before) {
      made = { sha: after, message };
      job.keep({ stash: made });
      job.note({ stash: after });
    }
  }
  const [statusZ, untrackedZ] = await Promise.all([job.read(STATUS_ARGS), job.read(UNTRACKED_ARGS)]);
  if (res.code !== 0 || !made || workTreeState(statusZ, untrackedZ).changes.total > 0) {
    throw new GitError('STASH_FAILED', gitMessage(res.stderr), made ? { stash: made } : undefined);
  }
  return made;
}

/**
 * FR-GIT-017 AC-11: the paths the switch from one commit to the other should have changed and did
 * not. A path of the new commit must hold the bytes `git cat-file --filters` gives (a status would
 * flag files whose content does not survive the filters or line-ending attributes); a path not in
 * it must be gone. Gitlinks (AC-10), the changes carried along and the paths a sparse checkout
 * leaves out are left out.
 */
async function notUpdatedPaths(job: BranchJob, from: string | null, to: string | null, carried: ReadonlySet<string>): Promise<string[]> {
  if (!from || !to || from === to) return [];
  const entries = parseRawDiff(await job.read(['diff', '--raw', '-z', '--no-renames', '--no-abbrev', from, to, '--']))
    .filter((e) => e.srcMode !== '160000' && e.dstMode !== '160000' && !carried.has(e.path));
  const present = entries.filter((e) => e.status !== 'D');
  // Where case is ignored, a name whose case alone changed opens the new file by the old name.
  const ignoreCase = (await tryRead(job.read, ['config', '--bool', 'core.ignorecase']))?.trim() === 'true';
  const folded = new Set(ignoreCase ? present.map((e) => e.path.toLowerCase()) : []);
  const missed: string[] = [];
  for (const e of entries) {
    // A folder there is not the file: the new commit has files under that name.
    if (e.status === 'D' && !folded.has(e.path.toLowerCase()) && (await job.entry(e.path)) === 'other') missed.push(e.path);
  }
  const absent: string[] = [];
  const items: RawDiffEntry[] = [];
  for (const e of present) {
    if ((await job.entry(e.path)) === null) absent.push(e.path);
    // A path cat-file's input line cannot carry is not checked.
    else if (!/^[ \t]|\n/.test(e.path)) items.push(e);
  }
  // A path with no file was not written, unless the sparse checkout leaves it out (it has no blob to read either).
  const skipped = absent.length ? await skipWorktree(job.read, absent) : new Set<string>();
  missed.push(...absent.filter((p) => !skipped.has(p)));
  await job.filtered(items.map((e) => ({ sha: e.dstSha, path: e.path })), async (i, want) => {
    if (!want) return;
    const have = await job.workFile(items[i].path);
    if (!have || !have.equals(want)) missed.push(items[i].path);
  });
  return missed.sort();
}

/** FR-GIT-017 AC-11: the paths among these the sparse checkout leaves out of the work tree (`ls-files -t`: S). */
async function skipWorktree(read: GitRead, paths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  // Batches well inside the command line limit (32 767 characters on Windows).
  for (let i = 0; i < paths.length;) {
    const spec: string[] = [];
    for (let size = 0; i < paths.length && (!spec.length || size + paths[i].length < 16_000); i += 1) {
      spec.push(':(top,literal)' + paths[i]);
      size += paths[i].length + 16;
    }
    for (const line of (await read(['ls-files', '-t', '-z', '--', ...spec])).split('\0')) if (line.startsWith('S ')) out.add(line.slice(2));
  }
  return out;
}

/** FR-GIT-016 AC-5, FR-GIT-017 AC-2: the remote branch becomes the upstream; a failure keeps the branch. */
export interface UpstreamResult { ref: string; set: boolean; error?: string }

async function setUpstream(job: BranchJob, name: string, ref: string): Promise<UpstreamResult> {
  job.step('upstream');
  let error: string;
  try {
    error = gitMessage((await job.git(['branch', `--set-upstream-to=${ref}`, '--end-of-options', name])).stderr);
  } catch (err) {
    // The branch is made (and switched to): a lock or a stop here fails the upstream only.
    error = err instanceof GitError ? err.code : '';
  }
  const rows = parseRefRows(await job.read(['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads/' + name]).catch(() => ''));
  return rows.find((r) => r.ref === 'refs/heads/' + name)?.upstream === ref ? { ref, set: true } : { ref, set: false, error };
}

export interface CreateRequest {
  name: string;
  /** A full ref name (refs/heads/..., refs/remotes/...) or a full sha. */
  start: string;
  /** REL-GIT-001 AC-2: the start point's sha and HEAD as the screen saw them. */
  startSha: string;
  head: string | null;
  /** FR-GIT-016 AC-4: switch to it, with the answer to the switch check. */
  switch?: SwitchChoice;
}
export interface CreateResult extends Partial<SwitchOutcome> {
  branch: string;
  sha: string;
  switched: boolean;
  upstream?: UpstreamResult;
}

/** FR-GIT-016: a local branch at the start point; nothing is made unless the name and the switch pass. */
export async function createJob(job: BranchJob, req: CreateRequest): Promise<CreateResult> {
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.name.trim(), before: null });
  const startRef = req.start.startsWith('refs/') ? req.start : null;
  await job.assertUnchanged({ head: req.head, refs: startRef ? { [startRef]: req.startSha } : {} });
  const sha = await commitOf(job.read, req.startSha);
  let name: string;
  let outcome: SwitchOutcome | null = null;
  if (req.switch) {
    // AC-4: git makes no branch when the switch is refused (switch -c).
    const s = await switchSnapshot(job, null);
    name = await checkNewBranchName(job.read, req.name, s.rows);
    outcome = await runSwitch(job, s, req.switch, ['switch', '-c', name, ...SWITCH_OPTIONS, '--end-of-options', sha], 'refs/heads/' + name);
  } else {
    name = await checkNewBranchName(job.read, req.name, parseRefRows(await job.read(LOCAL_ROWS)));
    job.step('create');
    const res = await job.git(['branch', '--end-of-options', name, sha]);
    const ref = 'refs/heads/' + name;
    if ((await job.readRefs([ref])).refs[ref] !== sha) throw new GitError('GIT_FAILED', gitMessage(res.stderr));
  }
  job.note({ branch: name, after: sha });
  const upstream = startRef?.startsWith('refs/remotes/') ? await setUpstream(job, name, startRef) : null;
  return { branch: name, sha, switched: !!outcome, ...(outcome ?? {}), ...(upstream ? { upstream } : {}) };
}

export interface SwitchRequest extends SwitchChoice {
  /** refs/heads/... or refs/remotes/... */
  ref: string;
  /** REL-GIT-001 AC-2: the target's sha and HEAD as the screen saw them. */
  sha: string;
  head: string | null;
}
export interface SwitchResult extends SwitchOutcome {
  branch: string;
  /** FR-GIT-017 AC-2: a local branch was made to track the remote branch. */
  upstream?: UpstreamResult;
  /** FR-GIT-017 AC-2: the existing local branch tracks another upstream than the remote branch chosen. */
  upstreamDiffers?: true;
}

/** FR-GIT-017: a switch that runs only in the state the screen saw. */
export async function switchJob(job: BranchJob, req: SwitchRequest): Promise<SwitchResult> {
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: shortBranch(req.ref), before: req.head });
  await job.assertUnchanged({ head: req.head, refs: { [req.ref]: req.sha } });
  const s = await switchSnapshot(job, req.ref);
  const t = s.check.target as SwitchTarget;
  job.note({ branch: t.branch });
  if (t.worktree) throw new GitError('BRANCH_CHECKED_OUT', '', { worktree: t.worktree });
  const args = t.create
    ? ['switch', '-c', t.branch, ...SWITCH_OPTIONS, '--end-of-options', t.sha]
    : ['switch', '--no-guess', ...SWITCH_OPTIONS, '--end-of-options', t.branch];
  const outcome = await runSwitch(job, s, req, args, 'refs/heads/' + t.branch);
  job.note({ after: outcome.head.sha });
  const upstream = t.create ? await setUpstream(job, t.branch, req.ref) : null;
  return { branch: t.branch, ...outcome, ...(upstream ? { upstream } : {}), ...(t.upstreamDiffers ? { upstreamDiffers: true as const } : {}) };
}

export interface DeleteCheck {
  name: string;
  sha: string;
  /** FR-GIT-018 AC-2: commits no other local branch, remote-tracking ref or tag has. */
  unique: number;
  /** AC-3, AC-4: the newest of them, at most 5; the last commit when there is none. */
  commits: LogCommit[];
  /** AC-6: still a remote-tracking ref unless gone. */
  upstream: Upstream | null;
  /** AC-6: named like the base ref (origin/main: main). */
  base: boolean;
}

const notOnOthers = (name: string) => ['--not', `--exclude=${name}`, '--branches', '--remotes', '--tags'];

/** FR-GIT-018: what the delete confirmation shows; refused for the current branch and one checked out elsewhere (AC-1). */
export async function deleteSnapshot(r: BranchReads, name: string, baseRef: string | null): Promise<DeleteCheck> {
  const ref = 'refs/heads/' + name;
  const [rowsOut, worktreesOut] = await Promise.all([
    r.read(['for-each-ref', `--format=${BRANCH_FORMAT}`, ref]),
    r.read(['worktree', 'list', '--porcelain']),
  ]);
  const row = parseRefRows(rowsOut).find((x) => x.ref === ref);
  if (!row) throw new GitError('BRANCH_NOT_FOUND');
  if (row.head) throw new GitError('BRANCH_IS_CURRENT');
  const other = parseWorktrees(worktreesOut).find((w) => w.branch === ref);
  if (other) throw new GitError('BRANCH_CHECKED_OUT', '', { worktree: other.path });
  const unique = Number((await r.read(['rev-list', '--count', ref, ...notOnOthers(name), '--'])).trim()) || 0;
  const commits = parseLog(await r.read(['log', '--decorate=full', `--format=${LOG_FORMAT}`, '-n', unique ? '5' : '1', ref, ...(unique ? notOnOthers(name) : []), '--']));
  const baseName = baseRef === null ? null : baseRef.replace(/^refs\/(?:remotes\/[^/]+|heads)\//, '');
  return { name, sha: row.sha, unique, commits, upstream: upstreamOf(row), base: baseName === name };
}

/** FR-GIT-018 AC-7: the upstream configuration as written (branch.<name>.remote and .merge). */
export interface UpstreamConfig { remote: string; merge: string }

/** Read from the configuration: a merge ref no fetch refspec maps (a single-branch clone) has no upstream ref. */
async function upstreamConfig(read: GitRead, name: string): Promise<UpstreamConfig | null> {
  const get = async (key: string) => ((await tryRead(read, ['config', '--get', `branch.${name}.${key}`])) ?? '').replace(/\r?\n$/, '');
  const remote = await get('remote');
  const merge = await get('merge');
  return remote || merge ? { remote, merge } : null;
}

export interface DeleteRequest {
  name: string;
  /** REL-GIT-001 AC-2, FR-GIT-018 AC-5: the branch's sha, its unique commits and HEAD as the screen saw them. */
  sha: string;
  unique: number;
  head: string | null;
}
/** FR-GIT-018 AC-7: what restoring needs. */
export interface DeleteResult { branch: string; sha: string; upstream: UpstreamConfig | null }

/** FR-GIT-018 AC-5: branch -D, only while the branch and its unique commits are what the screen confirmed. */
export async function deleteJob(job: BranchJob, req: DeleteRequest): Promise<DeleteResult> {
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.name, before: req.sha });
  const ref = 'refs/heads/' + req.name;
  await job.assertUnchanged({ head: req.head, refs: { [ref]: req.sha } });
  // The confirmation the screen gave depends on this count (AC-3, AC-4).
  if ((await deleteSnapshot(job, req.name, null)).unique !== req.unique) throw new GitError('STALE');
  const upstream = await upstreamConfig(job.read, req.name);
  job.step('delete');
  const res = await job.git(['branch', '-D', '--end-of-options', req.name]);
  const after = (await job.readRefs([ref])).refs[ref];
  job.note({ after });
  if (after !== null) throw new GitError('GIT_FAILED', gitMessage(res.stderr));
  return { branch: req.name, sha: req.sha, upstream };
}

export interface RestoreRequest { name: string; sha: string; head: string | null; upstream: UpstreamConfig | null }
export interface RestoreResult { branch: string; sha: string; upstream?: UpstreamConfig & { set: boolean; error?: string } }

/** FR-GIT-018 AC-7: the branch again at the same sha with its upstream configuration, unless the name was taken. */
export async function restoreJob(job: BranchJob, req: RestoreRequest): Promise<RestoreResult> {
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.name.trim(), before: null });
  await job.assertUnchanged({ head: req.head });
  const name = await checkNewBranchName(job.read, req.name, parseRefRows(await job.read(LOCAL_ROWS)));
  const sha = await commitOf(job.read, req.sha);
  job.step('restore');
  const ref = 'refs/heads/' + name;
  const res = await job.git(['branch', '--end-of-options', name, sha]);
  if ((await job.readRefs([ref])).refs[ref] !== sha) throw new GitError('GIT_FAILED', gitMessage(res.stderr));
  job.note({ branch: name, after: sha });
  if (!req.upstream) return { branch: name, sha };
  const up = req.upstream;
  job.step('upstream');
  let error = '';
  // SEC-GIT-002 AC-1: a remote git remote lists ('.': this repository).
  // The branch is back: a failure from here on fails the upstream only.
  const remotes = (await job.read(['remote']).catch(() => '')).replace(/\r/g, '').split('\n');
  if (!up.remote || up.remote === '.' || remotes.includes(up.remote)) {
    for (const [key, value] of [['remote', up.remote], ['merge', up.merge]] as const) {
      if (!value) continue;
      const r = await job.git(['config', '--end-of-options', `branch.${name}.${key}`, value])
        .catch((err: unknown): WriteGitResult => ({ code: 1, stdout: '', stderr: err instanceof GitError ? err.code : '' }));
      if (r.code !== 0 && !error) error = gitMessage(r.stderr);
    }
  }
  const now = await upstreamConfig(job.read, name).catch(() => null);
  const set = now?.remote === up.remote && now?.merge === up.merge;
  return { branch: name, sha, upstream: { ...up, set, ...(set || !error ? {} : { error }) } };
}
