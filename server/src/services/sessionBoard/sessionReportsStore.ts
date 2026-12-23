// FR-SBOARD-006, FR-SBOARD-007: the reports sent to a session or a role, over sessions.db.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { ProgressState } from './sessionMetaStore.js';

export type ReportRole = 'lead' | 'coordinator';
export type ReportDelivery = 'raw' | 'notice' | 'held' | 'batched' | 'stored';
export type ReportStatus = 'unread' | 'unhandled' | 'all';

export interface NewReport {
  sender: { sessionKey: string; alias: string };
  /** null when it is for whoever holds the role. */
  recipient: string | null;
  role: ReportRole | null;
  /** Of the coordinator role. */
  workspaceId: string | null;
  kind: 'message' | 'progress';
  state: ProgressState | null;
  summary: string;
  body: string;
  delivery: ReportDelivery;
}

/** Whose reports are read: those of the session and those of the roles it holds now. */
export interface InboxOwner {
  sessionKey: string;
  lead: boolean;
  coordinatorOf: string | null;
}

export interface InboxReport {
  id: string;
  sender: { sessionKey: string; alias: string };
  kind: 'message' | 'progress';
  state: ProgressState | null;
  summary: string;
  receivedAt: string;
  readAt: string | null;
  handledAt: string | null;
}

export interface WholeReport extends InboxReport {
  body: string;
  handledNote: string | null;
}

export interface Inbox {
  reports: InboxReport[];
  unreadCount: number;
  unhandledCount: number;
}

export const reportName = (id: number): string => `R-${id}`;
export const codePoints = (text: string): number => [...text].length;
/** The first `limit` code points, on one line. */
export const oneLine = (text: string, limit: number): string => [...text.replace(/[\r\n]+/g, ' ')].slice(0, limit).join('');

const VISIBLE = `(recipient_session_key = ? OR (recipient_role = 'lead' AND ? = 1) OR (recipient_role = 'coordinator' AND recipient_workspace_id = ?))`;
const STATUS: Record<ReportStatus, string> = { unread: 'AND read_at IS NULL', unhandled: 'AND handled_at IS NULL', all: '' };

const ownerValues = ({ sessionKey, lead, coordinatorOf }: InboxOwner) => [sessionKey, lead ? 1 : 0, coordinatorOf];

function reportOf(row: Record<string, unknown>): InboxReport {
  return {
    id: reportName(Number(row.id)),
    sender: { sessionKey: String(row.sender_session_key), alias: String(row.sender_alias) },
    kind: row.kind as InboxReport['kind'],
    state: row.state as InboxReport['state'],
    summary: String(row.summary),
    receivedAt: String(row.received_at),
    readAt: row.read_at as string | null,
    handledAt: row.handled_at as string | null,
  };
}

export class SessionReportsStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date) {}

  // @req FR-SBOARD-006 AC-1 AC-4
  add(report: NewReport): number {
    const { lastInsertRowid } = this.db.prepare(`INSERT INTO session_reports
      (sender_session_key, sender_alias, recipient_session_key, recipient_role, recipient_workspace_id, kind, state, summary, body, body_chars, delivery, received_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(report.sender.sessionKey, report.sender.alias, report.recipient, report.role, report.workspaceId, report.kind, report.state,
        report.summary, report.body, codePoints(report.body), report.delivery, this.now().toISOString());
    return Number(lastInsertRowid);
  }

  /** A report typed as a whole was read with it. */
  delivered(id: number, delivery: ReportDelivery): void {
    this.db.prepare('UPDATE session_reports SET delivery = ?, read_at = COALESCE(read_at, ?) WHERE id = ?')
      .run(delivery, delivery === 'raw' ? this.now().toISOString() : null, id);
  }

  // @req FR-SBOARD-008 AC-6
  isUnread(id: number): boolean {
    return this.db.prepare('SELECT 1 FROM session_reports WHERE id = ? AND read_at IS NULL').get(id) !== undefined;
  }

  // @req FR-SBOARD-007 AC-1 AC-4
  list(owner: InboxOwner, status: ReportStatus, limit: number): Inbox {
    const rows = this.db.prepare(`SELECT * FROM session_reports WHERE ${VISIBLE} ${STATUS[status]} ORDER BY id LIMIT ?`)
      .all(...ownerValues(owner), limit) as Array<Record<string, unknown>>;
    return { reports: rows.map(reportOf), unreadCount: this.count(owner, 'unread'), unhandledCount: this.count(owner, 'unhandled') };
  }

  count(owner: InboxOwner, status: ReportStatus): number {
    const row = this.db.prepare(`SELECT COUNT(*) AS n FROM session_reports WHERE ${VISIBLE} ${STATUS[status]}`).get(...ownerValues(owner)) as { n: number };
    return Number(row.n);
  }

  // @req FR-SBOARD-007 AC-2 AC-4
  read(owner: InboxOwner, id: number): WholeReport | undefined {
    this.db.prepare(`UPDATE session_reports SET read_at = ? WHERE id = ? AND read_at IS NULL AND ${VISIBLE}`)
      .run(this.now().toISOString(), id, ...ownerValues(owner));
    const row = this.db.prepare(`SELECT * FROM session_reports WHERE id = ? AND ${VISIBLE}`).get(id, ...ownerValues(owner)) as Record<string, unknown> | undefined;
    return row && { ...reportOf(row), body: String(row.body), handledNote: row.handled_note as string | null };
  }

  // @req FR-SBOARD-007 AC-3 AC-4
  /** Answers whether the owner has that report. */
  mark(owner: InboxOwner, id: number, as: 'read' | 'handled', note: string | null): boolean {
    const at = this.now().toISOString();
    const handled = as === 'handled';
    const { changes } = this.db.prepare(`UPDATE session_reports
      SET read_at = COALESCE(read_at, ?), handled_at = COALESCE(handled_at, ?), handled_note = COALESCE(?, handled_note) WHERE id = ? AND ${VISIBLE}`)
      .run(at, handled ? at : null, handled ? note : null, id, ...ownerValues(owner));
    return Number(changes) > 0;
  }
}
