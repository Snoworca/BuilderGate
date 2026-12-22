// FR-SBOARD-004: what each session is for, over sessions.db. Decides who may write a field and keeps who changed what.
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';

export type WriteSource = 'user' | 'supervisor' | 'self' | 'system';
export type MetaField = 'project' | 'duty' | 'goal' | 'progress' | 'agentNote' | 'userMemo';
export type ProgressState = 'in_progress' | 'blocked' | 'review' | 'done';
export type WriteRefusal = 'FIELD_SET_BY_USER' | 'FIELD_SET_BY_SUPERVISOR' | 'FIELD_SET_BY_SELF' | 'FIELD_NOT_SELF_WRITABLE';

/** An open tab, as the workspace service keeps it. */
export interface DeskTab {
  id: string;
  sessionKey?: string;
  workspaceId: string;
  lastCwd?: string;
}

export interface MetaWriter {
  source: WriteSource;
  /** The session that writes; null for the user and the system. */
  sessionKey: string | null;
}

/** null clears a field. */
export interface MetaChanges {
  project?: string | null;
  duty?: string | null;
  goal?: string | null;
  progress?: { state: ProgressState; summary: string } | null;
  agentNote?: string | null;
  userMemo?: string | null;
  /** The sessionKey of the supervisor. It has no rank: the caller decides when it changes. */
  supervisor?: string | null;
}

export interface SessionMeta {
  sessionKey: string;
  tabId: string;
  workspaceId: string | null;
  project: { id: number; name: string } | null;
  duty: string | null;
  goal: string | null;
  progress: { state: ProgressState; summary: string; reportedAt: string } | null;
  agentNote: string | null;
  userMemo: string | null;
  sources: Record<MetaField, WriteSource | null>;
  supervisorSessionKey: string | null;
  cwd: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  closedAt: string | null;
}

export interface Project {
  id: number;
  name: string;
  rootPath: string | null;
  createdAt: string;
  updatedAt: string;
}

export type MetaWriteResult =
  | { ok: true; createdProject: Project | null }
  | { ok: false; code: 'SESSION_META_NOT_FOUND'; field?: undefined }
  | { ok: false; code: 'INVALID_VALUE' | WriteRefusal; field: MetaField };

type MetaRow = Record<string, string | null> & { session_key: string; tab_id: string; project_id: number | null };

const FIELDS: readonly MetaField[] = ['project', 'duty', 'goal', 'progress', 'agentNote', 'userMemo'];
/** The name of a field in board_history and before _source in session_meta. */
const STORED_NAME: Record<MetaField, string> = { project: 'project', duty: 'duty', goal: 'goal', progress: 'progress', agentNote: 'agent_note', userMemo: 'user_memo' };
const RANK: Record<WriteSource, number> = { user: 4, supervisor: 3, self: 2, system: 1 };
const SET_BY: Record<Exclude<WriteSource, 'system'>, WriteRefusal> = { user: 'FIELD_SET_BY_USER', supervisor: 'FIELD_SET_BY_SUPERVISOR', self: 'FIELD_SET_BY_SELF' };
const SELF_WRITABLE: ReadonlySet<MetaField> = new Set(['project', 'progress', 'agentNote']);
const PROGRESS_STATES: ReadonlySet<unknown> = new Set(['in_progress', 'blocked', 'review', 'done']);

const DAY_MS = 86_400_000;
const CLOSED_SESSION_DAYS = 90;
const CLOSED_SESSION_ROWS = 2_000;
const LINEAGE_DAYS = 90;
const HANDLED_REPORT_DAYS = 30;
const REPORT_DAYS = 90;
const REPORT_ROWS_PER_RECIPIENT = 5_000;
const LEAD_INPUT_DAYS = 30;

const SELECT_META = 'SELECT m.*, p.name AS project_name FROM session_meta m LEFT JOIN projects p ON p.id = m.project_id';

const SELECT_PROJECT = 'SELECT id, name, root_path AS rootPath, created_at AS createdAt, updated_at AS updatedAt FROM projects';

// @req FR-SBOARD-004 AC-1 AC-2
export function checkFieldWrite(field: MetaField, currentSource: WriteSource | null, writer: WriteSource): WriteRefusal | null {
  if (writer === 'self' && !SELF_WRITABLE.has(field)) return 'FIELD_NOT_SELF_WRITABLE';
  if (currentSource !== null && currentSource !== 'system' && RANK[writer] < RANK[currentSource]) return SET_BY[currentSource];
  // A session names its own project only while nobody else did.
  if (writer === 'self' && field === 'project' && currentSource === 'system') return 'FIELD_NOT_SELF_WRITABLE';
  return null;
}

const codePoints = (text: string) => [...text].length;

/** The trimmed text, or undefined when it is not one of 1 to `limit` code points. */
function label(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  return text !== '' && codePoints(text) <= limit ? text : undefined;
}

/** Free text as written; an empty one is no text. */
function note(value: unknown, limit: number): string | null | undefined {
  if (typeof value !== 'string' || codePoints(value) > limit) return undefined;
  return value.trim() === '' ? null : value;
}

function progress(value: unknown): MetaChanges['progress'] | undefined {
  const { state, summary } = (value ?? {}) as Record<string, unknown>;
  const text = label(summary, 200);
  return PROGRESS_STATES.has(state) && text !== undefined ? { state: state as ProgressState, summary: text } : undefined;
}

// @req DR-SBOARD-002 AC-3 AC-4
const CLEAN: Record<MetaField, (value: unknown) => unknown> = {
  project: (value) => label(value, 80),
  duty: (value) => label(value, 40),
  goal: (value) => label(value, 500),
  progress,
  agentNote: (value) => note(value, 200),
  userMemo: (value) => note(value, 2_000),
};

// @req DR-SBOARD-002 AC-3
const projectNameKey = (name: string) => name.normalize('NFC').toLocaleLowerCase('en');

function metaOf(row: MetaRow): SessionMeta {
  const source = (field: MetaField) => row[`${STORED_NAME[field]}_source`] as WriteSource | null;
  return {
    sessionKey: row.session_key,
    tabId: row.tab_id,
    workspaceId: row.workspace_id,
    project: row.project_id === null ? null : { id: row.project_id, name: row.project_name! },
    duty: row.duty_label,
    goal: row.goal,
    progress: row.progress_state === null ? null
      : { state: row.progress_state as ProgressState, summary: row.progress_summary!, reportedAt: row.progress_reported_at! },
    agentNote: row.agent_note,
    userMemo: row.user_memo,
    sources: { project: source('project'), duty: source('duty'), goal: source('goal'), progress: source('progress'), agentNote: source('agentNote'), userMemo: source('userMemo') },
    supervisorSessionKey: row.supervisor_session_key,
    cwd: row.last_cwd,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  };
}

/** The value of a field as board_history keeps it. */
function historyValue(field: MetaField, meta: SessionMeta | undefined): string | null {
  if (!meta) return null;
  if (field === 'project') return meta.project?.name ?? null;
  if (field === 'progress') return meta.progress && `${meta.progress.state}: ${meta.progress.summary}`;
  return meta[field];
}

export class SessionMetaStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date = () => new Date()) {}

  // @req FR-SBOARD-004 AC-6
  /** undefined when nothing was ever written about the session. */
  get(sessionKey: string): SessionMeta | undefined {
    const row = this.db.prepare(`${SELECT_META} WHERE m.session_key = ?`).get(sessionKey) as MetaRow | undefined;
    return row && metaOf(row);
  }

  // @req FR-SBOARD-004 AC-1 AC-2 AC-3 AC-4 AC-6
  /** All of the changes or, when one is refused, none. */
  write(sessionKey: string, tab: DeskTab | undefined, writer: MetaWriter, changes: MetaChanges): MetaWriteResult {
    const values: Partial<Record<MetaField, unknown>> = {};
    for (const field of FIELDS) {
      const given = changes[field];
      if (given === undefined) continue;
      values[field] = given === null ? null : CLEAN[field](given);
      if (values[field] === undefined) return { ok: false, code: 'INVALID_VALUE', field };
    }
    return inTransaction(this.db, () => {
      const before = this.get(sessionKey);
      if (!before && !tab) return { ok: false, code: 'SESSION_META_NOT_FOUND' };
      for (const field of FIELDS) {
        const code = values[field] === undefined ? null : checkFieldWrite(field, before?.sources[field] ?? null, writer.source);
        if (code) return { ok: false, code, field };
      }
      const at = this.now().toISOString();
      if (!before) {
        this.db.prepare('INSERT INTO session_meta (session_key, tab_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
          .run(sessionKey, tab!.id, tab!.workspaceId, at, at);
      }
      const { columns, createdProject } = this.columnsOf(values, writer.source, at);
      if (changes.supervisor !== undefined) columns.supervisor_session_key = changes.supervisor;
      this.update(sessionKey, columns, at);
      const after = this.get(sessionKey)!;
      const record = (field: string, oldValue: string | null, newValue: string | null) => {
        if (oldValue === newValue) return;
        this.db.prepare('INSERT INTO board_history (session_key, field, old_value, new_value, source, actor_session_key, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(sessionKey, field, oldValue, newValue, writer.source, writer.sessionKey, at);
      };
      for (const field of FIELDS) record(STORED_NAME[field], historyValue(field, before), historyValue(field, after));
      record('supervisor', before?.supervisorSessionKey ?? null, after.supervisorSessionKey);
      return { ok: true, createdProject };
    });
  }

  // @req DR-SBOARD-002 AC-7
  /** Removes what is past its time; the session of an open tab stays whatever its row says. */
  purge(openKeys: ReadonlySet<string>): void {
    const nowMs = this.now().getTime();
    const before = (days: number) => new Date(nowMs - days * DAY_MS).toISOString();
    inTransaction(this.db, () => {
      const closed = (this.db.prepare('SELECT session_key, closed_at FROM session_meta WHERE closed_at IS NOT NULL ORDER BY closed_at DESC').all() as Array<{ session_key: string; closed_at: string }>)
        .filter((row) => !openKeys.has(row.session_key));
      const oldest = before(CLOSED_SESSION_DAYS);
      for (const [index, row] of closed.entries()) {
        if (index < CLOSED_SESSION_ROWS && row.closed_at >= oldest) continue;
        this.db.prepare('DELETE FROM board_history WHERE session_key = ?').run(row.session_key);
        this.db.prepare('DELETE FROM session_meta WHERE session_key = ?').run(row.session_key);
      }
      this.db.prepare('DELETE FROM session_key_lineage WHERE at < ?').run(before(LINEAGE_DAYS));
      this.db.prepare('DELETE FROM session_reports WHERE handled_at < ? OR received_at < ?').run(before(HANDLED_REPORT_DAYS), before(REPORT_DAYS));
      this.db.prepare(`DELETE FROM session_reports WHERE id IN (
        SELECT id FROM (SELECT id, row_number() OVER (
          PARTITION BY coalesce(recipient_session_key, recipient_role || ':' || coalesce(recipient_workspace_id, '')) ORDER BY received_at DESC, id DESC
        ) AS place FROM session_reports) WHERE place > ?)`).run(REPORT_ROWS_PER_RECIPIENT);
      this.db.prepare('DELETE FROM lead_input_hourly WHERE hour_start < ?').run(before(LEAD_INPUT_DAYS));
    });
  }

  private columnsOf(values: Partial<Record<MetaField, unknown>>, source: WriteSource, at: string) {
    const columns: Record<string, unknown> = {};
    let createdProject: Project | null = null;
    for (const field of FIELDS) {
      const value = values[field];
      if (value === undefined) continue;
      columns[`${STORED_NAME[field]}_source`] = source;
      if (field === 'project') {
        const { project, created } = value === null ? { project: null, created: false } : this.projectNamed(value as string, at);
        columns.project_id = project?.id ?? null;
        if (created) createdProject = project;
      } else if (field === 'progress') {
        const reported = value as NonNullable<MetaChanges['progress']> | null;
        columns.progress_state = reported?.state ?? null;
        columns.progress_summary = reported?.summary ?? null;
        columns.progress_reported_at = reported && at;
      } else {
        columns[field === 'duty' ? 'duty_label' : STORED_NAME[field]] = value;
      }
    }
    return { columns, createdProject };
  }

  private update(sessionKey: string, columns: Record<string, unknown>, at: string): void {
    const names = Object.keys(columns);
    this.db.prepare(`UPDATE session_meta SET ${[...names, 'updated_at'].map((name) => `${name} = ?`).join(', ')} WHERE session_key = ?`)
      .run(...Object.values(columns), at, sessionKey);
  }

  // @req FR-SBOARD-004 AC-5
  private projectNamed(name: string, at: string): { project: Project; created: boolean } {
    const known = this.projectByKey(projectNameKey(name));
    return known ? { project: known, created: false } : { project: this.insertProject(name, null, at), created: true };
  }

  private projectByKey(nameKey: string): Project | undefined {
    return this.db.prepare(`${SELECT_PROJECT} WHERE name_key = ?`).get(nameKey) as Project | undefined;
  }

  private insertProject(name: string, rootPath: string | null, at: string): Project {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO projects (name, name_key, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(name, projectNameKey(name), rootPath, at, at);
    return { id: Number(lastInsertRowid), name, rootPath, createdAt: at, updatedAt: at };
  }
}
