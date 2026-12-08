/**
 * The right side of the Git window: what is selected (a commit, the uncommitted
 * changes, or the comparison with the base), its changed files as a listbox, a
 * splitter, and the diff of the selected file below.
 *
 * @req FR-GIT-006
 * @req FR-GIT-008
 * @req FR-GIT-019 AC-6
 * @req FR-GIT-021 AC-1 AC-5
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import type { FileArea, FileKind, GitClient, GitCommitDetail, GitCompare, GitStatus, RepoSummary, SideInput } from './gitApi.ts';
import { useGitRowMenu } from './useGitRowMenu.tsx';
import { activeLanguage, t, tn, type MessageKey } from '../../i18n/i18n.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import './gitViewer.css';

export interface GitFileEntry {
  key: string;
  area: FileArea | null;
  kind: FileKind;
  path: string;
  origPath?: string;
  similarity?: number;
  add: number;
  del: number;
  binary: boolean;
  inputs?: { old: SideInput; new: SideInput };
  /** FR-GIT-019 AC-6: a submodule's gitlink or a nested repository's folder. */
  node?: 'submodule' | 'nested';
}

export interface GitDiffContext {
  selected: string;
  /** For the comparison: include the working tree. */
  wt: boolean;
  position: { index: number; total: number };
  moveFile: (delta: number) => void;
}

export interface GitSidePanelProps {
  sessionId: string;
  client: Pick<GitClient, 'status' | 'commit' | 'compare'>;
  summary: RepoSummary | null;
  selected: string;
  reloadKey: number;
  onSelectCommit: (sha: string) => void;
  diff: (file: GitFileEntry | null, ctx: GitDiffContext) => ReactNode;
  /** FR-GIT-010: on a phone the panel shows either the file list or the diff. */
  layout?: 'files' | 'diff';
  /** A file was picked by click or Enter (the phone layout moves to the diff). */
  onOpenFile?: () => void;
  /** FR-GIT-021: a file row's menu; worktree is false for a commit's or the comparison's files (AC-5). */
  fileMenu?: (file: GitFileEntry, ctx: { worktree: boolean; showDiff: () => void }) => ContextMenuItem[];
}

type Loaded =
  | { kind: 'worktree'; status: GitStatus }
  | { kind: 'commit'; commit: GitCommitDetail }
  | { kind: 'compare'; compare: GitCompare }
  | null;

const AREA_LABEL = { staged: 'git.files.staged', unstaged: 'git.files.unstaged', untracked: 'git.files.untracked', conflict: 'git.files.conflicted' } as const satisfies Record<FileArea, MessageKey>;
const AREA_BASE = { staged: 'git.files.base.staged', unstaged: 'git.files.base.unstaged', untracked: 'git.files.base.untracked', conflict: 'git.files.base.conflict' } as const satisfies Record<FileArea, MessageKey>;
const KIND_LABEL = { A: 'git.kind.A', M: 'git.kind.M', D: 'git.kind.D', R: 'git.kind.R', C: 'git.kind.C', T: 'git.kind.T', X: 'git.kind.X', '?': 'git.kind.untracked' } as const satisfies Record<FileKind, MessageKey>;
const keyOf = (area: FileArea | null, path: string) => `${area ?? ''}:${path}`;

export function GitSidePanel({ sessionId, client, summary, selected, reloadKey, onSelectCommit, diff, layout, onOpenFile, fileMenu }: GitSidePanelProps) {
  const [loaded, setLoaded] = useState<Loaded>(null);
  const [wt, setWt] = useState(false);
  const [fileKey, setFileKey] = useState<string | null>(null);
  const [filesHeight, setFilesHeight] = useState(150);
  // FR-GIT-012: null is the automatic height; a number once the user resizes the detail.
  const [detailHeight, setDetailHeight] = useState<number | null>(null);
  const detailRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const filesRef = useRef<HTMLDivElement | null>(null);
  const menu = useGitRowMenu();

  useEffect(() => {
    if (!selected) { setLoaded(null); return; }
    const controller = new AbortController();
    const done = (v: Loaded) => { if (!controller.signal.aborted) setLoaded(v); };
    if (selected === 'WORKTREE') client.status(sessionId, controller.signal).then((status) => done({ kind: 'worktree', status }), () => done(null));
    else if (selected === 'CMP') client.compare(sessionId, wt, controller.signal).then((compare) => done({ kind: 'compare', compare }), () => done(null));
    else client.commit(sessionId, selected, controller.signal).then((commit) => done({ kind: 'commit', commit }), () => done(null));
    return () => controller.abort();
  }, [client, sessionId, selected, reloadKey, wt]);

  const files = useMemo((): GitFileEntry[] => {
    if (!loaded) return [];
    if (loaded.kind === 'worktree') {
      const order: Record<FileArea, number> = { conflict: 0, staged: 1, unstaged: 2, untracked: 3 };
      return loaded.status.files
        .map((f, i) => ({ ...f, key: keyOf(f.area, f.path), i }))
        .sort((a, b) => order[a.area] - order[b.area] || a.i - b.i)
        .map(({ i: _i, ...f }) => f);
    }
    const list = loaded.kind === 'commit' ? loaded.commit.files : loaded.compare.files;
    return list.map((f) => ({ ...f, area: null, key: keyOf(null, f.path) }));
  }, [loaded]);

  const current = files.find((f) => f.key === fileKey) ?? files[0] ?? null;
  useEffect(() => { if (current && current.key !== fileKey) setFileKey(current.key); }, [current, fileKey]);

  const move = (d: number) => {
    if (!files.length) return;
    const i = Math.max(0, files.findIndex((f) => f.key === current?.key));
    setFileKey(files[Math.max(0, Math.min(files.length - 1, i + d))].key);
  };
  const itemsFor = (f: GitFileEntry | null) => (f && fileMenu
    ? fileMenu(f, { worktree: loaded?.kind === 'worktree', showDiff: () => { setFileKey(f.key); onOpenFile?.(); } })
    : null);
  const onFilesKey = (e: React.KeyboardEvent) => {
    const at = current ? files.indexOf(current) : -1;
    if (menu.onKey(e, () => itemsFor(current), at >= 0 ? filesRef.current?.ownerDocument.getElementById(`git-file-${sessionId}-${at}`) ?? null : null)) return;
    const map: Record<string, () => void> = {
      ArrowDown: () => move(1), j: () => move(1), ArrowUp: () => move(-1), k: () => move(-1),
      Home: () => files[0] && setFileKey(files[0].key), End: () => files.length && setFileKey(files[files.length - 1].key),
      ...(onOpenFile ? { Enter: () => onOpenFile() } : {}),
    };
    if (map[e.key]) { e.preventDefault(); map[e.key](); }
  };
  const panelHeight = () => panelRef.current?.clientHeight || 600;
  const filesMax = () => Math.max(84, panelHeight() * 0.5);
  const onSplitKey = (e: React.KeyboardEvent) => {
    const step = rowResizeKeyStep(e);
    if (step) setFilesHeight((h) => clamp(h + step, 84, filesMax()));
  };
  const onSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    startRowResizeDrag(e, filesHeight, (h) => setFilesHeight(clamp(h, 84, filesMax())));
  };
  // FR-GIT-012: the detail grows down to where the files keep their height and the diff 120 px.
  const detailMax = () => Math.max(DETAIL_MIN, panelHeight() - filesHeight - 120 - 2 * SPLITTER_PX);
  const detailStart = () => detailHeight ?? Math.max(DETAIL_MIN, detailRef.current?.offsetHeight ?? 0);
  const onDetailSplitKey = (e: React.KeyboardEvent) => {
    const step = rowResizeKeyStep(e);
    if (step) setDetailHeight(clamp(detailStart() + step, DETAIL_MIN, detailMax()));
  };
  const onDetailSplitDrag = (e: React.PointerEvent<HTMLDivElement>) => {
    startRowResizeDrag(e, detailStart(), (h) => setDetailHeight(clamp(h, DETAIL_MIN, detailMax())));
  };

  const lang = activeLanguage();
  let detail: ReactNode = null;
  if (loaded?.kind === 'worktree') {
    const c = summary?.counts;
    detail = (
      <>
        <div className="git-detail-subject">{t('git.detail.worktree', { count: c?.paths ?? files.length })}</div>
        {c && <div className="git-detail-kv">{t('git.detail.worktreeCounts', { staged: c.staged, modified: c.unstaged, untracked: c.untracked })}</div>}
      </>
    );
  } else if (loaded?.kind === 'compare') {
    const cmp = loaded.compare;
    detail = (
      <>
        <div className="git-detail-subject">{t('git.compare.title', { branch: summary?.branch ?? '', base: cmp.base.ref })}</div>
        <div className="git-detail-kv">
          <span>{t('git.compare.forkPoint')} <b>{cmp.mergeBase.slice(0, 7)}</b></span>
          <span>{tn('git.banner.commits', cmp.commits.length)}</span>
          <span className="git-add">+{cmp.add}</span><span className="git-del">−{cmp.del}</span>
          <label className="git-check"><input type="checkbox" checked={wt} onChange={(e) => setWt(e.target.checked)} /> {t('git.compare.includeWorktree')}</label>
        </div>
      </>
    );
  } else if (loaded?.kind === 'commit') {
    const c = loaded.commit;
    const [subject, ...rest] = c.message.split('\n');
    const body = rest.join('\n').trim();
    detail = (
      <>
        <div className="git-detail-subject">{subject}</div>
        {body && <div className="git-detail-body">{body}</div>}
        <div className="git-detail-kv">
          <span>{t('git.detail.commit')} <b>{c.sha.slice(0, 12)}</b> <button type="button" className="git-link" onClick={(e) => { void copyTextToClipboard(c.sha, clipboardDepsOf(e.currentTarget.ownerDocument.defaultView ?? window)).catch(() => {}); }}>{t('git.detail.copy')}</button></span>
          <span>{t('git.detail.author')} <b>{c.author}</b></span>
          <span>{new Date(c.time * 1000).toLocaleString(lang)}</span>
          <span>{t('git.detail.parents')} {c.parents.length
            ? c.parents.map((p) => <button key={p} type="button" className="git-link" data-parent={p} onClick={() => onSelectCommit(p)}>{p.slice(0, 7)}</button>)
            : t('git.detail.root')}</span>
        </div>
        {c.parents.length > 1 && <div className="git-detail-kv"><span className="git-pill">{t('git.detail.firstParent', { sha: c.parents[0].slice(0, 7) })}</span></div>}
      </>
    );
  }

  let lastArea: FileArea | null | undefined;
  const rows: ReactNode[] = [];
  files.forEach((f, i) => {
    if (f.area && f.area !== lastArea) {
      const count = files.filter((x) => x.area === f.area).length;
      rows.push(<div key={`g-${f.area}`} className="git-files-group" role="presentation"><span>{t(AREA_LABEL[f.area])} {count}</span><span className="git-files-base">{t(AREA_BASE[f.area])}</span></div>);
      lastArea = f.area;
    }
    const slash = f.path.lastIndexOf('/');
    const dir = slash >= 0 ? f.path.slice(0, slash + 1) : '';
    const name = f.path.slice(slash + 1);
    const shown = f.origPath ? `${f.origPath.split('/').pop()} → ${name}` : name;
    const sel = f.key === current?.key;
    const badge = f.node ? t(f.node === 'submodule' ? 'git.tree.badge.submodule' : 'git.tree.badge.nested') : null;
    const bound = menu.bind(() => itemsFor(f), () => filesRef.current);
    rows.push(
      <div
        key={f.key}
        id={`git-file-${sessionId}-${i}`}
        role="option"
        aria-selected={sel}
        aria-label={`${t(KIND_LABEL[f.kind])}, ${f.origPath ? `${f.origPath} → ${f.path}` : f.path}${badge ? `, ${badge}` : ''}`}
        className="git-file"
        title={f.origPath ? `${f.origPath} → ${f.path}` : f.path}
        onClick={() => { setFileKey(f.key); onOpenFile?.(); }}
        {...bound}
        onContextMenu={(e) => { setFileKey(f.key); bound.onContextMenu(e); }}
      >
        <span className="git-file-kind" data-kind={f.kind} aria-hidden="true">{f.kind === 'X' ? '!' : f.kind}</span>
        <span className="git-file-dir"><bdi>{dir}</bdi></span>
        <span className="git-file-name">{shown}</span>
        {badge && <span className="git-pill git-file-node">{badge}</span>}
        {f.similarity !== undefined && <span className="git-file-sim">R{f.similarity}%</span>}
        <span className="git-file-gap" />
        {f.binary
          ? <span className="git-file-stat git-muted">{t('git.files.binary')}</span>
          : <span className="git-file-stat"><span className="git-add">+{f.add}</span><span className="git-del">{f.del ? `−${f.del}` : ''}</span></span>}
      </div>,
    );
  });

  const activeIndex = files.findIndex((f) => f.key === current?.key);
  return (
    <div className={`git-side${layout ? ` layout-${layout}` : ''}`} ref={panelRef}>
      <div
        className={`git-detail${layout || detailHeight === null ? '' : ' is-sized'}`}
        ref={detailRef}
        style={layout || detailHeight === null ? undefined : { height: Math.max(DETAIL_MIN, Math.min(detailHeight, detailMax())) }}
      >
        {detail}
      </div>
      {!layout && (
        <div
          className="git-hsplit"
          role="separator"
          aria-orientation="horizontal"
          aria-label={t('git.detail.splitter')}
          aria-valuenow={detailHeight ?? undefined}
          tabIndex={0}
          onKeyDown={onDetailSplitKey}
          onPointerDown={onDetailSplitDrag}
          onDoubleClick={() => setDetailHeight(null)}
        />
      )}
      <div
        ref={filesRef}
        className="git-files"
        role="listbox"
        tabIndex={0}
        aria-label={t('git.files.list')}
        aria-activedescendant={activeIndex >= 0 ? `git-file-${sessionId}-${activeIndex}` : undefined}
        style={layout ? undefined : { height: filesHeight }}
        onKeyDown={onFilesKey}
      >
        {rows.length ? rows : <div className="git-files-group">{t('git.files.none')}</div>}
      </div>
      <div
        className="git-hsplit"
        role="separator"
        aria-orientation="horizontal"
        aria-label={t('git.files.splitter')}
        aria-valuenow={filesHeight}
        tabIndex={0}
        onKeyDown={onSplitKey}
        onPointerDown={onSplitDrag}
        onDoubleClick={() => setFilesHeight(150)}
      />
      <div className="git-diff-slot">{diff(current, { selected, wt, position: { index: Math.max(0, activeIndex), total: files.length }, moveFile: move })}</div>
      {menu.element}
    </div>
  );
}

const DETAIL_MIN = 60;
const SPLITTER_PX = 6;

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** Arrow keys move a row splitter by 16 px; anything else is not a resize. */
export function rowResizeKeyStep(e: React.KeyboardEvent): number {
  if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return 0;
  e.preventDefault();
  return e.key === 'ArrowDown' ? 16 : -16;
}

/** Follows the pointer from `startHeight` until it is released. */
export function startRowResizeDrag(e: React.PointerEvent<HTMLDivElement>, startHeight: number, onHeight: (height: number) => void): void {
  const startY = e.clientY;
  const handle = e.currentTarget;
  handle.setPointerCapture?.(e.pointerId);
  const move = (ev: PointerEvent) => onHeight(startHeight + ev.clientY - startY);
  const ends = ['pointerup', 'pointercancel', 'lostpointercapture'] as const;
  const up = () => {
    handle.removeEventListener('pointermove', move);
    for (const type of ends) handle.removeEventListener(type, up);
  };
  handle.addEventListener('pointermove', move);
  for (const type of ends) handle.addEventListener(type, up);
}
