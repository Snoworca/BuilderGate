/**
 * Remote branch delete and restore (FR-GIT-022), and the removal of a remote-tracking ref whose
 * branch the remote no longer has. GitService runs the jobs on the write base: every command that
 * talks to the remote is a network write, with the job's time limit and on Windows in a Job Object
 * (REL-GIT-001 AC-4), and without a credential prompt (SEC-GIT-002 AC-7).
 *
 * - The remote is a name `git remote` lists (SEC-GIT-002 AC-1). The branch is written by its full
 *   name: by a short name git deletes a tag of the same name when the branch is gone (git 2.45, measured).
 * - Right before the delete every push URL is asked for its default branch (FR-GIT-022 AC-2): fetch
 *   does not update the local <remote>/HEAD, and the push URL can differ from the fetch URL. The same
 *   ls-remote asks for the branch: deleting a symbolic ref there deletes the branch it points to (git
 *   2.45, measured). Residual risk: over protocol v0 (an ssh other than OpenSSH, a server that does not
 *   take GIT_PROTOCOL) no symbolic ref but HEAD is listed, so deleting an alias deletes its branch.
 * - A refused push is not tried again. Except after a failed authentication, the remote is read again
 *   to tell "changed since the check" from "already gone" (AC-6, AC-7).
 * - The result is the exit code and the remote-tracking ref read again (AC-8, REL-GIT-001 AC-5): git
 *   moves that ref when one push URL took the change, though another refused it.
 *
 * @req FR-GIT-022 AC-2
 * @req FR-GIT-022 AC-3
 * @req FR-GIT-022 AC-5
 * @req FR-GIT-022 AC-6
 * @req FR-GIT-022 AC-7
 * @req FR-GIT-022 AC-8
 * @req FR-GIT-022 AC-9
 * @req SEC-GIT-002 AC-1
 * @req SEC-GIT-002 AC-2
 * @req SEC-GIT-002 AC-6
 * @req SEC-GIT-002 AC-7
 * @req REL-GIT-001 AC-2
 * @req REL-GIT-001 AC-4
 * @req REL-GIT-001 AC-5
 */

import { BRANCH_FORMAT, commitOf, gitMessage, parseRefRows, shortBranch, tryRead, type BranchJob, type BranchReads, type GitRead } from './gitBranches.js';
import { LOG_FORMAT, parseLog, type LogCommit } from './gitParsers.js';
import { GitError, type GitErrorCode } from './gitRunner.js';
import { redactCredentials } from './gitWriteEnv.js';
import type { WriteGitResult } from './gitWriteJobs.js';

/** REL-GIT-001 AC-4: a remote branch delete or restore, every network command of it, ends after this long. */
export const REMOTE_BRANCH_TIMEOUT_MS = 2 * 60_000;

const lines = (out: string) => out.replace(/\r/g, '').split('\n');

/**
 * FR-GIT-022 AC-2: from `ls-remote --symref`, what the symbolic ref of exactly this name points to (HEAD:
 * the default branch); null when it is none (a detached or unborn HEAD, a plain branch).
 */
export function remoteSymref(out: string, name: string): string | null {
  for (const line of lines(out)) {
    const tab = line.indexOf('\t');
    if (line.startsWith('ref: ') && tab > 5 && line.slice(tab + 1) === name) return line.slice(5, tab);
  }
  return null;
}

/** FR-GIT-022 AC-6: from `ls-remote <url> <ref>`, the sha on the line of that exact name (longer names ending in it are listed too). */
export function remoteRefSha(out: string, ref: string): string | null {
  for (const line of lines(out)) {
    const tab = line.indexOf('\t');
    if (tab > 0 && line.slice(tab + 1) === ref) return line.slice(0, tab);
  }
  return null;
}

/** A ref the remote refused: it took the connection and the sign-in (a protected branch, a server hook). */
const REJECTED = /^\s*!\s+\[remote rejected\]/m;
/** SEC-GIT-002 AC-7: a sign-in git could not make or the remote refused. English messages: a translated git falls back to GIT_FAILED with its message. */
const AUTH = /could not read (?:username|password)|terminal prompts disabled|authentication failed|user interactivity has been disabled|returned error: 401|permission denied \((?:publickey|password|keyboard-interactive|gssapi)|host key verification failed|too many authentication failures|http basic: access denied|invalid username or password/i;
/** Signed in, without the right to write there. */
const DENIED = /returned error: 403|permission to \S+ denied|not allowed to (?:push|write)|write access .*not granted/i;

/** FR-GIT-022 AC-6, AC-7: what a remote command's failure was; GIT_FAILED when the message does not tell. */
export function remoteFailureCode(stderr: string): GitErrorCode {
  if (REJECTED.test(stderr)) return 'REMOTE_REJECTED';
  if (AUTH.test(stderr)) return 'REMOTE_AUTH_FAILED';
  if (DENIED.test(stderr)) return 'REMOTE_PERMISSION_DENIED';
  return 'GIT_FAILED';
}

/** SEC-GIT-002 AC-1: the remote is the longest name `git remote` lists that the ref starts with (a name may hold a slash). */
async function remoteBranchOf(read: GitRead, ref: string): Promise<{ remote: string; name: string }> {
  if (!ref.startsWith('refs/remotes/')) throw new GitError('INVALID_INPUT', 'ref');
  const rest = ref.slice('refs/remotes/'.length);
  // A name read as an option is never passed.
  const remote = lines(await read(['remote'])).filter((n) => n && !n.startsWith('-') && rest.startsWith(n + '/')).sort((a, b) => b.length - a.length)[0];
  if (!remote) throw new GitError('INVALID_INPUT', 'remote');
  const name = rest.slice(remote.length + 1);
  if (!name || name === 'HEAD') throw new GitError('BRANCH_NOT_FOUND');
  return { remote, name };
}

/** FR-GIT-022 AC-2: where a push to the remote goes (insteadOf applied). */
async function pushUrls(read: GitRead, remote: string): Promise<string[]> {
  return lines((await tryRead(read, ['remote', 'get-url', '--push', '--all', remote])) ?? '').filter(Boolean);
}

/** REL-GIT-001 AC-4: every command that talks to the remote runs within the job's time limit. */
function network(job: BranchJob, args: readonly string[], deadline: number): Promise<WriteGitResult> {
  const left = deadline - job.now();
  if (left <= 0) return Promise.reject(new GitError('GIT_TIMEOUT'));
  return job.git(args, { network: true, timeoutMs: left });
}

/** FR-GIT-022 AC-2: nothing is deleted when a push URL's HEAD is the branch or names none, or the branch is a symbolic ref there. */
async function checkNotDefault(job: BranchJob, url: string, branch: string, deadline: number): Promise<void> {
  // SEC-GIT-002 AC-6: a URL leaves the server without its user part.
  const data = { url: redactCredentials(url) };
  if (url.startsWith('-')) throw new GitError('REMOTE_DEFAULT_UNKNOWN', '', data);
  const res = await network(job, ['ls-remote', '--symref', url, 'HEAD', branch], deadline);
  if (res.code !== 0) {
    // AC-7: a failed sign-in is said as such; the delete stops at the first.
    throw new GitError(remoteFailureCode(res.stderr) === 'REMOTE_AUTH_FAILED' ? 'REMOTE_AUTH_FAILED' : 'REMOTE_DEFAULT_UNKNOWN', gitMessage(res.stderr), data);
  }
  const head = remoteSymref(res.stdout, 'HEAD');
  if (head === null) throw new GitError('REMOTE_DEFAULT_UNKNOWN', '', data);
  const alias = remoteSymref(res.stdout, branch);
  if (head === branch || alias === head) throw new GitError('REMOTE_DEFAULT_BRANCH', '', data);
  if (alias !== null) throw new GitError('REMOTE_BRANCH_ALIAS', '', { ...data, target: alias });
}

/** A push URL read again: sha null when it has no such branch; no sha when it could not be read. */
export interface RemoteUrlState { url: string; sha?: string | null }

async function remoteShas(job: BranchJob, urls: readonly string[], ref: string, deadline: number): Promise<RemoteUrlState[]> {
  const list: RemoteUrlState[] = [];
  for (const url of urls) {
    let sha: string | null | undefined;
    if (!url.startsWith('-') && deadline > job.now()) {
      try {
        const res = await network(job, ['ls-remote', url, ref], deadline);
        if (res.code === 0) sha = remoteRefSha(res.stdout, ref);
      } catch (err) {
        // The push is over: a read past the time limit leaves the URL unknown. A stop still stops.
        if (!(err instanceof GitError && err.code === 'GIT_TIMEOUT')) throw err;
      }
    }
    list.push({ url: redactCredentials(url), ...(sha === undefined ? {} : { sha }) });
  }
  return list;
}

/**
 * FR-GIT-022 AC-6 ~ AC-8: the error of a refused push, which is not tried again. After anything but a
 * failed sign-in every push URL is read again. done: another push URL took the change (the sha it
 * moved). Otherwise a branch other than expected (null: none) is a change, and no branch anywhere is
 * "gone" when gone is given (what that answer carries).
 */
async function refused(
  job: BranchJob, res: WriteGitResult, urls: readonly string[], branch: string, expected: string | null, deadline: number,
  done: { sha: string } | null, gone: Record<string, unknown> | null,
): Promise<GitError> {
  const message = gitMessage(res.stderr);
  const code = remoteFailureCode(res.stderr);
  const partial = done && { cause: code, ...done };
  if (code === 'REMOTE_AUTH_FAILED') return partial ? new GitError('REMOTE_PARTIAL', message, partial) : new GitError(code, message);
  job.step('recheck');
  const states = await remoteShas(job, urls, branch, deadline);
  if (partial) return new GitError('REMOTE_PARTIAL', message, { ...partial, urls: states });
  if (states.some((s) => typeof s.sha === 'string' && s.sha !== expected)) return new GitError('REMOTE_CHANGED', message, { urls: states });
  if (gone && states.length && states.every((s) => s.sha === null)) return new GitError('REMOTE_GONE', message, { urls: states, ...gone });
  return new GitError(code, message, { urls: states });
}

export interface RemoteDeleteCheck {
  remote: string;
  /** The branch on the remote (refs/heads/<name>). */
  name: string;
  ref: string;
  sha: string;
  subject: string;
  /** Local branches whose upstream it is. */
  upstreamOf: string[];
  /** Commits no local branch, other remote-tracking ref or tag has. */
  unique: number;
  /** The newest of them, at most 5. */
  commits: LogCommit[];
}

/** Every branch, remote-tracking ref and tag but this one and the <remote>/HEAD that may point to it (patterns under refs/remotes/). */
const notOnOthers = (remote: string, name: string) => ['--not', '--branches', `--exclude=${remote}/${name}`, `--exclude=${remote}/HEAD`, '--remotes', '--tags'];

/** FR-GIT-022 AC-3: what the first confirmation shows, as of the last fetch (AC-1). */
export async function remoteDeleteSnapshot(r: BranchReads, ref: string): Promise<RemoteDeleteCheck> {
  const { remote, name } = await remoteBranchOf(r.read, ref);
  const rows = parseRefRows(await r.read(['for-each-ref', `--format=${BRANCH_FORMAT}`, 'refs/heads', ref]));
  const row = rows.find((x) => x.ref === ref);
  if (!row || row.symref) throw new GitError('BRANCH_NOT_FOUND');
  const others = notOnOthers(remote, name);
  const unique = Number((await r.read(['rev-list', '--count', ref, ...others, '--'])).trim()) || 0;
  const commits = unique ? parseLog(await r.read(['log', '--decorate=full', `--format=${LOG_FORMAT}`, '-n', '5', ref, ...others, '--'])) : [];
  const upstreamOf = rows.filter((x) => x.ref.startsWith('refs/heads/') && x.upstream === ref).map((x) => shortBranch(x.ref));
  return { remote, name, ref, sha: row.sha, subject: row.subject, upstreamOf, unique, commits };
}

export interface RemoteBranchRequest {
  /** refs/remotes/<remote>/<name> */
  ref: string;
  /** REL-GIT-001 AC-2: the remote-tracking ref's sha (the sha deleted, for a restore) and HEAD as the screen saw them. */
  sha: string;
  head: string | null;
}
export interface RemoteDeleteResult {
  remote: string;
  branch: string;
  /** FR-GIT-022 AC-9: what a restore pushes back. */
  sha: string;
  /** AC-8: deleted on the remote, but the remote-tracking ref is still there. */
  trackingRef?: string;
}
export interface RemoteRestoreResult { remote: string; branch: string; sha: string }

/** FR-GIT-022 AC-2, AC-5 ~ AC-8: deleted by its full name, only while the remote has the sha the screen saw. */
export async function remoteDeleteJob(job: BranchJob, req: RemoteBranchRequest, limitMs: number): Promise<RemoteDeleteResult> {
  const deadline = job.now() + limitMs;
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.ref, before: req.sha });
  const { remote, name } = await remoteBranchOf(job.read, req.ref);
  job.note({ remote, branch: name });
  await job.assertUnchanged({ head: req.head, refs: { [req.ref]: req.sha } });
  const urls = await pushUrls(job.read, remote);
  if (!urls.length) throw new GitError('REMOTE_DEFAULT_UNKNOWN');
  const branch = 'refs/heads/' + name;
  job.step('default-branch');
  for (const url of urls) await checkNotDefault(job, url, branch, deadline);
  job.step('delete');
  const res = await network(job, ['push', remote, `--force-with-lease=${branch}:${req.sha}`, '--delete', branch], deadline);
  const after = (await job.readRefs([req.ref])).refs[req.ref];
  job.note({ after });
  // AC-8: git removed the remote-tracking ref: a push URL took the delete. AC-6: a branch already gone
  // leaves the remote-tracking ref to remove.
  if (res.code !== 0) throw await refused(job, res, urls, branch, req.sha, deadline, after === null ? { sha: req.sha } : null, { trackingRef: req.ref });
  return { remote, branch: name, sha: req.sha, ...(after === null ? {} : { trackingRef: req.ref }) };
}

/** FR-GIT-022 AC-9: the sha pushed back under its name with an empty lease: refused when the remote has a branch of that name. */
export async function remoteRestoreJob(job: BranchJob, req: RemoteBranchRequest, limitMs: number): Promise<RemoteRestoreResult> {
  const deadline = job.now() + limitMs;
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.ref, before: null });
  const { remote, name } = await remoteBranchOf(job.read, req.ref);
  job.note({ remote, branch: name });
  await job.assertUnchanged({ head: req.head });
  const branch = 'refs/heads/' + name;
  if ((await tryRead(job.read, ['check-ref-format', branch])) === null) throw new GitError('BRANCH_NAME_INVALID');
  const sha = await commitOf(job.read, req.sha);
  const urls = await pushUrls(job.read, remote);
  const before = (await job.readRefs([req.ref])).refs[req.ref];
  job.step('restore');
  const res = await network(job, ['push', remote, `--force-with-lease=${branch}:`, `${sha}:${branch}`], deadline);
  const after = (await job.readRefs([req.ref])).refs[req.ref];
  job.note({ after });
  // AC-8: git set the remote-tracking ref to the sha: a push URL took it back.
  if (res.code !== 0) throw await refused(job, res, urls, branch, null, deadline, after === sha && before !== sha ? { sha } : null, null);
  return { remote, branch: name, sha };
}

/** FR-GIT-022 AC-6: only the remote-tracking ref, while it is at the sha the screen saw. */
export async function remotePruneJob(job: BranchJob, req: RemoteBranchRequest): Promise<{ ref: string; sha: string }> {
  job.step('check');
  // SEC-GIT-002 AC-6: logged however the job ends.
  job.note({ branch: req.ref, before: req.sha });
  const { remote, name } = await remoteBranchOf(job.read, req.ref);
  job.note({ remote, branch: name });
  await job.assertUnchanged({ head: req.head, refs: { [req.ref]: req.sha } });
  job.step('delete');
  const res = await job.git(['branch', '-d', '-r', '--end-of-options', `${remote}/${name}`]);
  const after = (await job.readRefs([req.ref])).refs[req.ref];
  job.note({ after });
  if (after !== null) throw new GitError('GIT_FAILED', gitMessage(res.stderr));
  return { ref: req.ref, sha: req.sha };
}
