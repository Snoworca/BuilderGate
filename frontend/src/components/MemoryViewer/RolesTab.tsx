// Who leads and coordinates now, and how that came about. Reading only: roles are changed in a session's menu.
// @req FR-MEM-032 AC-1 AC-2 AC-3 AC-4
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button, Chip } from '../ui';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import { ROLES_CHANGED_EVENT, type RoleItem, type SessionRole } from '../SessionRoles/roleTypes.ts';
import { withoutRepeats, type RoleHistoryItem, type RoleHistoryPage } from './memoryViewerModel.ts';
import type { MemoryViewerTabProps } from './memoryViewerTabs.tsx';
import { absoluteTime, closedSessionName, writerName } from './memoryViewerText.ts';

const ROLE_LABEL = {
  lead: 'sessionRole.lead.label',
  coordinator: 'sessionRole.coordinator.label',
} as const satisfies Record<SessionRole, MessageKey>;

const EVENT_LABEL: Readonly<Record<string, MessageKey>> = {
  registered: 'memoryViewer.role.event.registered',
  converted: 'memoryViewer.role.event.converted',
  replaced: 'memoryViewer.role.event.replaced',
  unregistered: 'memoryViewer.role.event.unregistered',
  swept: 'memoryViewer.role.event.swept',
  demoted: 'memoryViewer.role.event.demoted',
  deduplicated: 'memoryViewer.role.event.deduplicated',
  'replace-requested': 'memoryViewer.role.event.replaceRequested',
  'replace-approved': 'memoryViewer.role.event.replaceApproved',
  'replace-rejected': 'memoryViewer.role.event.replaceRejected',
  'replace-expired': 'memoryViewer.role.event.replaceExpired',
  'replace-stale': 'memoryViewer.role.event.replaceStale',
};

function actorName({ kind, sessionKey, alias }: RoleHistoryItem['actor']): string {
  return kind === 'system' ? t('memoryViewer.role.system') : writerName({ kind, sessionKey, alias });
}

/** The newest page in front of what was read before; a page that does not reach it starts over. */
function withNewest(before: RoleHistoryPage | null, newest: RoleHistoryPage): RoleHistoryPage {
  const known = new Set(before?.items.map(({ id }) => id));
  if (before === null || !newest.items.some(({ id }) => known.has(id))) return newest;
  return { items: withoutRepeats([...newest.items, ...before.items]), nextCursor: before.nextCursor };
}

function RoleCard({ item }: { item: RoleItem }) {
  return (
    <li className="memory-role-card">
      <Chip tone={item.role === 'lead' ? 'accent' : 'neutral'} icon={item.role === 'lead' ? 'crown' : 'hierarchy'} className="memory-scope-chip">{t(ROLE_LABEL[item.role])}</Chip>
      <strong>{item.alias}</strong>
      <span>{item.workspaceName ?? ''}</span>
      {!item.tabOpen && <Chip tone="warn">{t('memoryViewer.role.tabClosed')}</Chip>}
      <span className="memory-role-by">{t('memoryViewer.role.by', { name: writerName(item.registeredBy) })} · <time dateTime={item.registeredAt}>{absoluteTime(item.registeredAt)}</time></span>
    </li>
  );
}

export function RolesTab({ client, roles }: MemoryViewerTabProps) {
  const [history, setHistory] = useState<RoleHistoryPage | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const requestRef = useRef(0);

  const read = useCallback(async (cursor?: string) => {
    const request = ++requestRef.current;
    const answer = await client.roleHistory(cursor);
    if (request !== requestRef.current) return;
    setFailure(answer.ok ? null : answer.refusal.message);
    if (!answer.ok) return;
    setHistory((before) => (cursor === undefined || before === null
      ? withNewest(before, answer.value)
      : { items: withoutRepeats([...before.items, ...answer.value.items]), nextCursor: answer.value.nextCursor }));
  }, [client]);

  useEffect(() => {
    void read();
    return () => { requestRef.current += 1; };
  }, [read]);
  useServerFeed<true>({ read: () => Promise.resolve(history === null ? null : true), event: ROLES_CHANGED_EVENT, parse: () => true, onValue: () => { void read(); } });

  const current = [...(roles?.lead ? [roles.lead] : []), ...(roles?.coordinators ?? [])];
  return (
    <div className="memory-roles">
      <p className="memory-roles-note">{t('memoryViewer.role.note')}</p>
      <h3>{t('memoryViewer.role.current')}</h3>
      {current.length === 0
        ? <p className="memory-empty">{t('memoryViewer.role.none')}</p>
        : <ul className="memory-role-cards">{current.map((item) => <RoleCard key={item.sessionKey} item={item} />)}</ul>}
      <h3>{t('memoryViewer.role.history')}</h3>
      {failure !== null && <p className="ui-inline-alert" role="alert">{failure}</p>}
      <div className="memory-role-scroll">
        <table className="memory-role-history">
          <thead>
            <tr>
              <th scope="col">{t('memoryViewer.role.column.at')}</th>
              <th scope="col">{t('memoryViewer.role.column.event')}</th>
              <th scope="col">{t('memoryViewer.role.column.role')}</th>
              <th scope="col">{t('memoryViewer.role.column.session')}</th>
              <th scope="col">{t('memoryViewer.role.column.actor')}</th>
            </tr>
          </thead>
          <tbody>
            {history?.items.map((item) => (
              <tr key={item.id} className="memory-role-event">
                <td><time dateTime={item.at}>{absoluteTime(item.at)}</time></td>
                <td>{EVENT_LABEL[item.event] ? t(EVENT_LABEL[item.event]) : item.event}</td>
                <td>{t(ROLE_LABEL[item.role])}</td>
                <td>{item.session.alias ?? closedSessionName(item.session.sessionKey)}</td>
                <td>{actorName(item.actor)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {history?.nextCursor && <Button size="md" onClick={() => { void read(history.nextCursor ?? undefined); }}>{t('memoryViewer.role.more')}</Button>}
    </div>
  );
}
