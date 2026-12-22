// FR-SBOARD-020: which session gave work to which, and when, as the server sees it pass by. What was said is not kept.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';

export interface Handoff {
  from: { key: string; name: string };
  to: string;
  via: 'tab' | 'message';
}

export class HandoffLog {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date = () => new Date()) {}

  // @req DR-SBOARD-010 AC-2
  record({ from, to, via }: Handoff): void {
    if (from.key === to) return;
    this.db.prepare('INSERT INTO session_handoffs (from_key, from_name, to_key, via, at) VALUES (?, ?, ?, ?, ?)').run(from.key, from.name, to, via, this.now().toISOString());
  }
}
