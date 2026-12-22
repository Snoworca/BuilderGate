// FR-SBOARD-014: search, the progress filter and the groups of the session board, with the menus of a row and of a project.
// @req FR-SBOARD-014 AC-1 AC-2 AC-4 AC-6
// @req FR-SBOARD-018 AC-5
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { IconButton } from '../common/IconButton.tsx';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu';
import { saveSessionMeta } from '../SessionMeta/sessionMetaFeed.ts';
import type { ProgressState } from '../SessionMeta/sessionMetaTypes.ts';
import { PROGRESS_STATES, progressLabel, progressMenuItems } from '../SessionMeta/sessionProgress.ts';
import { Button, TextInput } from '../ui/index.ts';
import { MergeProjectDialog, RenameProjectDialog, type ProjectRef } from './ProjectDialogs.tsx';
import { FOLD_HAND, foldKeyOf, readFolded, writeFolded } from './sessionBoardFolds.ts';
import { boardView, isFiltering, progressCounts, type BoardFilter, type BoardSession, type ProgressFilter } from './sessionBoardModel.ts';
import { SessionBoardRow } from './SessionBoardRow.tsx';

const NO_FILTER: BoardFilter = { query: '', states: new Set() };
const FILTERS: readonly ProgressFilter[] = [...PROGRESS_STATES, 'none'];

const toggled = <T,>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => {
  const next = new Set(set);
  if (!next.delete(value)) next.add(value);
  return next;
};

interface ListProps {
  sessions: readonly BoardSession[];
  /** All projects of the server, also those without an open session. */
  projectCount: number;
  now: number;
  onGo: (sessionKey: string) => void;
  onOpenDecision: (id: string) => void;
}

interface OpenMenu {
  button: HTMLElement;
  position: { x: number; y: number };
  title: string;
  items: ContextMenuItem[];
}

const below = (button: HTMLElement) => {
  const { left, bottom } = button.getBoundingClientRect();
  return { x: left, y: bottom + 4 };
};

type OpenDialog = { kind: 'rename'; project: ProjectRef } | { kind: 'merge'; project: ProjectRef; into: ProjectRef | null };

function BoardTools({ sessions, filter, onFilter }: { sessions: readonly BoardSession[]; filter: BoardFilter; onFilter: (filter: BoardFilter) => void }) {
  const counts = progressCounts(sessions);
  return (
    <div className="session-board__tools">
      <div className="session-board__search">
        <Icon name="search" size={14} />
        <TextInput
          type="search"
          value={filter.query}
          placeholder={t('sessionBoard.search.placeholder')}
          aria-label={t('sessionBoard.search.label')}
          onChange={(event) => onFilter({ ...filter, query: event.target.value })}
        />
      </div>
      <div className="session-board__filters" role="group" aria-label={t('sessionBoard.filter.label')}>
        {FILTERS.map((state) => (
          <button
            key={state}
            type="button"
            className="session-board__filter"
            aria-pressed={filter.states.has(state)}
            onClick={() => onFilter({ ...filter, states: toggled(filter.states, state) })}
          >
            {state === 'none' ? t('sessionBoard.filter.none') : progressLabel(state)} <span>{counts[state]}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function Group({ name, count, above, folded, onFold, onMenu, children }: {
  name: string;
  count: number;
  above: number;
  folded: boolean;
  onFold: () => void;
  onMenu?: (button: HTMLElement) => void;
  children: ReactNode;
}) {
  return (
    <div className="session-board__group" role="group" aria-label={name}>
      <div className="session-board__group-head">
        <button type="button" className="session-board__fold" aria-expanded={!folded} onClick={onFold}>
          <Icon name="chevron-down" size={14} />
          <span className="session-board__group-name">{name}</span>
          <span className="session-board__group-count">{count}</span>
          {above > 0 && <span className="session-board__group-count">{t('sessionBoard.above', { count: above })}</span>}
        </button>
        {onMenu && (
          <IconButton
            icon="more"
            label={t('sessionBoard.group.menu', { name })}
            aria-haspopup="menu"
            className="session-board__group-menu"
            onClick={(event) => onMenu(event.currentTarget)}
          />
        )}
      </div>
      {!folded && children}
    </div>
  );
}

export function SessionBoardList({ sessions, projectCount, now, onGo, onOpenDecision }: ListProps) {
  const [filter, setFilter] = useState(NO_FILTER);
  const [folded, setFolded] = useState(() => readFolded(window.localStorage));
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [moved, setMoved] = useState<{ sessionKey: string } | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const { hand, groups } = useMemo(() => boardView(sessions, filter, activeLanguage()), [sessions, filter]);

  // A row that went to another group was drawn anew there, so the focus it had is lost.
  useEffect(() => {
    if (moved === null || document.activeElement !== document.body) return;
    const row = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-session-key]') ?? [])].find((one) => one.dataset.sessionKey === moved.sessionKey);
    row?.querySelector<HTMLElement>('button.session-progress-chip')?.focus();
  }, [moved]);

  const fold = (key: string) => {
    const next = toggled(folded, key);
    setFolded(next);
    writeFolded(window.localStorage, next);
  };
  const closeMenu = () => {
    if (menu?.button.isConnected) menu.button.focus({ preventScroll: true });
    setMenu(null);
  };
  const saveProgress = async (session: BoardSession, state: ProgressState | null) => {
    setMoved(null);
    const answer = await saveSessionMeta(session.sessionKey, { progress: state && { state } });
    setSaveError(answer.ok ? null : t('sessionBoard.saveFailed', { name: session.name, reason: answer.refusal.message }));
    if (answer.ok) setMoved({ sessionKey: session.sessionKey });
  };
  const openProgress = (session: BoardSession, button: HTMLElement) => {
    setMenu({ button, position: below(button), title: session.name, items: progressMenuItems(session.progress?.state ?? null, (state) => void saveProgress(session, state)) });
  };
  const openGroup = (project: ProjectRef, button: HTMLElement) => {
    const alone = projectCount < 2;
    setMenu({
      button,
      position: below(button),
      title: project.name,
      items: [
        { label: t('sessionBoard.group.rename'), icon: 'edit', onClick: () => setDialog({ kind: 'rename', project }) },
        {
          label: t('sessionBoard.group.merge'),
          icon: 'swap',
          disabled: alone,
          description: alone ? t('sessionBoard.group.noOther') : undefined,
          onClick: () => setDialog({ kind: 'merge', project, into: null }),
        },
      ],
    });
  };

  const rowsOf = (rows: readonly BoardSession[], inHand: boolean) => (
    <ul className="session-board__list">
      {rows.map((session) => (
        <SessionBoardRow
          key={session.sessionKey}
          session={session}
          now={now}
          inHand={inHand}
          moved={moved?.sessionKey === session.sessionKey}
          onMovedShown={() => setMoved(null)}
          onGo={() => onGo(session.sessionKey)}
          onOpenDecision={onOpenDecision}
          onOpenProgress={(button) => openProgress(session, button)}
        />
      ))}
    </ul>
  );
  const nothingMatches = sessions.length > 0 && hand.length === 0 && groups.length === 0;
  return (
    <>
      <BoardTools sessions={sessions} filter={filter} onFilter={setFilter} />
      {saveError !== null && (
        <div className="session-board__error" role="alert">
          <span>{saveError}</span>
          <IconButton icon="close" label={t('common.close')} iconSize={14} onClick={() => setSaveError(null)} />
        </div>
      )}
      <div className="session-board__body" ref={listRef}>
        {sessions.length === 0 && (
          <div className="session-board__nothing">
            <strong>{t('sessionBoard.noSessions.title')}</strong>
            {t('sessionBoard.noSessions.text')}
          </div>
        )}
        {nothingMatches && (
          <div className="session-board__nothing" role="status">
            <strong>{t('sessionBoard.noMatch.title')}</strong>
            {t('sessionBoard.noMatch.text')}
            <Button size="sm" variant="secondary" onClick={() => setFilter(NO_FILTER)}>{t('sessionBoard.noMatch.reset')}</Button>
          </div>
        )}
        {sessions.length > 0 && (hand.length > 0 || !isFiltering(filter)) && (
          <Group name={t('sessionBoard.hand')} count={hand.length} above={0} folded={folded.has(FOLD_HAND)} onFold={() => fold(FOLD_HAND)}>
            {hand.length > 0 ? rowsOf(hand, true) : <p className="session-board__note session-board__note--calm">{t('sessionBoard.empty')}</p>}
          </Group>
        )}
        {groups.map(({ project, sessions: rest, above }) => (
          <Group
            key={foldKeyOf(project)}
            name={project?.name ?? t('sessionBoard.noProject')}
            count={rest.length}
            above={above}
            folded={folded.has(foldKeyOf(project))}
            onFold={() => fold(foldKeyOf(project))}
            onMenu={project === null ? undefined : (button) => openGroup(project, button)}
          >
            {rowsOf(rest, false)}
          </Group>
        ))}
      </div>
      {menu !== null && (
        <ContextMenu position={menu.position} title={menu.title} items={menu.items} restoreFocusElement={menu.button} onClose={closeMenu} />
      )}
      {dialog?.kind === 'rename' && (
        <RenameProjectDialog project={dialog.project} onClose={() => setDialog(null)} onMergeInto={(into) => setDialog({ kind: 'merge', project: dialog.project, into })} />
      )}
      {dialog?.kind === 'merge' && <MergeProjectDialog project={dialog.project} into={dialog.into} onClose={() => setDialog(null)} />}
    </>
  );
}
