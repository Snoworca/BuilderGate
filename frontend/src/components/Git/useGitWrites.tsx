/**
 * The Git window's writes: the confirmations each one asks, the job it starts and follows by its
 * ID, the strip of writes in progress with Stop, and the notices with what came out and what can
 * be undone. A write into a repository the window only reads is refused before anything is sent.
 *
 * @req FR-GIT-016 AC-1 AC-2 AC-3 AC-4 AC-5
 * @req FR-GIT-017 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9 AC-10 AC-11
 * @req FR-GIT-018 AC-3 AC-4 AC-5 AC-6 AC-7
 * @req FR-GIT-020 AC-6
 * @req FR-GIT-022 AC-1 AC-3 AC-4 AC-6 AC-8 AC-9
 * @req FR-GIT-023 AC-1
 * @req FR-GIT-024 AC-2 AC-3 AC-7 AC-8 AC-9
 * @req REL-GIT-001 AC-1 AC-2 AC-3 AC-4 AC-7
 * @req NFR-GIT-003 AC-1 AC-2 AC-3
 */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  GitApiError, type BranchList, type CreateResult, type DeleteCheck, type DeleteResult, type GitClient, type JobError, type JobStart,
  type LocalBranch, type RemoteDeleteCheck, type RemoteDeleteResult, type RemoteRestoreResult, type RestoreResult, type SubmoduleCheck,
  type SubmoduleResult, type SwitchCheck, type SwitchMode, type SwitchResult, type WriteJobKind, type WriteJobStatus,
} from './gitApi.ts';
import { filterLocalBranches, type CreateStart } from './gitBranchModel.ts';
import type { SubmoduleRun } from './gitRepoTreeModel.ts';
import {
  codeText, createResultLines, deleteCheckLines, errorLines, followGitJob, jobKindLabel, jobProgressLines, keptStashLines, lockLines, planSwitch,
  remoteDeleteDoneLines, remoteDeleteLines, restoredEverywhere, shortRef, stopLines, submoduleResultLines, submoduleTargetLines, switchResultLines, upstreamErrorText,
  type NoticeLine,
} from './gitWriteModel.ts';
import { WindowDialog } from '../dialog/WindowDialog.tsx';
import { Button, DialogFooter } from '../ui';
import { Icon } from '../common';
import { t, tn } from '../../i18n/i18n.ts';
import './gitViewer.css';

/** The ID of a remote ref and a local branch, as the branch area and the menus hand them over. */
export interface BranchTarget { name: string; ref: string }

export interface GitWritesInput {
  sessionId: string;
  client: GitClient;
  /** The target node ('' the session repository). */
  repo: string;
  /** FR-GIT-023 AC-1: the target's git directory is outside the session repository. */
  readOnly: boolean;
  /** FR-GIT-020 AC-6: the target is a submodule. */
  submodule: boolean;
  /** The HEAD the window shows (REL-GIT-001 AC-2). */
  head: string | null;
  /** A write ended: the window reads again (REL-GIT-001 AC-8). */
  onWritten: (kind: WriteJobKind) => void;
  timing?: { pollMs?: number; slowMs?: number };
  /** The Git window's own store, kept while the window is open; without one the writes end with the hook. */
  store?: GitWritesStore;
}

export interface GitWrites {
  create: (start: CreateStart) => void;
  switchTo: (ref: string) => void;
  /** FR-GIT-017 AC-1: the chip menu's Switch branch: a picker of the local branches. */
  pick: () => void;
  remove: (branch: BranchTarget) => void;
  removeRemote: (branch: BranchTarget) => void;
  submodules: (run: SubmoduleRun) => void;
  notify: (lines: NoticeLine[]) => void;
  element: ReactNode;
}

interface AskAction { label: string; value: string; variant?: 'primary' | 'danger'; disabled?: boolean; needsInput?: boolean }
interface AskSpec {
  title: string;
  lines: NoticeLine[];
  actions: AskAction[];
  /** Close instead of Cancel when nothing can be done. */
  cancel?: string;
  /** FR-GIT-022 AC-4: the name to type before the action turns on. */
  input?: { label: string; expect: string };
  check?: { label: string; initial: boolean };
}
interface AskAnswer { value: string; checked: boolean }
interface NoticeAction { label: string; run: () => Promise<boolean> }
interface Notice { id: number; lines: NoticeLine[]; actions: NoticeAction[] }
interface Job { id: string; kind: WriteJobKind; status: WriteJobStatus | null; slow: boolean; inDialog: boolean; stopping: boolean }
type Outcome =
  | { state: 'succeeded'; result: unknown; status: WriteJobStatus }
  | { state: 'failed'; error: JobError; status: WriteJobStatus | null }
  | { state: 'aborted'; status: WriteJobStatus }
  | { state: 'lost' };

interface AskEntry { id: number; spec: AskSpec; done: (a: AskAnswer | null) => void }
interface CreateState { start: CreateStart; repo: string | undefined; head: string | null; busy: boolean; error: NoticeLine[] | null }

export interface GitWritesState {
  asks: AskEntry[];
  notices: Notice[];
  jobs: Job[];
  creating: CreateState | null;
  picking: { load: () => Promise<BranchList> } | null;
  acting: number | null;
}

/**
 * FR-GIT-018 AC-7, FR-GIT-022 AC-9, REL-GIT-001 AC-4, AC-7: what the writes show and the jobs they
 * follow. The Git window keeps one while it is open, so a window drawn again (minimized, another
 * workspace, the tray) shows its writes in progress with Stop and its notices; closing it disposes it.
 */
export interface GitWritesStore {
  get(): GitWritesState;
  set<K extends keyof GitWritesState>(key: K, next: GitWritesState[K] | ((value: GitWritesState[K]) => GitWritesState[K])): void;
  subscribe(listener: () => void): () => void;
  /** Ends the following of the jobs. */
  life: AbortController;
  seq: number;
  /** The input of the hook drawn last. */
  input: GitWritesInput | null;
}

export function createGitWritesStore(): GitWritesStore {
  let state: GitWritesState = { asks: [], notices: [], jobs: [], creating: null, picking: null, acting: null };
  const listeners = new Set<() => void>();
  return {
    get: () => state,
    set(key, next) {
      const value = typeof next === 'function' ? (next as (v: GitWritesState[typeof key]) => GitWritesState[typeof key])(state[key]) : next;
      if (value === state[key]) return;
      state = { ...state, [key]: value };
      for (const l of [...listeners]) l();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    life: new AbortController(),
    seq: 0,
    input: null,
  };
}

/** The Git window closed: its jobs are no longer followed. */
export function disposeGitWritesStore(store: GitWritesStore): void {
  store.life.abort();
}

const MAX_NOTICES = 5;
const short = (sha: string | null | undefined): string => (sha ?? '').slice(0, 7);

function jobErrorOf(e: unknown): JobError {
  if (e instanceof GitApiError) return { code: e.code, ...(e.detail ? { detail: e.detail } : {}), ...(e.data ? { data: e.data } : {}) };
  return { code: 'GIT_FAILED', ...(e instanceof Error && e.message ? { detail: e.message } : {}) };
}

function keptResults(s: WriteJobStatus | null): SubmoduleResult[] {
  const list = s?.kept?.submodules;
  return Array.isArray(list) ? (list as SubmoduleResult[]) : [];
}

function Lines({ lines }: { lines: NoticeLine[] }) {
  return (
    <>
      {lines.map((l, i) => (
        <div key={i} className="git-line">
          <p>{l.text}</p>
          {l.list && l.list.length > 0 && <ul>{l.list.map((x, k) => <li key={k}>{x}</li>)}</ul>}
          {l.pre && <pre>{l.pre}</pre>}
        </div>
      ))}
    </>
  );
}

function useEscape(active: boolean, onEscape: () => void) {
  const ref = useRef(onEscape);
  ref.current = onEscape;
  return useMemo(() => ({
    active,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return false;
      ref.current();
      return true;
    },
  }), [active]);
}

const DIALOG_RECT = { x: 200, y: 120, width: 480, height: 260 };
const DIALOG_MIN = { width: 360, height: 160 };

/** NFR-GIT-003 AC-2: Cancel has the focus, Escape cancels, the focus stays in the dialog. */
function GitAskDialog({ spec, onDone }: { spec: AskSpec; onDone: (a: AskAnswer | null) => void }) {
  const id = useId();
  const [typed, setTyped] = useState('');
  const [checked, setChecked] = useState(spec.check?.initial ?? false);
  const capture = useEscape(true, () => onDone(null));
  return (
    <WindowDialog
      fitContent
      dialogId={`git-ask-${id}`}
      title={spec.title}
      mode="modal"
      role="alertdialog"
      ariaDescribedBy={`${id}-body`}
      defaultRect={DIALOG_RECT}
      minSize={DIALOG_MIN}
      onClose={() => onDone(null)}
      showCloseButton={false}
      resizable={false}
      persistGeometry={false}
      surfaceClassName="git-ask"
      keyboardCapture={capture}
    >
      <div className="git-ask-body" id={`${id}-body`}>
        <Lines lines={spec.lines} />
        {spec.input && (
          <label className="git-ask-field">
            <span>{spec.input.label}</span>
            <input type="text" value={typed} autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
          </label>
        )}
        {spec.check && (
          <label className="git-check">
            <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
            {spec.check.label}
          </label>
        )}
      </div>
      <DialogFooter>
        <Button variant="secondary" autoFocus onClick={() => onDone(null)}>{spec.cancel ?? t('common.cancel')}</Button>
        {spec.actions.map((a) => (
          <Button
            key={a.value}
            variant={a.variant ?? 'secondary'}
            disabled={a.disabled || (a.needsInput && typed !== spec.input?.expect)}
            onClick={() => onDone({ value: a.value, checked })}
          >
            {a.label}
          </Button>
        ))}
      </DialogFooter>
    </WindowDialog>
  );
}

function JobRow({ job, onStop }: { job: Job; onStop: (job: Job) => void }) {
  const lines = job.status ? jobProgressLines(job.status) : [t('git.job.running')];
  return (
    <div className="git-job" data-job={job.id}>
      <span className="git-job-kind">{jobKindLabel(job.kind)}</span>
      {lines.map((l, i) => <span key={i} className="git-muted">{l}</span>)}
      {job.slow && <span className="git-job-slow">{t('git.job.slow')}</span>}
      {job.slow && job.status?.abortable && !job.stopping && (
        <button type="button" className="git-btn" onClick={() => onStop(job)}>{t('git.job.abort')}</button>
      )}
    </div>
  );
}

/** FR-GIT-016 AC-2 ~ AC-5: the name, Switch after creating on, and the errors inside; it stays open until the branch is made. */
function GitCreateDialog({ state, job, onSubmit, onCancel, onStop }: {
  state: CreateState; job: Job | null; onSubmit: (name: string, switchOn: boolean) => void; onCancel: () => void; onStop: (job: Job) => void;
}) {
  const id = useId();
  const [name, setName] = useState('');
  const [switchOn, setSwitchOn] = useState(true);
  const capture = useEscape(true, () => { if (!state.busy) onCancel(); });
  const ready = !state.busy && name.trim() !== '';
  const submit = () => { if (ready) onSubmit(name.trim(), switchOn); };
  return (
    <WindowDialog
      fitContent
      dialogId={`git-create-${id}`}
      title={t('git.create.title')}
      mode="modal"
      role="dialog"
      ariaDescribedBy={`${id}-body`}
      defaultRect={DIALOG_RECT}
      minSize={DIALOG_MIN}
      onClose={() => { if (!state.busy) onCancel(); }}
      showCloseButton={false}
      resizable={false}
      persistGeometry={false}
      surfaceClassName="git-ask"
      keyboardCapture={capture}
    >
      <div className="git-ask-body" id={`${id}-body`}>
        <p>{t('git.create.start', { start: state.start.label })}</p>
        {state.start.tracks && <p>{t('git.create.remoteNote', { ref: state.start.tracks })}</p>}
        <label className="git-ask-field">
          <span>{t('git.create.name')}</span>
          <input
            type="text"
            value={name}
            autoFocus
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
          />
        </label>
        <label className="git-check">
          <input type="checkbox" checked={switchOn} onChange={(e) => setSwitchOn(e.target.checked)} />
          {t('git.create.switch')}
        </label>
        {state.error && <div className="git-ask-error" role="alert"><Lines lines={state.error} /></div>}
        {job && <div className="git-jobs git-jobs-inline" role="status" aria-label={t('git.job.list')}><JobRow job={job} onStop={onStop} /></div>}
      </div>
      <DialogFooter>
        <Button variant="secondary" disabled={state.busy} onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!ready} onClick={submit}>{t('git.create.ok')}</Button>
      </DialogFooter>
    </WindowDialog>
  );
}

/** FR-GIT-017 AC-1: the local branches but the current one, with a filter. */
function GitPickDialog({ load, onPick, onCancel }: { load: () => Promise<BranchList>; onPick: (ref: string) => void; onCancel: () => void }) {
  const id = useId();
  const [list, setList] = useState<LocalBranch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [sel, setSel] = useState<string | null>(null);
  const capture = useEscape(true, onCancel);
  useEffect(() => {
    let live = true;
    load().then((b) => { if (live) setList(b.local.filter((x) => !x.current)); }, (e) => { if (live) setError(codeText(jobErrorOf(e).code)); });
    return () => { live = false; };
  }, [load]);
  const shown = filterLocalBranches(list ?? [], filter);
  const active = shown.find((b) => b.ref === sel) ?? shown[0] ?? null;
  const optionId = (ref: string) => `${id}-${ref}`;
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') { e.preventDefault(); if (active) onPick(active.ref); return; }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const at = active ? shown.indexOf(active) : -1;
    const next = shown[Math.min(shown.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)))];
    if (next) setSel(next.ref);
  };
  return (
    <WindowDialog
      fitContent
      dialogId={`git-pick-${id}`}
      title={t('git.pick.title')}
      mode="modal"
      role="dialog"
      defaultRect={DIALOG_RECT}
      minSize={DIALOG_MIN}
      onClose={onCancel}
      showCloseButton={false}
      resizable={false}
      persistGeometry={false}
      surfaceClassName="git-ask"
      keyboardCapture={capture}
    >
      <div className="git-ask-body">
        <input
          type="search"
          className="git-nav-filter"
          aria-label={t('git.pick.filter')}
          placeholder={t('git.pick.filter')}
          aria-controls={`${id}-list`}
          aria-activedescendant={active ? optionId(active.ref) : undefined}
          autoFocus
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          onKeyDown={onKeyDown}
        />
        {error && <p className="git-ask-error" role="alert">{error}</p>}
        {list && list.length === 0 && <p className="git-muted">{t('git.pick.none')}</p>}
        {list && list.length > 0 && shown.length === 0 && <p className="git-muted">{t('git.branches.empty')}</p>}
        <div className="git-pick-list" role="listbox" id={`${id}-list`} aria-label={t('git.pick.list')}>
          {shown.map((b) => (
            <div
              key={b.ref}
              id={optionId(b.ref)}
              role="option"
              aria-selected={b === active}
              className="git-pick-option"
              title={`${b.sha.slice(0, 7)} ${b.subject}`}
              onClick={() => setSel(b.ref)}
              onDoubleClick={() => onPick(b.ref)}
            >
              {b.name}
            </div>
          ))}
        </div>
      </div>
      <DialogFooter>
        <Button variant="secondary" onClick={onCancel}>{t('common.cancel')}</Button>
        <Button variant="primary" disabled={!active} onClick={() => { if (active) onPick(active.ref); }}>{t('git.pick.ok')}</Button>
      </DialogFooter>
    </WindowDialog>
  );
}

export function useGitWrites(input: GitWritesInput): GitWrites {
  const [own] = useState(createGitWritesStore);
  const store = input.store ?? own;
  store.input = input;
  // Without the window's store, the writes end with the hook.
  useEffect(() => {
    if (store !== own) return undefined;
    const c = new AbortController();
    own.life = c;
    return () => c.abort();
  }, [store, own]);
  const { asks, notices, jobs, creating, picking, acting } = useSyncExternalStore(store.subscribe, store.get);
  const setNotices = (next: (v: Notice[]) => Notice[]) => store.set('notices', next);
  const setCreating = (next: CreateState | null) => store.set('creating', next);
  const setPicking = (next: GitWritesState['picking']) => store.set('picking', next);
  const setActing = (next: number | null) => store.set('acting', next);

  const api = useMemo(() => {
    const p = () => store.input as GitWritesInput;
    const setAsks = (next: (v: AskEntry[]) => AskEntry[]) => store.set('asks', next);
    const setNotices = (next: (v: Notice[]) => Notice[]) => store.set('notices', next);
    const setJobs = (next: (v: Job[]) => Job[]) => store.set('jobs', next);
    const setCreating = (next: CreateState | null | ((c: CreateState | null) => CreateState | null)) => store.set('creating', next);
    const setPicking = (next: GitWritesState['picking']) => store.set('picking', next);
    const repoArg = () => p().repo || undefined;
    const ask = (spec: AskSpec) => new Promise<AskAnswer | null>((resolve) => {
      const id = ++store.seq;
      setAsks((list) => [...list, { id, spec, done: (a) => { setAsks((l) => l.filter((x) => x.id !== id)); resolve(a); } }]);
    });
    const notify = (lines: NoticeLine[], actions: NoticeAction[] = []) => setNotices((list) => {
      const next = [...list, { id: ++store.seq, lines, actions }];
      // FR-GIT-018 AC-7: a notice that can still undo something stays until it is closed.
      while (next.length > MAX_NOTICES) {
        const old = next.findIndex((n) => n.actions.length === 0);
        if (old < 0) break;
        next.splice(old, 1);
      }
      return next;
    });
    const readOnlyRefused = () => {
      if (!p().readOnly) return false;
      notify([{ text: codeText('REPO_READ_ONLY') }]);
      return true;
    };
    const freshHead = async (repo: string | undefined): Promise<string | null> => {
      try {
        const s = await p().client.summary(p().sessionId, undefined, repo);
        return s.repo ? s.head : null;
      } catch {
        return p().head;
      }
    };
    const freshStart = async (start: CreateStart, repo: string | undefined): Promise<string> => {
      if (!start.start.startsWith('refs/')) return start.startSha;
      try {
        const list = await p().client.branches(p().sessionId, undefined, repo);
        return [...list.local, ...list.remote].find((b) => b.ref === start.start)?.sha ?? start.startSha;
      } catch {
        return start.startSha;
      }
    };

    /** REL-GIT-001 AC-7: the job's ID at once, then its state by that ID until it ends. */
    const run = async (kind: WriteJobKind, start: () => Promise<JobStart>, inDialog = false): Promise<Outcome> => {
      let jobId: string;
      try {
        jobId = (await start()).jobId;
      } catch (e) {
        return { state: 'failed', error: jobErrorOf(e), status: null };
      }
      setJobs((list) => [...list, { id: jobId, kind, status: null, slow: false, inDialog, stopping: false }]);
      const { sessionId, client, timing } = p();
      const signal = store.life.signal;
      let final: WriteJobStatus | null = null;
      try {
        final = await followGitJob({
          read: () => client.job(sessionId, jobId, signal),
          onUpdate: (status, slow) => setJobs((list) => list.map((j) => (j.id === jobId ? { ...j, status, slow } : j))),
          pollMs: timing?.pollMs,
          slowMs: timing?.slowMs,
          signal,
        });
      } catch {
        final = null;
      }
      if (signal.aborted) return { state: 'lost' };
      setJobs((list) => list.filter((j) => j.id !== jobId));
      p().onWritten(kind);
      if (!final) {
        notify([{ text: t('git.job.lost') }]);
        return { state: 'lost' };
      }
      if (final.state === 'succeeded') return { state: 'succeeded', result: final.result, status: final };
      if (final.state === 'aborted') return { state: 'aborted', status: final };
      return { state: 'failed', error: final.error ?? { code: 'GIT_FAILED' }, status: final };
    };
    const failureLines = (out: Outcome, kind: WriteJobKind): NoticeLine[] => {
      // FR-GIT-017 AC-4: a stash made before the end is named; REL-GIT-001 AC-4: so is the state after a stop.
      if (out.state === 'failed') return [...errorLines(out.error, kind), ...keptStashLines(out.status, out.error), ...(out.status ? [...stopLines(out.status), ...lockLines(out.status)] : [])];
      if (out.state === 'aborted') return [{ text: t('git.job.aborted') }, ...keptStashLines(out.status), ...stopLines(out.status), ...lockLines(out.status)];
      return [];
    };
    const report = (out: Outcome, kind: WriteJobKind) => {
      const lines = failureLines(out, kind);
      if (lines.length) notify(lines);
    };
    const isStale = (out: Outcome) => out.state === 'failed' && out.error.code === 'STALE';

    /** REL-GIT-001 AC-4: a local write warns that the tree can be left half changed, and stops only when confirmed. */
    const stop = async (job: Job) => {
      const confirm = job.status?.confirmAbort ?? true;
      if (confirm && !await ask({
        title: t('git.job.abortTitle'),
        lines: [{ text: t('git.job.abortWarn') }],
        actions: [{ label: t('git.job.abort'), value: 'stop', variant: 'danger' }],
      })) return;
      setJobs((list) => list.map((j) => (j.id === job.id ? { ...j, stopping: true } : j)));
      try {
        await p().client.abortJob(p().sessionId, job.id, confirm);
      } catch (e) {
        setJobs((list) => list.map((j) => (j.id === job.id ? { ...j, stopping: false } : j)));
        notify(errorLines(jobErrorOf(e)));
      }
    };

    /** FR-GIT-017 AC-3 ~ AC-9: the mode to switch with, or null when it is cancelled or cannot run. */
    const askSwitch = async (check: SwitchCheck): Promise<SwitchMode | null> => {
      const plan = planSwitch(check);
      if (plan.blocked) {
        await ask({ title: t('git.switch.blockedTitle'), lines: plan.blocked, actions: [], cancel: t('common.close') });
        return null;
      }
      if (plan.unreachable && !await ask({
        title: t('git.switch.unreachableTitle'),
        lines: [{ text: t('git.switch.unreachable', { sha: short(check.head.sha) }) }],
        actions: [{ label: t('git.switch.continue'), value: 'go', variant: 'danger' }],
      })) return null;
      if (plan.agents.length && !await ask({
        title: t('git.switch.agentsTitle'),
        lines: [{ text: t('git.switch.agents'), list: plan.agents }],
        actions: [{ label: t('git.switch.continue'), value: 'go', variant: 'primary' }],
      })) return null;
      if (!plan.changes) return 'clean';
      const a = await ask({
        title: t('git.switch.changesTitle'),
        lines: [
          { text: tn('git.switch.changes', plan.changes) },
          ...(plan.stashBlocked.length ? [{ text: t('git.switch.stashBlocked'), list: plan.stashBlocked }] : []),
          { text: t('git.switch.stashNote') },
        ],
        actions: [
          { label: t('git.switch.carry'), value: 'carry', variant: 'primary' },
          { label: t('git.switch.stash'), value: 'stash', disabled: plan.stashBlocked.length > 0 },
        ],
      });
      return a ? (a.value as SwitchMode) : null;
    };

    const switchTo = async (ref: string, repo = repoArg(), attempt = 0): Promise<void> => {
      if (readOnlyRefused()) return;
      const { client, sessionId } = p();
      let check: SwitchCheck;
      try {
        check = await client.switchCheck(sessionId, ref, undefined, repo);
      } catch (e) {
        notify(errorLines(jobErrorOf(e)));
        return;
      }
      const mode = await askSwitch(check);
      if (!mode) return;
      const target = check.target;
      if (!target) {
        notify([{ text: codeText('BRANCH_NOT_FOUND') }]);
        return;
      }
      const out = await run('branch-switch', () => client.switchBranch(sessionId, { ref: target.ref, sha: target.sha, head: check.head.sha, token: check.token, mode }, repo));
      // AC-2 of REL-GIT-001: the screen was behind; the switch is checked and asked again.
      if (isStale(out) && attempt < 2) return switchTo(ref, repo, attempt + 1);
      if (out.state === 'succeeded') notify(switchResultLines(out.result as SwitchResult, { check, submodule: p().submodule }));
      else report(out, 'branch-switch');
    };

    const submitCreate = async (state: CreateState, name: string, switchOn: boolean) => {
      const { client, sessionId } = p();
      const fail = (error: NoticeLine[] | null, head = state.head, startSha = state.start.startSha) => setCreating((c) => c && { ...c, busy: false, error, head, start: { ...c.start, startSha } });
      setCreating((c) => c && { ...c, busy: true, error: null });
      let head = state.head;
      let sw: { token: string; mode: SwitchMode } | undefined;
      if (switchOn) {
        let check: SwitchCheck;
        try {
          check = await client.switchCheck(sessionId, null, undefined, state.repo);
        } catch (e) {
          fail(errorLines(jobErrorOf(e)));
          return;
        }
        // AC-4: cancelled or blocked: the branch is not made.
        const mode = await askSwitch(check);
        if (!mode) {
          fail(null);
          return;
        }
        sw = { token: check.token, mode };
        head = check.head.sha;
      }
      const out = await run('branch-create', () => client.createBranch(sessionId, {
        name, start: state.start.start, startSha: state.start.startSha, head, ...(sw ? { switch: sw } : {}),
      }, state.repo), true);
      if (out.state === 'succeeded') {
        setCreating(null);
        notify(createResultLines(out.result as CreateResult, { submodule: p().submodule }));
        return;
      }
      if (out.state === 'lost') {
        setCreating(null);
        return;
      }
      if (!isStale(out)) {
        fail(failureLines(out, 'branch-create'));
        return;
      }
      // REL-GIT-001 AC-2: HEAD and a start branch that moved are read again, so Create can go on.
      const [freshH, freshS] = await Promise.all([freshHead(state.repo), freshStart(state.start, state.repo)]);
      fail(failureLines(out, 'branch-create'), freshH, freshS);
    };

    const restore = async (r: DeleteResult, repo: string | undefined): Promise<boolean> => {
      const head = await freshHead(repo);
      const out = await run('branch-restore', () => p().client.restoreBranch(p().sessionId, { name: r.branch, sha: r.sha, head, upstream: r.upstream }, repo));
      if (out.state === 'succeeded') {
        const done = out.result as RestoreResult;
        const up = done.upstream;
        notify([
          { text: t('git.restore.done', { branch: done.branch, sha: short(done.sha) }) },
          ...(up && !up.set ? [{ text: t('git.upstream.notRestored'), ...(up.error ? { pre: upstreamErrorText(up.error) } : {}) }] : []),
        ]);
        return true;
      }
      if (out.state === 'failed' && out.error.code === 'BRANCH_EXISTS') notify([{ text: t('git.restore.exists', { branch: r.branch }) }]);
      else report(out, 'branch-restore');
      return false;
    };

    const remove = async (branch: BranchTarget, repo = repoArg(), head = p().head, attempt = 0): Promise<void> => {
      if (readOnlyRefused()) return;
      const { client, sessionId } = p();
      let c: DeleteCheck;
      try {
        c = await client.deleteCheck(sessionId, branch.name, undefined, repo);
      } catch (e) {
        notify(errorLines(jobErrorOf(e)));
        return;
      }
      if (!await ask({
        title: t('git.delete.title', { branch: c.name }),
        lines: deleteCheckLines(c),
        actions: [c.unique ? { label: t('git.delete.next'), value: 'next', variant: 'primary' } : { label: t('git.delete.confirm'), value: 'delete', variant: 'danger' }],
      })) return;
      // AC-4: commits only on the branch: a second, dangerous confirmation that is not the default.
      if (c.unique && !await ask({
        title: t('git.delete.forceTitle', { branch: c.name }),
        lines: [{ text: tn('git.delete.forceBody', c.unique) }],
        actions: [{ label: t('git.delete.force'), value: 'force', variant: 'danger' }],
      })) return;
      const out = await run('branch-delete', () => client.deleteBranch(sessionId, { name: c.name, sha: c.sha, unique: c.unique, head }, repo));
      // AC-5: the branch moved since the confirmation: asked again.
      if (isStale(out) && attempt < 2) return remove(branch, repo, await freshHead(repo), attempt + 1);
      if (out.state !== 'succeeded') {
        report(out, 'branch-delete');
        return;
      }
      const r = out.result as DeleteResult;
      notify([{ text: t('git.delete.done', { branch: r.branch, sha: short(r.sha) }) }], [{ label: t('git.restore.action'), run: () => restore(r, repo) }]);
    };

    const remoteWrite = async (action: 'remote-restore' | 'remote-prune', c: RemoteDeleteCheck, sha: string, repo: string | undefined): Promise<Outcome> => {
      const head = await freshHead(repo);
      return run(action === 'remote-restore' ? 'remote-branch-restore' : 'remote-branch-prune',
        () => p().client.remoteBranch(p().sessionId, action, { ref: c.ref, sha, head }, repo));
    };
    const restoreRemote = async (c: RemoteDeleteCheck, r: RemoteDeleteResult, repo: string | undefined): Promise<boolean> => {
      const out = await remoteWrite('remote-restore', c, r.sha, repo);
      const everywhere = out.state === 'failed' && restoredEverywhere(out.error, r.sha);
      if (out.state !== 'succeeded' && !everywhere) {
        report(out, 'remote-branch-restore');
        return false;
      }
      const done: RemoteRestoreResult = out.state === 'succeeded' ? out.result as RemoteRestoreResult : { remote: r.remote, branch: r.branch, sha: r.sha };
      notify([{ text: t('git.remoteRestore.done', { branch: done.branch, remote: done.remote, sha: short(done.sha) }) }]);
      return true;
    };
    const prune = async (c: RemoteDeleteCheck, repo: string | undefined): Promise<boolean> => {
      const out = await remoteWrite('remote-prune', c, c.sha, repo);
      if (out.state !== 'succeeded') {
        report(out, 'remote-branch-prune');
        return false;
      }
      notify([{ text: t('git.remotePrune.done', { ref: shortRef(c.ref) }) }]);
      return true;
    };

    const removeRemote = async (branch: BranchTarget, repo = repoArg(), head = p().head, attempt = 0): Promise<void> => {
      if (readOnlyRefused()) return;
      const { client, sessionId } = p();
      let c: RemoteDeleteCheck;
      try {
        c = await client.remoteDeleteCheck(sessionId, branch.ref, undefined, repo);
      } catch (e) {
        notify(errorLines(jobErrorOf(e)));
        return;
      }
      if (!await ask({
        title: t('git.remoteDelete.title', { branch: c.name, remote: c.remote }),
        lines: remoteDeleteLines(c),
        actions: [{ label: t('git.delete.next'), value: 'next', variant: 'primary' }],
      })) return;
      // AC-4: the name typed as it is turns the dangerous action on; it is never the default.
      if (!await ask({
        title: t('git.remoteDelete.typeTitle'),
        lines: [{ text: t('git.remoteDelete.typeHint', { name: c.name }) }],
        input: { label: t('git.remoteDelete.typeLabel'), expect: c.name },
        actions: [{ label: t('git.remoteDelete.confirm'), value: 'delete', variant: 'danger', needsInput: true }],
      })) return;
      const out = await run('remote-branch-delete', () => client.remoteBranch(sessionId, 'remote-delete', { ref: c.ref, sha: c.sha, head }, repo));
      if (isStale(out) && attempt < 2) return removeRemote(branch, repo, await freshHead(repo), attempt + 1);
      if (out.state === 'succeeded') {
        const r = out.result as RemoteDeleteResult;
        notify(remoteDeleteDoneLines(r), [{ label: t('git.restore.action'), run: () => restoreRemote(c, r, repo) }]);
      } else if (out.state === 'failed' && out.error.code === 'REMOTE_GONE') {
        // AC-6: gone on the remote already: only the remote-tracking ref can go.
        notify(failureLines(out, 'remote-branch-delete'), [{ label: t('git.remotePrune.action'), run: () => prune(c, repo) }]);
      } else if (out.state === 'failed' && out.error.code === 'REMOTE_PARTIAL') {
        // AC-8, AC-9: gone where some push URLs took it: the sha and Restore stay until the notice is closed.
        const r: RemoteDeleteResult = { remote: c.remote, branch: c.name, sha: c.sha };
        notify([...failureLines(out, 'remote-branch-delete'), { text: t('git.remoteDelete.partialSha', { sha: short(c.sha) }) }], [{ label: t('git.restore.action'), run: () => restoreRemote(c, r, repo) }]);
      } else report(out, 'remote-branch-delete');
    };

    const submodules = async (target: SubmoduleRun): Promise<void> => {
      const { client, sessionId } = p();
      let c: SubmoduleCheck;
      try {
        c = await client.submoduleCheck(sessionId, { repo: target.repo || undefined, all: target.all });
      } catch (e) {
        notify(errorLines(jobErrorOf(e)));
        return;
      }
      const runnable = c.targets.some((x) => !x.skip);
      const a = await ask({
        title: target.all ? t('git.sub.titleAll') : t('git.sub.titleOne', { path: target.repo }),
        lines: [
          ...(c.targets.length ? c.targets.map(submoduleTargetLines) : [{ text: t('git.sub.none') }]),
          ...(c.agents.length ? [{ text: t('git.sub.agents'), list: c.agents.map((x) => x.name) }] : []),
        ],
        check: runnable ? { label: t('git.sub.recursive'), initial: true } : undefined,
        actions: runnable ? [{ label: t('git.sub.run'), value: 'run', variant: 'primary' }] : [],
        ...(runnable ? {} : { cancel: t('common.close') }),
      });
      if (!a) return;
      const out = await run('submodule-update', () => client.updateSubmodules(sessionId, { all: target.all, recursive: a.checked, token: c.token }, target.repo || undefined));
      const results = out.state === 'succeeded' ? ((out.result as { submodules?: SubmoduleResult[] } | undefined)?.submodules ?? []) : out.state === 'lost' ? [] : keptResults(out.status);
      const lines = [...failureLines(out, 'submodule-update'), ...(results.length ? submoduleResultLines(results) : [])];
      // AC-9: a submodule left incomplete can be fetched again.
      const again = results.filter((r) => r.incomplete).map((r) => ({
        label: t('git.sub.refetch', { path: r.path }),
        run: async () => { void submodules({ repo: r.path, all: false }); return false; },
      }));
      if (lines.length) notify(lines, again);
    };

    return {
      ask, notify, stop, switchTo, submitCreate, remove, removeRemote, submodules,
      create: (start: CreateStart) => {
        if (readOnlyRefused()) return;
        setCreating({ start, repo: repoArg(), head: p().head, busy: false, error: null });
      },
      pick: () => {
        if (readOnlyRefused()) return;
        const { client, sessionId } = p();
        const repo = repoArg();
        setPicking({ load: () => client.branches(sessionId, undefined, repo) });
      },
    };
  }, [store]);

  const runAction = async (n: Notice, a: NoticeAction) => {
    setActing(n.id);
    try {
      if (await a.run()) setNotices((list) => list.filter((x) => x.id !== n.id));
    } finally {
      setActing(null);
    }
  };
  const strip = jobs.filter((j) => !(j.inDialog && creating));
  const dialogJob = creating ? jobs.find((j) => j.inDialog) ?? null : null;

  const element = (
    <>
      {notices.length > 0 && (
        <section className="git-notes" aria-label={t('git.window.notices')} aria-live="polite">
          {notices.map((n) => (
            <div key={n.id} className="git-note">
              <div className="git-note-body"><Lines lines={n.lines} /></div>
              <div className="git-note-actions">
                {n.actions.map((a) => (
                  <button key={a.label} type="button" className="git-btn" disabled={acting === n.id} onClick={() => { void runAction(n, a); }}>{a.label}</button>
                ))}
                <button
                  type="button"
                  className="git-icon-btn"
                  aria-label={t('common.close')}
                  title={t('common.close')}
                  onClick={() => setNotices((list) => list.filter((x) => x.id !== n.id))}
                >
                  <Icon name="close" size={12} />
                </button>
              </div>
            </div>
          ))}
        </section>
      )}
      {strip.length > 0 && (
        <div className="git-jobs" role="status" aria-label={t('git.job.list')}>
          {strip.map((j) => <JobRow key={j.id} job={j} onStop={(job) => { void api.stop(job); }} />)}
        </div>
      )}
      {creating && (
        <GitCreateDialog
          state={creating}
          job={dialogJob}
          onSubmit={(name, switchOn) => { void api.submitCreate(creating, name, switchOn); }}
          onCancel={() => setCreating(null)}
          onStop={(job) => { void api.stop(job); }}
        />
      )}
      {picking && (
        <GitPickDialog
          load={picking.load}
          onPick={(ref) => { setPicking(null); void api.switchTo(ref); }}
          onCancel={() => setPicking(null)}
        />
      )}
      {asks.map((a) => <GitAskDialog key={a.id} spec={a.spec} onDone={a.done} />)}
    </>
  );

  return {
    create: api.create,
    switchTo: (ref) => { void api.switchTo(ref); },
    pick: api.pick,
    remove: (branch) => { void api.remove(branch); },
    removeRemote: (branch) => { void api.removeRemote(branch); },
    submodules: (run) => { void api.submodules(run); },
    notify: (lines) => api.notify(lines),
    element,
  };
}
