/**
 * Git viewer routes, mounted under /api/sessions behind authMiddleware.
 * The client sends no git arguments: every value is checked here and the service builds the
 * command. Besides the reads: the status of a write job and its stop. Whatever changes a
 * repository takes POST only.
 *
 * @req SEC-GIT-001
 * @req SEC-GIT-002 AC-3
 * @req REL-GIT-001 AC-4
 * @req REL-GIT-001 AC-7
 * @req FR-GIT-001
 * @req FR-GIT-005
 * @req FR-GIT-006
 * @req FR-GIT-007
 * @req FR-GIT-008
 * @req FR-GIT-015 AC-2
 * @req FR-GIT-016 AC-3
 * @req FR-GIT-017 AC-3
 * @req FR-GIT-018 AC-5
 * @req FR-GIT-018 AC-7
 * @req FR-GIT-022 AC-3
 * @req FR-GIT-022 AC-5
 * @req FR-GIT-022 AC-6
 * @req FR-GIT-022 AC-9
 * @req SEC-GIT-002 AC-1
 */

import { Router, type Request, type Response } from 'express';
import type { GitService, DiffSource, LogScope } from '../services/git/GitService.js';
import { isSafeRepoPath } from '../services/git/GitService.js';
import { GitError, type GitErrorCode } from '../services/git/gitRunner.js';
import type { SwitchChoice, SwitchMode, UpstreamConfig } from '../services/git/gitBranches.js';

export const GIT_ERROR_STATUS: Record<GitErrorCode, number> = {
  INVALID_INPUT: 400,
  PATH_OUTSIDE_REPO: 400,
  SESSION_NOT_FOUND: 404,
  NOT_A_REPO: 404,
  COMMIT_NOT_FOUND: 404,
  BASE_NOT_FOUND: 404,
  NO_COMMITS: 409,
  SHALLOW_HISTORY: 409,
  GIT_UNSAFE_REPO: 409,
  DIFF_TOO_LARGE: 413,
  GIT_FAILED: 500,
  GIT_UNAVAILABLE: 503,
  GIT_TIMEOUT: 504,
  JOB_NOT_FOUND: 404,
  REPO_BUSY: 409,
  GIT_LOCKED: 409,
  STALE: 409,
  NOT_TOPLEVEL: 409,
  GIT_TOO_OLD: 503,
  BRANCH_NAME_INVALID: 400,
  BRANCH_EXISTS: 409,
  BRANCH_NAME_CONFLICT: 409,
  BRANCH_NOT_FOUND: 404,
  BRANCH_CHECKED_OUT: 409,
  BRANCH_IS_CURRENT: 409,
  OPERATION_IN_PROGRESS: 409,
  CONFLICTED_FILES: 409,
  WOULD_OVERWRITE: 409,
  STASH_SUBMODULES: 409,
  STASH_FAILED: 409,
  // FR-GIT-022: 401 and 403 would read as the BuilderGate sign-in failing.
  REMOTE_DEFAULT_BRANCH: 409,
  REMOTE_DEFAULT_UNKNOWN: 502,
  REMOTE_AUTH_FAILED: 502,
  REMOTE_PERMISSION_DENIED: 502,
  REMOTE_REJECTED: 409,
  REMOTE_CHANGED: 409,
  REMOTE_GONE: 409,
  REMOTE_BRANCH_ALIAS: 409,
  REMOTE_PARTIAL: 502,
};

const SHA = /^[0-9a-f]{7,64}$/;
const SCOPES = new Set<LogScope>(['head', 'all', 'cmp']);
const SOURCES = new Set<DiffSource>(['commit', 'staged', 'unstaged', 'untracked', 'cmp']);

const one = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const flag = (v: unknown) => one(v) === '1' || one(v) === 'true';

// SEC-GIT-002 AC-1: branch requests. The names themselves are checked by git in the job (FR-GIT-016 AC-3).
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const BRANCH_REF = /^refs\/(?:heads|remotes)\/[^\x00-\x20\x7f]+$/;
/** FR-GIT-022: a remote-tracking branch; the job checks its remote against `git remote` (SEC-GIT-002 AC-1). */
const REMOTE_REF = /^refs\/remotes\/[^\x00-\x20\x7f]+$/;
/** An existing branch's short name. */
const BRANCH_NAME = /^[^\x00-\x20\x7f-][^\x00-\x20\x7f]*$/;
const CONTROL = /[\x00-\x1f\x7f]/;
const TOKEN = /^[0-9a-f]{20}$/;
const MODES = new Set<SwitchMode>(['clean', 'carry', 'stash']);

const bodyOf = (req: Request): Record<string, unknown> => {
  const b = req.body as unknown;
  return b && typeof b === 'object' && !Array.isArray(b) ? (b as Record<string, unknown>) : {};
};
function sha(v: unknown, field: string): string {
  if (typeof v === 'string' && FULL_SHA.test(v)) return v;
  throw new GitError('INVALID_INPUT', field);
}
/** REL-GIT-001 AC-2: the HEAD the screen saw; null before the first commit. */
const headOf = (v: unknown): string | null => (v === null ? null : sha(v, 'head'));
function name(v: unknown, existing: boolean): string {
  if (typeof v === 'string' && v.length <= 1024 && (existing ? BRANCH_NAME.test(v) : v.trim() !== '' && !CONTROL.test(v))) return v;
  throw new GitError('INVALID_INPUT', 'name');
}
function branchRef(v: unknown): string {
  if (typeof v === 'string' && v.length <= 1024 && BRANCH_REF.test(v)) return v;
  throw new GitError('INVALID_INPUT', 'ref');
}
function remoteRef(v: unknown): string {
  if (typeof v === 'string' && v.length <= 1024 && REMOTE_REF.test(v)) return v;
  throw new GitError('INVALID_INPUT', 'ref');
}
/** FR-GIT-022: the remote-tracking ref, its sha (the sha deleted, for a restore) and HEAD as the screen saw them. */
function remoteRequestOf(req: Request): { ref: string; sha: string; head: string | null } {
  const b = bodyOf(req);
  return { ref: remoteRef(b.ref), sha: sha(b.sha, 'sha'), head: headOf(b.head) };
}
function choiceOf(v: unknown): SwitchChoice {
  const c = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (typeof c.token !== 'string' || !TOKEN.test(c.token) || !MODES.has(c.mode as SwitchMode)) throw new GitError('INVALID_INPUT', 'switch');
  return { token: c.token, mode: c.mode as SwitchMode };
}
function upstreamOf(v: unknown): UpstreamConfig | null {
  if (v === null) return null;
  const u = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const ok = (s: unknown): s is string => typeof s === 'string' && s.length <= 1024 && !CONTROL.test(s);
  if (!ok(u.remote) || !ok(u.merge)) throw new GitError('INVALID_INPUT', 'upstream');
  return { remote: u.remote, merge: u.merge };
}

function send(res: Response, err: unknown): void {
  const e = err instanceof GitError ? err : new GitError('GIT_FAILED', err instanceof Error ? err.message : String(err));
  if (e.code === 'GIT_FAILED') console.warn('[git] failed:', e.detail);
  res.status(GIT_ERROR_STATUS[e.code] ?? 500).json({ error: {
    code: e.code, message: e.code,
    ...(e.code === 'GIT_FAILED' && e.detail ? { detail: e.detail } : {}),
    // What the screen shows with the code: a worktree path, a file list (FR-GIT-017 AC-9, FR-GIT-018 AC-1).
    ...(e.data ? { data: e.data } : {}),
  } });
}

function route(handler: (req: Request) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      res.json(await handler(req));
    } catch (err) {
      send(res, err);
    }
  };
}

export function createGitRoutes(git: GitService): Router {
  const router = Router();

  router.get('/:id/git/summary', route((req) => git.summary(req.params.id)));

  router.get('/:id/git/status', route((req) => git.status(req.params.id)));

  router.get('/:id/git/log', route(async (req) => {
    const scope = (one(req.query.scope) ?? 'head') as LogScope;
    if (!SCOPES.has(scope)) throw new GitError('INVALID_INPUT', 'scope');
    const limitText = one(req.query.limit);
    if (limitText !== undefined && !/^\d{1,4}$/.test(limitText)) throw new GitError('INVALID_INPUT', 'limit');
    const after = one(req.query.after);
    if (after !== undefined && !SHA.test(after)) throw new GitError('INVALID_INPUT', 'after');
    return git.log(req.params.id, { scope, limit: limitText === undefined ? undefined : Number(limitText), after });
  }));

  router.get('/:id/git/commit/:sha', route(async (req) => {
    if (!SHA.test(req.params.sha)) throw new GitError('INVALID_INPUT', 'sha');
    return git.commit(req.params.id, req.params.sha);
  }));

  router.get('/:id/git/diff', route(async (req) => {
    const src = one(req.query.src) as DiffSource;
    if (!SOURCES.has(src)) throw new GitError('INVALID_INPUT', 'src');
    const filePath = one(req.query.path) ?? '';
    const origPath = one(req.query.origPath);
    if (!isSafeRepoPath(filePath) || (origPath !== undefined && !isSafeRepoPath(origPath))) throw new GitError('PATH_OUTSIDE_REPO');
    const sha = one(req.query.sha);
    if (src === 'commit' && !(sha && SHA.test(sha))) throw new GitError('INVALID_INPUT', 'sha');
    return git.diff(req.params.id, {
      src, path: filePath, origPath, sha,
      wt: flag(req.query.wt), ignoreWs: flag(req.query.ignoreWs), full: flag(req.query.full), force: flag(req.query.force),
    });
  }));

  router.get('/:id/git/compare', route((req) => git.compare(req.params.id, { wt: flag(req.query.wt) })));

  // FR-GIT-015: local and remote-tracking branches.
  router.get('/:id/git/branches', route((req) => git.branches(req.params.id)));

  // FR-GIT-017 AC-3: the state a switch would run in; without ref, a switch to a new branch (FR-GIT-016 AC-4).
  router.get('/:id/git/branches/switch-check', route(async (req) => {
    // ref=a&ref=b is no ref at all: refused, not read as a check for a new branch.
    const ref: unknown = req.query.ref;
    return git.switchCheck(req.params.id, ref === undefined ? null : branchRef(ref));
  }));

  // FR-GIT-018 AC-2 ~ AC-6
  router.get('/:id/git/branches/delete-check', route(async (req) => git.deleteCheck(req.params.id, name(one(req.query.name), true))));

  // FR-GIT-016: a start point is a branch ref or a commit; a commit is its own sha.
  router.post('/:id/git/branches', route(async (req) => {
    const b = bodyOf(req);
    const start = typeof b.start === 'string' && (BRANCH_REF.test(b.start) || FULL_SHA.test(b.start)) ? b.start : null;
    if (start === null) throw new GitError('INVALID_INPUT', 'start');
    const startSha = sha(b.startSha, 'startSha');
    if (!start.startsWith('refs/') && start !== startSha) throw new GitError('INVALID_INPUT', 'startSha');
    return git.createBranch(req.params.id, {
      name: name(b.name, false), start, startSha, head: headOf(b.head),
      ...(b.switch === undefined ? {} : { switch: choiceOf(b.switch) }),
    });
  }));

  // FR-GIT-017
  router.post('/:id/git/branches/switch', route(async (req) => {
    const b = bodyOf(req);
    return git.switchBranch(req.params.id, { ref: branchRef(b.ref), sha: sha(b.sha, 'sha'), head: headOf(b.head), ...choiceOf(b) });
  }));

  // FR-GIT-018 AC-5
  router.post('/:id/git/branches/delete', route(async (req) => {
    const b = bodyOf(req);
    if (typeof b.unique !== 'number' || !Number.isInteger(b.unique) || b.unique < 0) throw new GitError('INVALID_INPUT', 'unique');
    return git.deleteBranch(req.params.id, { name: name(b.name, true), sha: sha(b.sha, 'sha'), unique: b.unique, head: headOf(b.head) });
  }));

  // FR-GIT-018 AC-7
  router.post('/:id/git/branches/restore', route(async (req) => {
    const b = bodyOf(req);
    return git.restoreBranch(req.params.id, { name: name(b.name, true), sha: sha(b.sha, 'sha'), head: headOf(b.head), upstream: upstreamOf(b.upstream) });
  }));

  // FR-GIT-022 AC-3: the first confirmation of a remote branch delete.
  router.get('/:id/git/branches/remote-delete-check', route(async (req) => git.remoteDeleteCheck(req.params.id, remoteRef(req.query.ref))));

  // FR-GIT-022 AC-5, AC-9, and AC-6: the remote-tracking ref of a branch the remote no longer has.
  router.post('/:id/git/branches/remote-delete', route(async (req) => git.deleteRemoteBranch(req.params.id, remoteRequestOf(req))));
  router.post('/:id/git/branches/remote-restore', route(async (req) => git.restoreRemoteBranch(req.params.id, remoteRequestOf(req))));
  router.post('/:id/git/branches/remote-prune', route(async (req) => git.pruneRemoteBranch(req.params.id, remoteRequestOf(req))));

  // REL-GIT-001 AC-7: a write job of this session.
  router.get('/:id/git/jobs/:jobId', route(async (req) => git.writeJob(req.params.id, req.params.jobId)));

  // REL-GIT-001 AC-4: a local write stops only with { confirm: true }, sent after the screen's warning.
  router.post('/:id/git/jobs/:jobId/abort', route(async (req) => {
    const confirm = (req.body as { confirm?: unknown } | undefined)?.confirm;
    if (confirm !== undefined && typeof confirm !== 'boolean') throw new GitError('INVALID_INPUT', 'confirm');
    return git.abortWriteJob(req.params.id, req.params.jobId, confirm === true);
  }));

  return router;
}
