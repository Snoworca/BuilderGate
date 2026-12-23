// The list of the sessions tab: a table, or cards on a phone. Closed sessions have a closing time and no check boxes.
// @req FR-SBOARD-016 AC-1
import { t } from '../../i18n/i18n.ts';
import { SessionProgressChip } from '../SessionMeta/SessionProgressChip.tsx';
import type { SessionRow } from './sessionRows.ts';
import { absoluteTime } from './memoryViewerText.ts';

interface Props {
  rows: readonly SessionRow[];
  closed: boolean;
  phone: boolean;
  selected: ReadonlySet<string>;
  /** Neither the selection nor the session in the editor can be changed now. */
  locked: boolean;
  onToggle: (row: SessionRow) => void;
  onToggleAll: () => void;
  onOpen: (row: SessionRow) => void;
}

const None = () => <span className="sessions-none">{t('sessionMeta.none')}</span>;
const ClosedAt = ({ at }: { at: string }) => <time dateTime={at}>{absoluteTime(at)}</time>;

function Check({ row, selected, locked, onToggle }: { row: SessionRow } & Pick<Props, 'selected' | 'locked' | 'onToggle'>) {
  return <input type="checkbox" checked={selected.has(row.sessionKey)} disabled={locked} aria-label={t('sessionsTab.selectOne', { name: row.name })} onChange={() => onToggle(row)} />;
}

function SessionCards({ rows, closed, selected, locked, onToggle, onOpen }: Props) {
  return (
    <ul className="sessions-cards">
      {rows.map((row) => (
        <li key={row.sessionKey} data-session-key={row.sessionKey} className={selected.has(row.sessionKey) ? 'is-selected' : undefined}>
          {!closed && <label className="sessions-check"><Check row={row} selected={selected} locked={locked} onToggle={onToggle} /></label>}
          <button type="button" className="sessions-card-open" disabled={locked} aria-label={row.name} onClick={() => onOpen(row)}>
            <span className="sessions-card-top">
              <strong>{row.name}</strong>
              {row.meta?.progress && <SessionProgressChip state={row.meta.progress.state} />}
            </span>
            <span className="sessions-card-line">{[row.workspace, row.meta?.project?.name, row.meta?.duty].filter(Boolean).join(' · ')}</span>
            {row.meta?.goal && <span className="sessions-card-line">{row.meta.goal}</span>}
            {row.meta?.closedAt && <span className="sessions-card-line"><ClosedAt at={row.meta.closedAt} /></span>}
          </button>
        </li>
      ))}
    </ul>
  );
}

export function SessionTable(props: Props) {
  const { rows, closed, phone, selected, locked, onToggle, onToggleAll, onOpen } = props;
  if (phone) return <SessionCards {...props} />;
  return (
    <table className="sessions-table">
      <thead>
        <tr>
          {!closed && (
            <th scope="col" className="sessions-check">
              <input type="checkbox" checked={rows.length > 0 && rows.every(({ sessionKey }) => selected.has(sessionKey))} disabled={locked} aria-label={t('sessionsTab.selectAll')} onChange={onToggleAll} />
            </th>
          )}
          <th scope="col">{t('sessionsTab.column.name')}</th>
          <th scope="col" className="sessions-wide">{t('sessionsTab.column.workspace')}</th>
          <th scope="col">{t('sessionMeta.field.project')}</th>
          <th scope="col">{t('sessionMeta.field.duty')}</th>
          <th scope="col" className="sessions-wide">{t('sessionMeta.field.goal')}</th>
          <th scope="col" className="sessions-state">{t('sessionMeta.field.progress')}</th>
          {closed && <th scope="col" className="sessions-closed-at">{t('sessionsTab.column.closedAt')}</th>}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.sessionKey} data-session-key={row.sessionKey} className={selected.has(row.sessionKey) ? 'is-selected' : undefined}>
            {!closed && <td className="sessions-check"><Check row={row} selected={selected} locked={locked} onToggle={onToggle} /></td>}
            <th scope="row"><button type="button" className="sessions-name" disabled={locked} title={row.name} onClick={() => onOpen(row)}>{row.name}</button></th>
            <td className="sessions-wide" title={row.workspace}>{row.workspace}</td>
            <td title={row.meta?.project?.name}>{row.meta?.project?.name ?? <None />}</td>
            <td title={row.meta?.duty ?? undefined}>{row.meta?.duty}</td>
            <td className="sessions-wide" title={row.meta?.goal ?? undefined}>{row.meta?.goal}</td>
            <td>{row.meta?.progress ? <SessionProgressChip state={row.meta.progress.state} /> : <None />}</td>
            {closed && <td className="sessions-closed-at">{row.meta?.closedAt && <ClosedAt at={row.meta.closedAt} />}</td>}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
