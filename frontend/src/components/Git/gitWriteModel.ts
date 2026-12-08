/**
 * What the Git window says about its writes: the job it follows, what a switch has to ask,
 * and the results and errors after a write. Pure, so the rules are tested without a DOM.
 *
 * @req FR-GIT-016 AC-5
 * @req FR-GIT-017 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9 AC-10 AC-11
 * @req FR-GIT-018 AC-3 AC-4 AC-6 AC-7
 * @req FR-GIT-020 AC-6
 * @req FR-GIT-022 AC-1 AC-2 AC-3 AC-6 AC-7 AC-8 AC-9
 * @req FR-GIT-024 AC-3 AC-7 AC-8
 * @req REL-GIT-001 AC-1 AC-3 AC-4 AC-7
 */
import type {
  CreateResult, DeleteCheck, GitLogCommit, JobError, RemoteDeleteCheck, RemoteDeleteResult, RemoteUrlState, SubmoduleResult,
  SubmoduleTarget, SwitchCheck, SwitchOutcome, SwitchResult, UpstreamResult, WriteJobKind, WriteJobStatus,
} from './gitApi.ts';
import { apiErrorLine } from '../../services/apiErrorMessages.ts';
import { t, tn, type MessageKey } from '../../i18n/i18n.ts';

/** One line of a notice or a confirmation: a sentence, then a list or git's own output. */
export interface NoticeLine { text: string; list?: string[]; pre?: string }

export const JOB_POLL_MS = 500;
/** REL-GIT-001 AC-4: after this the screen says the write is still running and offers to stop it. */
export const JOB_SLOW_MS = 30_000;
const JOB_RETRY_CAP_MS = 5_000;

export interface FollowJobDeps {
  read: () => Promise<WriteJobStatus>;
  onUpdate: (status: WriteJobStatus, slow: boolean) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  slowMs?: number;
  /** Stops following (the window went away); the job itself goes on. */
  signal?: AbortSignal;
}

/** REL-GIT-001 AC-7: the job is read by its ID until it ends; null when following stopped first. */
export async function followGitJob(deps: FollowJobDeps): Promise<WriteJobStatus | null> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); }));
  const now = deps.now ?? Date.now;
  const started = now();
  let failures = 0;
  for (;;) {
    if (deps.signal?.aborted) return null;
    let status: WriteJobStatus;
    try {
      status = await deps.read();
    } catch (e) {
      // AC-4: a read that fails does not lose the job and its Stop; only a job the server no longer has does.
      if (deps.signal?.aborted) return null;
      if ((e as { code?: unknown } | null)?.code === 'JOB_NOT_FOUND') throw e;
      failures += 1;
      await sleep(Math.min((deps.pollMs ?? JOB_POLL_MS) * 2 ** failures, JOB_RETRY_CAP_MS));
      continue;
    }
    failures = 0;
    if (deps.signal?.aborted) return null;
    deps.onUpdate(status, now() - started >= (deps.slowMs ?? JOB_SLOW_MS));
    if (status.state !== 'running') return status;
    await sleep(deps.pollMs ?? JOB_POLL_MS);
  }
}

const STEP_KEYS = {
  check: 'git.job.step.check', prepare: 'git.job.step.prepare', stash: 'git.job.step.stash', switch: 'git.job.step.switch',
  verify: 'git.job.step.verify', upstream: 'git.job.step.upstream', create: 'git.job.step.create', delete: 'git.job.step.delete',
  restore: 'git.job.step.restore', recheck: 'git.job.step.recheck', 'default-branch': 'git.job.step.defaultBranch',
  fetch: 'git.job.step.fetch', init: 'git.job.step.init', checkout: 'git.job.step.checkout',
} as const satisfies Record<string, MessageKey>;

const KIND_KEYS = {
  'branch-create': 'git.job.kind.branchCreate', 'branch-switch': 'git.job.kind.branchSwitch', 'branch-delete': 'git.job.kind.branchDelete',
  'branch-restore': 'git.job.kind.branchRestore', 'remote-branch-delete': 'git.job.kind.remoteBranchDelete',
  'remote-branch-restore': 'git.job.kind.remoteBranchRestore', 'remote-branch-prune': 'git.job.kind.remoteBranchPrune',
  'submodule-update': 'git.job.kind.submoduleUpdate',
} as const satisfies Record<WriteJobKind, MessageKey>;

const OP_KEYS = {
  merge: 'git.opName.merge', rebase: 'git.opName.rebase', cherryPick: 'git.opName.cherryPick', revert: 'git.opName.revert', bisect: 'git.opName.bisect',
} as const satisfies Record<string, MessageKey>;

const pick = <T extends Record<string, MessageKey>>(table: T, key: string | null | undefined): MessageKey | null =>
  (key && Object.hasOwn(table, key) ? table[key as keyof T] : null);
const short = (sha: unknown): string => (typeof sha === 'string' ? sha.slice(0, 7) : '');
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
export const shortRef = (ref: string): string => ref.replace(/^refs\/(?:heads|remotes)\//, '');
const commitLine = (c: GitLogCommit): string => `${c.sha.slice(0, 7)} ${c.subject}`;

export function jobKindLabel(kind: WriteJobKind): string {
  return t(KIND_KEYS[kind]);
}

/** REL-GIT-001 AC-7, FR-GIT-024 AC-7: the step, and for submodules the count done and the path now. */
export function jobProgressLines(s: WriteJobStatus): string[] {
  const step = pick(STEP_KEYS, s.step);
  const lines = [t(step ?? 'git.job.running')];
  if (s.total !== undefined) lines.push(t('git.job.count', { done: s.done ?? 0, total: s.total }));
  if (s.current) lines.push(t('git.job.current', { path: s.current }));
  return lines;
}

/** A server code in the screen's words. */
export function codeText(code: string): string {
  return apiErrorLine(code, undefined) ?? code;
}

/** The upstream step answers a code or git's own message (P2): a code is translated, a message shown as it is. */
export function upstreamErrorText(error: string | undefined): string {
  if (!error) return '';
  return /^[A-Z][A-Z0-9_]*$/.test(error) ? codeText(error) : error;
}

/** REL-GIT-001 AC-1, AC-3; FR-GIT-017 AC-4, AC-5, AC-9; FR-GIT-022 AC-2, AC-6 ~ AC-8: an error and what came with it. */
export function errorLines(e: JobError, kind?: WriteJobKind): NoticeLine[] {
  const data = e.data ?? {};
  if (e.code === 'OPERATION_IN_PROGRESS' && e.detail) {
    const op = pick(OP_KEYS, e.detail);
    return [{ text: t('git.switch.opInProgress', { op: op ? t(op) : e.detail }) }];
  }
  const first: NoticeLine = { text: codeText(e.code) };
  // The field an INVALID_INPUT names is for the log, not for the user.
  if (e.detail && e.code !== 'INVALID_INPUT') first.pre = e.detail;
  const list = [...strings(data.files), ...strings(data.submodules)];
  if (list.length) first.list = list;
  const lines = [first];
  // FR-GIT-022 AC-7, AC-8: after a failed sign-in the remote is not read again, so the sign-in is what is said.
  if (e.code === 'REMOTE_PARTIAL' && data.cause === 'REMOTE_AUTH_FAILED') lines.push({ text: codeText('REMOTE_AUTH_FAILED') });
  if (typeof data.worktree === 'string') lines.push({ text: t('git.why.worktree', { path: data.worktree }) });
  const stash = data.stash as { sha?: unknown; message?: unknown } | undefined;
  if (stash && typeof stash.sha === 'string') lines.push({ text: t('git.switch.stashMade', { message: String(stash.message ?? ''), sha: short(stash.sha) }) });
  if (typeof data.url === 'string') lines.push({ text: t('git.remote.url', { url: data.url }) });
  if (typeof data.target === 'string') lines.push({ text: t('git.remote.aliasTarget', { target: data.target }) });
  const urls = Array.isArray(data.urls) ? (data.urls as RemoteUrlState[]).filter((u) => typeof u?.url === 'string') : [];
  if (e.code === 'REMOTE_PARTIAL' && urls.length) {
    // FR-GIT-022 AC-8: a delete took where the branch is gone; a restore where it is at the sha pushed.
    const failed = urls.filter((u) => (kind === 'remote-branch-delete' ? u.sha !== null : u.sha !== data.sha));
    lines.push({ text: t('git.remote.failedUrls'), list: failed.map((u) => u.url) });
  } else if (urls.length) lines.push({ text: t('git.remote.urls'), list: urls.map((u) => u.url) });
  return lines;
}

/** REL-GIT-001 AC-3, AC-4: lock files git left behind; they are never removed. */
export function lockLines(s: WriteJobStatus): NoticeLine[] {
  return s.lockFiles?.length ? [{ text: t('git.job.lockFiles'), list: s.lockFiles }] : [];
}

/** FR-GIT-017 AC-4: a stash the write made before it failed or was stopped, unless the error names it already. */
export function keptStashLines(s: WriteJobStatus | null, e?: JobError): NoticeLine[] {
  const stash = s?.kept?.stash as { sha?: unknown; message?: unknown } | undefined;
  if (!stash || typeof stash.sha !== 'string') return [];
  if ((e?.data?.stash as { sha?: unknown } | undefined)?.sha === stash.sha) return [];
  return [{ text: t('git.switch.stashMade', { message: String(stash.message ?? ''), sha: short(stash.sha) }) }];
}

/**
 * FR-GIT-022 AC-8, AC-9: after a delete only some push URLs took, the URLs that kept the branch refuse
 * its restore; when every URL has the branch at the sha again, it is restored.
 */
export function restoredEverywhere(e: JobError, sha: string): boolean {
  const urls = e.data?.urls;
  return e.code === 'REMOTE_PARTIAL' && Array.isArray(urls) && urls.length > 0 && urls.every((u) => (u as RemoteUrlState | null)?.sha === sha);
}

/** REL-GIT-001 AC-4: after git was stopped, where HEAD is now, and whether a process it started may be left. */
export function stopLines(s: WriteJobStatus): NoticeLine[] {
  const lines: NoticeLine[] = [];
  const head = s.after?.head;
  if (head?.sha) lines.push({ text: t('git.job.afterHead', { head: head.ref ? `${shortRef(head.ref)} (${short(head.sha)})` : short(head.sha) }) });
  if (s.allEnded === false) lines.push({ text: t('git.job.notAllEnded') });
  return lines;
}

export interface SwitchPlan {
  /** AC-6, AC-9: why the switch cannot run. */
  blocked: NoticeLine[] | null;
  /** AC-8: sessions running a coding agent here. */
  agents: string[];
  /** AC-7: leaving a detached HEAD no ref holds. */
  unreachable: boolean;
  /** AC-3: 0 switches without asking about changes. */
  changes: number;
  /** AC-4: submodules with changes: a stash cannot hold them. */
  stashBlocked: string[];
}

/** FR-GIT-017 AC-3 ~ AC-9: what has to be asked before a switch, or why it cannot run. */
export function planSwitch(c: SwitchCheck): SwitchPlan {
  const blocked: NoticeLine[] = [];
  if (c.operation) blocked.push(...errorLines({ code: 'OPERATION_IN_PROGRESS', detail: c.operation }));
  if (c.changes.conflicted) blocked.push({ text: codeText('CONFLICTED_FILES') });
  if (c.target?.worktree) blocked.push({ text: codeText('BRANCH_CHECKED_OUT') }, { text: t('git.why.worktree', { path: c.target.worktree }) });
  return {
    blocked: blocked.length ? blocked : null,
    agents: c.agents.map((a) => a.name),
    unreachable: c.detachedUnreachable,
    changes: c.changes.total,
    stashBlocked: c.submodules,
  };
}

/** FR-GIT-017 AC-4, AC-10, AC-11: what the switch did besides moving HEAD. */
function switchOutcomeLines(o: Partial<SwitchOutcome>): NoticeLine[] {
  const lines: NoticeLine[] = [];
  if (o.hookError !== undefined) lines.push({ text: t('git.switch.hookError'), ...(o.hookError ? { pre: o.hookError } : {}) });
  if (o.notUpdated?.length) lines.push({ text: tn('git.switch.notUpdated', o.notUpdated.length), list: o.notUpdated });
  if (o.unverified) lines.push({ text: t('git.switch.unverified') });
  if (o.submodules?.length) lines.push({ text: t('git.switch.submodules'), list: o.submodules });
  // AC-4: the stash is named by its message and sha, never stash@{n}, and stays where it is.
  if (o.stash) lines.push({ text: t('git.switch.stashKept', { message: o.stash.message, sha: short(o.stash.sha) }) });
  return lines;
}

function upstreamNotSet(u: { ref: string; error?: string }): NoticeLine {
  const why = upstreamErrorText(u.error);
  return { text: t('git.upstream.notSet', { ref: u.ref }), ...(why ? { pre: why } : {}) };
}

/** FR-GIT-017 AC-2, AC-4, AC-10, AC-11; FR-GIT-020 AC-6 (a switch inside a submodule). */
export function switchResultLines(r: SwitchResult, ctx: { check: SwitchCheck; submodule: boolean }): NoticeLine[] {
  const lines: NoticeLine[] = [{ text: t('git.switch.done', { branch: r.branch }) }];
  if (r.upstream) lines.push(r.upstream.set ? { text: t('git.switch.tracking', { branch: r.branch, upstream: r.upstream.ref }) } : upstreamNotSet(r.upstream));
  const target = ctx.check.target;
  if (r.upstreamDiffers && target) {
    lines.push({ text: t('git.switch.upstreamDiffers', { branch: r.branch, upstream: shortRef(target.upstream ?? ''), chosen: shortRef(target.ref) }) });
  }
  lines.push(...switchOutcomeLines(r));
  if (ctx.submodule) lines.push({ text: t('git.switch.parentSees') });
  return lines;
}

/** FR-GIT-016 AC-4, AC-5: what was made, its upstream, and the switch when there was one. */
export function createResultLines(r: CreateResult, ctx: { submodule: boolean }): NoticeLine[] {
  const lines: NoticeLine[] = [{ text: t(r.switched ? 'git.create.doneSwitched' : 'git.create.done', { branch: r.branch, sha: short(r.sha) }) }];
  const up: UpstreamResult | undefined = r.upstream;
  if (up) lines.push(up.set ? { text: t('git.create.upstreamSet', { ref: up.ref }) } : upstreamNotSet(up));
  if (r.switched) {
    lines.push(...switchOutcomeLines(r));
    if (ctx.submodule) lines.push({ text: t('git.switch.parentSees') });
  }
  return lines;
}

/** FR-GIT-018 AC-3, AC-4, AC-6: the first delete confirmation. */
export function deleteCheckLines(c: DeleteCheck): NoticeLine[] {
  const lines: NoticeLine[] = [];
  const last = c.commits[0];
  if (last) lines.push({ text: t('git.delete.last', { sha: short(last.sha), subject: last.subject }) });
  lines.push({ text: c.upstream ? t('git.delete.upstream', { upstream: c.upstream.name }) : t('git.branches.noUpstream') });
  if (c.unique) lines.push({ text: tn('git.delete.unique', c.unique), list: c.commits.map(commitLine) });
  if (c.upstream && !c.upstream.gone) lines.push({ text: t('git.delete.upstreamNote', { upstream: c.upstream.name }) });
  if (c.base) lines.push({ text: t('git.delete.baseNote') });
  return lines;
}

/** FR-GIT-022 AC-1, AC-3: the first confirmation of a remote delete, as of the last fetch. */
export function remoteDeleteLines(c: RemoteDeleteCheck): NoticeLine[] {
  return [
    { text: t('git.remoteDelete.asOfFetch') },
    { text: t('git.remoteDelete.remote', { remote: c.remote }) },
    { text: t('git.remoteDelete.branch', { branch: c.name }) },
    { text: t('git.delete.last', { sha: short(c.sha), subject: c.subject }) },
    ...(c.upstreamOf.length ? [{ text: t('git.remoteDelete.upstreamOf'), list: c.upstreamOf }] : []),
    c.unique
      ? { text: tn('git.remoteDelete.unique', c.unique), ...(c.commits.length ? { list: c.commits.map(commitLine) } : {}) }
      : { text: t('git.remoteDelete.uniqueNone') },
    { text: t('git.remoteDelete.prNote') },
  ];
}

/** FR-GIT-022 AC-8, AC-9 */
export function remoteDeleteDoneLines(r: RemoteDeleteResult): NoticeLine[] {
  return [
    { text: t('git.remoteDelete.done', { remote: r.remote, branch: r.branch, sha: short(r.sha) }) },
    ...(r.trackingRef ? [{ text: t('git.remoteDelete.trackingLeft', { ref: shortRef(r.trackingRef) }) }] : []),
  ];
}

/** FR-GIT-024 AC-3: what the run does to a target, or why it is left out. */
export function submoduleTargetLines(x: SubmoduleTarget): NoticeLine {
  if (x.skip) return { text: t('git.sub.excluded', { path: x.path, reason: codeText(x.skip) }) };
  const notes: string[] = [];
  if (x.condition === 'uninitialized') notes.push(t('git.sub.cond.uninitialized'));
  else if (x.condition === 'incomplete') notes.push(t('git.sub.cond.incomplete'));
  else notes.push(t('git.sub.cond.ready', { head: short(x.head), recorded: short(x.recorded) }));
  if (x.unreachable) notes.push(t('git.sub.unreachable', { head: short(x.head) }));
  if (x.branch) notes.push(t('git.sub.branchKept', { branch: x.branch }));
  return { text: x.path, list: notes };
}

/** FR-GIT-024 AC-8: success, skipped (why) or failed (git's message) for each submodule. */
export function submoduleResultLines(results: SubmoduleResult[]): NoticeLine[] {
  const count = (o: SubmoduleResult['outcome']) => results.filter((r) => r.outcome === o).length;
  const lines: NoticeLine[] = [{ text: t('git.sub.done', { ok: count('success'), skipped: count('skipped'), failed: count('failed') }) }];
  for (const r of results) {
    const reason = r.reason ? codeText(r.reason) : '';
    if (r.outcome === 'success') lines.push({ text: t('git.sub.success', { path: r.path }) });
    else if (r.outcome === 'skipped') lines.push({ text: t('git.sub.skipped', { path: r.path, reason }) });
    else lines.push({ text: t('git.sub.failed', { path: r.path, reason }), ...(r.message ? { pre: r.message } : {}), ...(r.files?.length ? { list: r.files } : {}) });
    if (r.differing?.length) lines.push({ text: t('git.sub.differing', { path: r.path }), list: r.differing });
  }
  return lines;
}
