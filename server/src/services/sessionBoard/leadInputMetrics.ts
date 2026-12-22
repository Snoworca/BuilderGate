// OBS-SBOARD-001: how much is typed into the sessions that receive reports, per hour. Numbers only, never text.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { codePoints } from './sessionReportsStore.js';

export type LeadInputKind = 'raw' | 'notice' | 'batched';
/** The sender of a batched line, which stands for several. */
export const SEVERAL_SENDERS = '*';

const HOUR_MS = 3_600_000;
const KINDS: readonly LeadInputKind[] = ['raw', 'notice', 'batched'];

export interface LeadInputSums { count: number; typedChars: number; sourceChars: number }
export interface LeadInputRow extends LeadInputSums {
  hour: string;
  recipientSessionKey: string;
  recipientAlias: string;
  senderSessionKey: string;
  senderAlias: string;
  kind: LeadInputKind;
}
export interface LeadInput { rows: LeadInputRow[]; totals: Record<LeadInputKind, LeadInputSums> }

const SELECT = `SELECT hour_start AS hour, recipient_session_key AS recipientSessionKey, sender_session_key AS senderSessionKey, kind,
  count, typed_chars AS typedChars, source_chars AS sourceChars FROM lead_input_hourly`;

const hourOf = (ms: number) => new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();

function totalsOf(rows: readonly LeadInputRow[]): LeadInput['totals'] {
  const totals = Object.fromEntries(KINDS.map((kind) => [kind, { count: 0, typedChars: 0, sourceChars: 0 }])) as LeadInput['totals'];
  for (const { kind, count, typedChars, sourceChars } of rows) {
    totals[kind].count += count;
    totals[kind].typedChars += typedChars;
    totals[kind].sourceChars += sourceChars;
  }
  return totals;
}

export class LeadInputMetrics {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date, private readonly aliasOf: (sessionKey: string) => string) {}

  // @req OBS-SBOARD-001 AC-1 AC-4
  typed(recipient: string, sender: string, kind: LeadInputKind, text: string, prompts: readonly string[]): void {
    const hour = hourOf(this.now().getTime());
    if (!this.db.prepare('SELECT 1 FROM lead_input_hourly WHERE hour_start = ? LIMIT 1').get(hour)) this.logHourBefore(hour);
    this.db.prepare(`INSERT INTO lead_input_hourly VALUES (?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT DO UPDATE SET count = count + 1, typed_chars = typed_chars + excluded.typed_chars, source_chars = source_chars + excluded.source_chars`)
      .run(hour, recipient, sender, kind, codePoints(text), prompts.reduce((sum, prompt) => sum + codePoints(prompt), 0));
  }

  // @req OBS-SBOARD-001 AC-2
  /** The running hour and the ones before it, `hours` in all. */
  recent(hours: number): LeadInput {
    const rows = this.rows('hour_start >= ?', hourOf(this.now().getTime() - (hours - 1) * HOUR_MS));
    return { rows, totals: totalsOf(rows) };
  }

  private rows(where: string, value: string): LeadInputRow[] {
    const rows = this.db.prepare(`${SELECT} WHERE ${where} ORDER BY hour_start, rowid`).all(value) as Array<Omit<LeadInputRow, 'recipientAlias' | 'senderAlias'>>;
    return rows.map(({ hour, recipientSessionKey, senderSessionKey, ...rest }) => ({
      hour, recipientSessionKey, recipientAlias: this.aliasOf(recipientSessionKey), senderSessionKey, senderAlias: this.aliasOf(senderSessionKey), ...rest,
    }));
  }

  // @req OBS-SBOARD-001 AC-3 AC-4
  /** The last hour anything was typed in, one line per recipient. */
  private logHourBefore(hour: string): void {
    const { last } = this.db.prepare('SELECT MAX(hour_start) AS last FROM lead_input_hourly WHERE hour_start < ?').get(hour) as { last: string | null };
    if (last === null) return;
    const rows = this.rows('hour_start = ?', last);
    const byAlias = new Map(rows.map((row) => [row.recipientSessionKey, row.recipientAlias]));
    for (const [sessionKey, alias] of [...byAlias].sort(([, a], [, b]) => (a < b ? -1 : 1))) {
      const totals = totalsOf(rows.filter((row) => row.recipientSessionKey === sessionKey));
      const parts = KINDS.map((kind) => `${kind}=${totals[kind].count}/${totals[kind].typedChars}`).join(' ');
      const source = KINDS.reduce((sum, kind) => sum + totals[kind].sourceChars, 0);
      console.log(`[SessionBoard] lead-input hour=${last} recipient=${alias} ${parts} source=${source}`);
    }
  }
}
