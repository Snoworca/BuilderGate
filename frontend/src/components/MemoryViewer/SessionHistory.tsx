// What changed about one session, when and by whom.
// @req FR-SBOARD-016 AC-3
import { useCallback, useEffect, useRef } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { sessionMetaApi } from '../../services/api.ts';
import { PROGRESS_STATES, progressLabel } from '../SessionMeta/sessionProgress.ts';
import type { SessionMetaHistoryEntry } from '../SessionMeta/sessionMetaTypes.ts';
import { Button } from '../ui';
import { absoluteTime, closedSessionName } from './memoryViewerText.ts';
import { useHistoryPages } from './useHistoryPages.ts';

const FIELD_LABEL = {
  project: 'sessionMeta.field.project',
  duty: 'sessionMeta.field.duty',
  goal: 'sessionMeta.field.goal',
  progress: 'sessionMeta.field.progress',
  agentNote: 'sessionsTab.history.agentNote',
  userMemo: 'sessionMeta.field.userMemo',
  supervisor: 'sessionsTab.history.supervisor',
} as const satisfies Record<SessionMetaHistoryEntry['field'], MessageKey>;

function who({ source, actor }: SessionMetaHistoryEntry): string {
  switch (source) {
    case 'user': return t('memoryViewer.author.user');
    case 'self': return t('sessionsTab.history.by.self');
    case 'system': return t('sessionMeta.source.system');
    case 'supervisor': return t('sessionsTab.history.by.supervisor', { name: actor?.alias ?? '' });
  }
}

interface Props {
  sessionKey: string;
  /** Reads the newest again when it changes. */
  updatedAt: string | null;
  /** The names of the open sessions, for a session above. */
  names: ReadonlyMap<string, string>;
}

export function SessionHistory({ sessionKey, updatedAt, names }: Props) {
  const readPage = useCallback(async (cursor?: string) => {
    const answer = await sessionMetaApi.history(sessionKey, cursor);
    return answer.ok ? { ok: true as const, value: { items: answer.value.entries, nextCursor: answer.value.nextCursor } } : answer;
  }, [sessionKey]);
  const { page, failure, readNewest, readOlder } = useHistoryPages(readPage);
  const shownRef = useRef(updatedAt);
  useEffect(() => {
    if (shownRef.current === updatedAt) return;
    shownRef.current = updatedAt;
    void readNewest();
  });

  const words = (field: SessionMetaHistoryEntry['field'], value: SessionMetaHistoryEntry['newValue']): string => {
    if (value === null) return t('sessionMeta.none');
    if (typeof value === 'string') return field === 'supervisor' ? names.get(value) ?? closedSessionName(value) : value;
    const state = PROGRESS_STATES.find((one) => one === value.state);
    return [state ? progressLabel(state) : value.state, value.summary].filter(Boolean).join(' — ');
  };
  return (
    <section className="session-history" aria-label={t('sessionsTab.history')}>
      <h3>{t('sessionsTab.history')}</h3>
      {failure !== null && <p className="ui-inline-alert" role="alert">{failure}</p>}
      {page?.items.length === 0 && <p className="sessions-none">{t('sessionsTab.history.none')}</p>}
      <ul>
        {page?.items.map((entry) => (
          <li key={entry.id} className="session-history-entry">
            <div className="session-history-head">
              <strong>{t(FIELD_LABEL[entry.field])}</strong>
              <span>{who(entry)}</span>
              <time dateTime={entry.at}>{absoluteTime(entry.at)}</time>
            </div>
            <p>{t('sessionsTab.history.change', { from: words(entry.field, entry.oldValue), to: words(entry.field, entry.newValue) })}</p>
          </li>
        ))}
      </ul>
      {page?.nextCursor && <Button size="md" onClick={() => { void readOlder(); }}>{t('memoryViewer.role.more')}</Button>}
    </section>
  );
}
