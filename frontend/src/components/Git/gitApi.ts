/**
 * Client for the read-only git routes. Network and auth are injected (api.ts wires
 * the real ones), as in htmlViewClient.ts. Errors keep the server's code so the UI
 * can say why (apiError.<CODE>).
 *
 * @req FR-GIT-001
 * @req FR-GIT-011
 * @req FR-GIT-020 AC-4
 * @req REL-GIT-001 AC-7
 */

export class GitApiError extends Error {
  readonly code: string;
  readonly status: number;
  /** git's message (GIT_FAILED). */
  readonly detail?: string;
  /** What the screen shows with the code: a worktree path, a file list (FR-GIT-017 AC-9). */
  readonly data?: Record<string, unknown>;
  constructor(code: string, status: number, detail?: string, data?: Record<string, unknown>) {
    super(code);
    this.name = 'GitApiError';
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.data = data;
  }
}

export type FileKind = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'X' | '?';
export type FileArea = 'staged' | 'unstaged' | 'untracked' | 'conflict';
export interface GitOperation { kind: 'merge' | 'rebase' | 'cherryPick' | 'revert' | 'bisect'; step?: number; total?: number; branch?: string }
export interface GitCounts { staged: number; unstaged: number; untracked: number; conflicted: number; paths: number }

export type GitSummary =
  | { repo: false; checkedAt: number }
  | {
    repo: true; root: string; subdir: string; branch: string | null; detached: boolean; head: string | null;
    upstream: string | null; ahead: number; behind: number; base: { ref: string; ahead: number } | null;
    compare: { ref: string } | { blocked: 'noBase' | 'sameAsBase' };
    operation: GitOperation | null; counts: GitCounts; untrackedScan: 'normal' | 'off'; checkedAt: number;
  };
export type RepoSummary = Extract<GitSummary, { repo: true }>;

export interface SideInput { id: string | null; size?: number; mtimeMs?: number }
export interface GitStatusFile {
  path: string; origPath?: string; similarity?: number; kind: FileKind; area: FileArea;
  add: number; del: number; binary: boolean; inputs: { old: SideInput; new: SideInput };
  /** FR-GIT-021 AC-2: a submodule's gitlink, or a nested repository's folder. */
  node?: 'submodule' | 'nested';
}
export interface GitStatus { summary: RepoSummary; files: GitStatusFile[]; truncated: boolean }

export interface GitRef { kind: 'head' | 'local' | 'remote' | 'tag'; name: string }
export interface GitLogCommit { sha: string; parents: string[]; author: string; email: string; time: number; subject: string; refs: GitRef[] }
export type LogScope = 'head' | 'all' | 'cmp';
export interface GitLog { commits: GitLogCommit[]; hasMore: boolean; shallow: boolean; noCommits: boolean; sessions: Array<{ sessionId: string; head: string }> }

export interface ChangedFile { path: string; origPath?: string; similarity?: number; kind: FileKind; add: number; del: number; binary: boolean; node?: 'submodule' | 'nested' }
export interface GitCommitDetail { sha: string; parents: string[]; author: string; email: string; time: number; committer: string; refs: GitRef[]; message: string; files: ChangedFile[]; truncated: boolean }
export interface GitCompare { base: { ref: string; sha: string }; mergeBase: string; commits: string[]; files: ChangedFile[]; add: number; del: number; fetchedAt: number | null; truncated: boolean }

export type DiffSource = 'commit' | 'staged' | 'unstaged' | 'untracked' | 'cmp';
export interface DiffLine { k: ' ' | '+' | '-'; o: number | null; n: number | null; t: string }
export interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; header: string; lines: DiffLine[] }
export type DiffSpecial =
  | { kind: 'binary'; from: number | null; to: number | null }
  | { kind: 'large'; add: number; del: number }
  | { kind: 'mode'; from: string; to: string }
  | { kind: 'eol'; from: 'LF' | 'CRLF'; to: 'LF' | 'CRLF'; count: number }
  | { kind: 'wsOnly' }
  | { kind: 'symlink'; from: string | null; to: string | null }
  | { kind: 'lfs'; from: number | null; to: number | null }
  | { kind: 'submodule'; from: string | null; to: string | null }
  | { kind: 'encoding' }
  | { kind: 'emptyNew' };
export interface GitDiff {
  inputs: { old: SideInput; new: SideInput }; hunks: DiffHunk[]; gapAfter?: number; special?: DiffSpecial;
  truncated: boolean; language?: string; full?: { old: string; new: string };
}
export interface DiffRequest { src: DiffSource; path: string; origPath?: string; sha?: string; wt?: boolean; ignoreWs?: boolean; full?: boolean; force?: boolean }

// FR-GIT-015: branches.
export interface BranchRow { name: string; ref: string; sha: string; subject: string; time: number }
export interface BranchUpstream { ref: string; name: string; gone: boolean; ahead: number; behind: number }
export interface LocalBranch extends BranchRow { current: boolean; upstream: BranchUpstream | null; worktree: string | null }
export interface RemoteBranch extends BranchRow { remoteDefault?: true }
export interface BranchList { head: { branch: string | null; detached: boolean; sha: string | null }; local: LocalBranch[]; remote: RemoteBranch[] }

// FR-GIT-016 ~ FR-GIT-018: checks and results of the local writes.
export interface AgentSession { sessionId: string; name: string }
export interface SwitchTarget { ref: string; sha: string; branch: string; branchSha: string | null; create: boolean; upstream: string | null; upstreamDiffers: boolean; worktree: string | null }
export interface SwitchCheck {
  head: { ref: string | null; sha: string | null };
  target: SwitchTarget | null;
  changes: { staged: number; unstaged: number; untracked: number; conflicted: number; total: number };
  /** Submodules with changes: a stash holds none of them. */
  submodules: string[];
  operation: string | null;
  detachedUnreachable: boolean;
  agents: AgentSession[];
  token: string;
}
export type SwitchMode = 'clean' | 'carry' | 'stash';
export interface StashInfo { sha: string; message: string }
export interface SwitchOutcome {
  head: { ref: string | null; sha: string | null };
  stash?: StashInfo; hookError?: string; notUpdated?: string[]; unverified?: true; submodules?: string[];
}
export interface UpstreamResult { ref: string; set: boolean; error?: string }
export interface CreateResult extends Partial<SwitchOutcome> { branch: string; sha: string; switched: boolean; upstream?: UpstreamResult }
export interface SwitchResult extends SwitchOutcome { branch: string; upstream?: UpstreamResult; upstreamDiffers?: true }
export interface DeleteCheck { name: string; sha: string; unique: number; commits: GitLogCommit[]; upstream: BranchUpstream | null; base: boolean }
export interface UpstreamConfig { remote: string; merge: string }
export interface DeleteResult { branch: string; sha: string; upstream: UpstreamConfig | null }
export interface RestoreResult { branch: string; sha: string; upstream?: UpstreamConfig & { set: boolean; error?: string } }

// FR-GIT-022: remote branches.
export interface RemoteDeleteCheck { remote: string; name: string; ref: string; sha: string; subject: string; upstreamOf: string[]; unique: number; commits: GitLogCommit[] }
export interface RemoteDeleteResult { remote: string; branch: string; sha: string; trackingRef?: string }
export interface RemoteRestoreResult { remote: string; branch: string; sha: string }
export interface RemoteUrlState { url: string; sha?: string | null }

// FR-GIT-019, FR-GIT-023: the repository tree.
export type NodeCondition = 'ready' | 'uninitialized' | 'incomplete' | 'unmapped' | 'gone';
export type TreeLimit = 'depth' | 'dirs' | 'repos' | 'time' | 'gitlinks';
export interface RepoNode { path: string; kind: 'submodule' | 'nested'; parent: string; name?: string | null; condition: NodeCondition; readOnly?: true }
export interface RepoTree { root: string; nodes: RepoNode[]; limits: TreeLimit[]; checkedAt: number }
export interface RepoNodeState {
  path: string; condition: NodeCondition; branch: string | null; detached: boolean; head: string | null;
  recorded?: string | null; differs?: boolean; changes: boolean; untracked: boolean; conflicted: boolean; error?: string;
}
export interface RepoStates { nodes: RepoNodeState[]; checkedAt: number }

// FR-GIT-024: submodules.
export interface SubmoduleTarget {
  path: string; name: string; recorded: string | null; condition: 'uninitialized' | 'incomplete' | 'ready';
  head?: string | null; branch?: string | null; unreachable?: true; skip?: string;
}
export interface SubmoduleCheck { repo: string; targets: SubmoduleTarget[]; agents: AgentSession[]; token: string }
export interface SubmoduleResult {
  path: string; name: string; outcome: 'success' | 'skipped' | 'failed'; reason?: string; message?: string; files?: string[];
  recorded: string | null; head?: string | null; branch?: string; incomplete?: true; differing?: string[];
}

// REL-GIT-001: write jobs.
export type WriteJobKind = 'branch-create' | 'branch-switch' | 'branch-delete' | 'branch-restore'
  | 'remote-branch-delete' | 'remote-branch-restore' | 'remote-branch-prune' | 'submodule-update';
export interface JobError { code: string; detail?: string; data?: Record<string, unknown> }
export interface WriteJobStatus {
  id: string; kind: WriteJobKind; state: 'running' | 'succeeded' | 'failed' | 'aborted'; step: string | null;
  done?: number; total?: number; current?: string; startedAt: number; endedAt?: number;
  abortable: boolean; confirmAbort: boolean; result?: unknown; error?: JobError; lockFiles?: string[]; allEnded?: false;
  kept?: Record<string, unknown>;
  /** REL-GIT-001 AC-4: the state read again after git was stopped. */
  after?: { head: { ref: string | null; sha: string | null } };
}
export interface JobStart { jobId: string }
export interface CreateBranchBody { name: string; start: string; startSha: string; head: string | null; switch?: { token: string; mode: SwitchMode } }
export interface SwitchBranchBody { ref: string; sha: string; head: string | null; token: string; mode: SwitchMode }
export interface RemoteBranchBody { ref: string; sha: string; head: string | null }
export type RemoteBranchAction = 'remote-delete' | 'remote-restore' | 'remote-prune';

export interface GitClientDeps {
  apiBase: string;
  authFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  getAuthHeaders: () => HeadersInit;
}

/** repo: the target node, from the session repository's top folder (FR-GIT-020 AC-4); none for the session repository. */
export interface GitClient {
  summary(sessionId: string, signal?: AbortSignal, repo?: string): Promise<GitSummary>;
  status(sessionId: string, signal?: AbortSignal, repo?: string): Promise<GitStatus>;
  log(sessionId: string, q: { scope: LogScope; limit?: number; after?: string }, signal?: AbortSignal, repo?: string): Promise<GitLog>;
  commit(sessionId: string, sha: string, signal?: AbortSignal, repo?: string): Promise<GitCommitDetail>;
  diff(sessionId: string, q: DiffRequest, signal?: AbortSignal, repo?: string): Promise<GitDiff>;
  compare(sessionId: string, wt: boolean, signal?: AbortSignal, repo?: string): Promise<GitCompare>;
  branches(sessionId: string, signal?: AbortSignal, repo?: string): Promise<BranchList>;
  /** ref null: a switch to a new branch (FR-GIT-016 AC-4). */
  switchCheck(sessionId: string, ref: string | null, signal?: AbortSignal, repo?: string): Promise<SwitchCheck>;
  deleteCheck(sessionId: string, name: string, signal?: AbortSignal, repo?: string): Promise<DeleteCheck>;
  remoteDeleteCheck(sessionId: string, ref: string, signal?: AbortSignal, repo?: string): Promise<RemoteDeleteCheck>;
  repos(sessionId: string, rescan: boolean, signal?: AbortSignal): Promise<RepoTree>;
  repoStates(sessionId: string, signal?: AbortSignal): Promise<RepoStates>;
  submoduleCheck(sessionId: string, q: { repo?: string; all: boolean }, signal?: AbortSignal): Promise<SubmoduleCheck>;
  job(sessionId: string, jobId: string, signal?: AbortSignal): Promise<WriteJobStatus>;
  createBranch(sessionId: string, body: CreateBranchBody, repo?: string): Promise<JobStart>;
  switchBranch(sessionId: string, body: SwitchBranchBody, repo?: string): Promise<JobStart>;
  deleteBranch(sessionId: string, body: { name: string; sha: string; unique: number; head: string | null }, repo?: string): Promise<JobStart>;
  restoreBranch(sessionId: string, body: { name: string; sha: string; head: string | null; upstream: UpstreamConfig | null }, repo?: string): Promise<JobStart>;
  remoteBranch(sessionId: string, action: RemoteBranchAction, body: RemoteBranchBody, repo?: string): Promise<JobStart>;
  updateSubmodules(sessionId: string, body: { all: boolean; recursive: boolean; token: string }, repo?: string): Promise<JobStart>;
  /** REL-GIT-001 AC-4: a local write stops only with confirm, after the screen's warning. */
  abortJob(sessionId: string, jobId: string, confirm: boolean): Promise<WriteJobStatus>;
}

/** The window's reads of a node (FR-GIT-020 AC-1): the same client with repo set; the session repository's is the client itself. */
export function scopeGitClient(client: GitClient, repo: string): GitClient {
  if (!repo) return client;
  return {
    ...client,
    summary: (id, signal) => client.summary(id, signal, repo),
    status: (id, signal) => client.status(id, signal, repo),
    log: (id, q, signal) => client.log(id, q, signal, repo),
    commit: (id, sha, signal) => client.commit(id, sha, signal, repo),
    diff: (id, q, signal) => client.diff(id, q, signal, repo),
    compare: (id, wt, signal) => client.compare(id, wt, signal, repo),
  };
}

export function createGitClient(deps: GitClientDeps): GitClient {
  const answer = async <T>(res: Response): Promise<T> => {
    if (!res.ok) {
      let error: { code?: string; detail?: string; data?: Record<string, unknown> } | undefined;
      try { error = ((await res.json()) as { error?: typeof error }).error; } catch { /* keep the fallback code */ }
      throw new GitApiError(error?.code ?? 'GIT_FAILED', res.status, error?.detail, error?.data);
    }
    return await res.json() as T;
  };
  const url = (sessionId: string, route: string) => `${deps.apiBase}/sessions/${encodeURIComponent(sessionId)}/git/${route}`;
  const get = async <T>(sessionId: string, route: string, query: Record<string, string | number | boolean | undefined>, signal?: AbortSignal): Promise<T> => {
    const qs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== false)
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v === true ? '1' : String(v))}`)
      .join('&');
    return answer<T>(await deps.authFetch(`${url(sessionId, route)}${qs ? `?${qs}` : ''}`, { headers: deps.getAuthHeaders(), signal }));
  };
  const post = async <T>(sessionId: string, route: string, body: object, repo?: string): Promise<T> => answer<T>(await deps.authFetch(url(sessionId, route), {
    method: 'POST',
    headers: { ...(deps.getAuthHeaders() as Record<string, string>), 'Content-Type': 'application/json' },
    body: JSON.stringify(repo ? { ...body, repo } : body),
  }));
  return {
    summary: (id, signal, repo) => get(id, 'summary', { repo }, signal),
    status: (id, signal, repo) => get(id, 'status', { repo }, signal),
    log: (id, q, signal, repo) => get(id, 'log', { scope: q.scope, limit: q.limit, after: q.after, repo }, signal),
    commit: (id, sha, signal, repo) => get(id, `commit/${encodeURIComponent(sha)}`, { repo }, signal),
    diff: (id, q, signal, repo) => get(id, 'diff', { src: q.src, path: q.path, origPath: q.origPath, sha: q.sha, wt: q.wt, ignoreWs: q.ignoreWs, full: q.full, force: q.force, repo }, signal),
    compare: (id, wt, signal, repo) => get(id, 'compare', { wt, repo }, signal),
    branches: (id, signal, repo) => get(id, 'branches', { repo }, signal),
    switchCheck: (id, ref, signal, repo) => get(id, 'branches/switch-check', { ref: ref ?? undefined, repo }, signal),
    deleteCheck: (id, name, signal, repo) => get(id, 'branches/delete-check', { name, repo }, signal),
    remoteDeleteCheck: (id, ref, signal, repo) => get(id, 'branches/remote-delete-check', { ref, repo }, signal),
    repos: (id, rescan, signal) => get(id, 'repos', { rescan }, signal),
    repoStates: (id, signal) => get(id, 'repos/state', {}, signal),
    submoduleCheck: (id, q, signal) => get(id, 'submodules/check', { repo: q.repo, all: q.all }, signal),
    job: (id, jobId, signal) => get(id, `jobs/${encodeURIComponent(jobId)}`, {}, signal),
    createBranch: (id, body, repo) => post(id, 'branches', body, repo),
    switchBranch: (id, body, repo) => post(id, 'branches/switch', body, repo),
    deleteBranch: (id, body, repo) => post(id, 'branches/delete', body, repo),
    restoreBranch: (id, body, repo) => post(id, 'branches/restore', body, repo),
    remoteBranch: (id, action, body, repo) => post(id, `branches/${action}`, body, repo),
    updateSubmodules: (id, body, repo) => post(id, 'submodules/update', body, repo),
    abortJob: (id, jobId, confirm) => post(id, `jobs/${encodeURIComponent(jobId)}/abort`, confirm ? { confirm: true } : {}),
  };
}
