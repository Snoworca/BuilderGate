// FR-SBOARD-019: what each session is for, over sessions.db. Decides who may write a field and keeps who changed what.
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { FoundRepository } from './projectRepository.js';
import { codePoints } from './sessionReportsStore.js';

export const PROGRESS_STATES = ['in_progress', 'blocked', 'review', 'done'] as const;
/** The most code points each field takes; for progress, its summary. */
export const FIELD_LIMITS = { project: 80, duty: 40, goal: 500, progress: 200, agentNote: 200, userMemo: 2_000 } as const;

export type WriteSource = 'user' | 'supervisor' | 'self' | 'system';
export type MetaField = 'project' | 'duty' | 'goal' | 'progress' | 'agentNote' | 'userMemo';
export type ProgressState = typeof PROGRESS_STATES[number];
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
  progress?: { state: ProgressState; summary?: string } | null;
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

export type HistoryField = MetaField | 'supervisor';
export type HistoryValue = string | { state: string; summary: string } | null;

export interface HistoryRow {
  id: number;
  at: string;
  field: HistoryField;
  oldValue: HistoryValue;
  newValue: HistoryValue;
  source: WriteSource;
  actorSessionKey: string | null;
}

export interface Project {
  id: number;
  name: string;
  /** system while the name is the one a repository was found under. */
  nameSource: 'user' | 'system';
  rootPath: string | null;
  /** The origin of its repository, without user, password and token. */
  remoteUrl: string | null;
  openSessions: number;
  closedSessions: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProjectChanges {
  name?: string;
  /** null clears it. */
  rootPath?: string | null;
}

export type ProjectRefusal = 'INVALID_VALUE' | 'PROJECT_NOT_FOUND' | 'PROJECT_NAME_TAKEN';
export type ProjectResult = { ok: true; project: Project } | { ok: false; code: ProjectRefusal };
export type MergeResult =
  | { ok: true; project: Project; movedSessions: string[] }
  | { ok: false; code: 'INVALID_VALUE' | 'PROJECT_NOT_FOUND' };

export type MetaWriteResult =
  | { ok: true; changedProjects: Project[] }
  | { ok: false; code: 'SESSION_META_NOT_FOUND'; field?: undefined }
  | { ok: false; code: 'INVALID_VALUE' | WriteRefusal; field: MetaField };

type MetaRow = Record<string, string | null> & { session_key: string; tab_id: string; project_id: number | null };

const FIELDS: readonly MetaField[] = ['project', 'duty', 'goal', 'progress', 'agentNote', 'userMemo'];
/** The name of a field in board_history and before _source in session_meta. */
const STORED_NAME: Record<MetaField, string> = { project: 'project', duty: 'duty', goal: 'goal', progress: 'progress', agentNote: 'agent_note', userMemo: 'user_memo' };
/** The columns of session_meta that hold the value of a field. */
const VALUE_COLUMNS: Record<MetaField, readonly string[]> = {
  project: ['project_id'], duty: ['duty_label'], goal: ['goal'], progress: ['progress_state', 'progress_summary', 'progress_reported_at'], agentNote: ['agent_note'], userMemo: ['user_memo'],
};
const HISTORY_FIELD = Object.fromEntries([...FIELDS.map((field) => [STORED_NAME[field], field]), ['supervisor', 'supervisor']]) as Record<string, HistoryField>;
const RANK: Record<WriteSource, number> = { user: 4, supervisor: 3, self: 2, system: 1 };
const SET_BY: Record<Exclude<WriteSource, 'system'>, WriteRefusal> = { user: 'FIELD_SET_BY_USER', supervisor: 'FIELD_SET_BY_SUPERVISOR', self: 'FIELD_SET_BY_SELF' };
const SELF_WRITABLE: ReadonlySet<MetaField> = new Set(['project', 'progress', 'agentNote']);

const ROOT_PATH_LIMIT = 4_096;

const DAY_MS = 86_400_000;
const CLOSED_SESSION_DAYS = 90;
const CLOSED_SESSION_ROWS = 2_000;
const LINEAGE_DAYS = 90;
const HANDLED_REPORT_DAYS = 30;
const REPORT_DAYS = 90;
const REPORT_ROWS_PER_RECIPIENT = 5_000;
const LEAD_INPUT_DAYS = 30;

const SELECT_META = 'SELECT m.*, p.name AS project_name FROM session_meta m LEFT JOIN projects p ON p.id = m.project_id';

const SELECT_PROJECT = `SELECT id, name, name_source AS nameSource, root_path AS rootPath, remote_url AS remoteUrl,
  (SELECT count(*) FROM session_meta WHERE project_id = projects.id AND closed_at IS NULL) AS openSessions,
  (SELECT count(*) FROM session_meta WHERE project_id = projects.id AND closed_at IS NOT NULL) AS closedSessions,
  created_at AS createdAt, updated_at AS updatedAt FROM projects`;
const INSERT_HISTORY = 'INSERT INTO board_history (session_key, field, old_value, new_value, source, actor_session_key, at) VALUES (?, ?, ?, ?, ?, ?, ?)';

// @req FR-SBOARD-019 AC-1 AC-2
export function checkFieldWrite(field: MetaField, currentSource: WriteSource | null, writer: WriteSource): WriteRefusal | null {
  if (writer === 'self' && !SELF_WRITABLE.has(field)) return 'FIELD_NOT_SELF_WRITABLE';
  // @req IR-SBOARD-002 AC-2: progress is a report that goes stale, so the next one always counts.
  if (writer === 'self' && field === 'progress') return null;
  if (currentSource !== null && currentSource !== 'system' && RANK[writer] < RANK[currentSource]) return SET_BY[currentSource];
  // A session names its own project only while nobody else did.
  if (writer === 'self' && field === 'project' && currentSource === 'system') return 'FIELD_NOT_SELF_WRITABLE';
  return null;
}

export const isProgressState = (value: unknown): value is ProgressState => (PROGRESS_STATES as readonly unknown[]).includes(value);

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

const rootPathOf = (value: unknown) => (value === null ? null : label(value, ROOT_PATH_LIMIT));

// @req IR-SBOARD-002 AC-1
function progress(value: unknown): MetaChanges['progress'] | undefined {
  const { state, summary } = (value ?? {}) as Record<string, unknown>;
  const text = summary === undefined ? '' : label(summary, FIELD_LIMITS.progress);
  return isProgressState(state) && text !== undefined ? { state, summary: text } : undefined;
}

// @req DR-SBOARD-002 AC-3 AC-4
const CLEAN: Record<MetaField, (value: unknown) => unknown> = {
  project: (value) => label(value, FIELD_LIMITS.project),
  duty: (value) => label(value, FIELD_LIMITS.duty),
  goal: (value) => label(value, FIELD_LIMITS.goal),
  progress,
  agentNote: (value) => note(value, FIELD_LIMITS.agentNote),
  userMemo: (value) => note(value, FIELD_LIMITS.userMemo),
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

/** What a session reads as before its first write. */
export function emptyMeta(sessionKey: string): Omit<SessionMeta, 'tabId'> {
  return {
    sessionKey, workspaceId: null, project: null, duty: null, goal: null, progress: null, agentNote: null, userMemo: null,
    sources: { project: null, duty: null, goal: null, progress: null, agentNote: null, userMemo: null },
    supervisorSessionKey: null, cwd: null, createdAt: null, updatedAt: null, closedAt: null,
  };
}

/** The value of a field as board_history keeps it. */
function historyValue(field: MetaField, meta: SessionMeta | undefined): string | null {
  if (!meta) return null;
  if (field === 'project') return meta.project?.name ?? null;
  if (field === 'progress') return meta.progress && `${meta.progress.state}: ${meta.progress.summary}`;
  return meta[field];
}

/** The reverse of historyValue. */
function shownHistoryValue(field: HistoryField, stored: string | null): HistoryValue {
  if (field !== 'progress' || stored === null) return stored;
  const [state] = stored.split(': ', 1);
  return { state, summary: stored.slice(state.length + 2) };
}

export class SessionMetaStore {
  constructor(private readonly db: SqliteDatabase, private readonly now: () => Date = () => new Date()) {}

  // @req FR-SBOARD-019 AC-6
  /** undefined when nothing was ever written about the session. */
  get(sessionKey: string): SessionMeta | undefined {
    const row = this.db.prepare(`${SELECT_META} WHERE m.session_key = ?`).get(sessionKey) as MetaRow | undefined;
    return row && metaOf(row);
  }

  /** Every session something was written about, closed ones too, oldest first. */
  list(): SessionMeta[] {
    return (this.db.prepare(`${SELECT_META} ORDER BY m.created_at, m.session_key`).all() as MetaRow[]).map(metaOf);
  }

  openRows(): Array<{ sessionKey: string; tabId: string }> {
    return this.db.prepare('SELECT session_key AS sessionKey, tab_id AS tabId FROM session_meta WHERE closed_at IS NULL').all() as Array<{ sessionKey: string; tabId: string }>;
  }

  // @req FR-SBOARD-019 AC-1 AC-2 AC-3 AC-4 AC-6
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
      if (!before) this.insertSession(sessionKey, tab!, at);
      const columns = this.columnsOf(values, writer.source, at, before);
      if (changes.supervisor !== undefined) columns.supervisor_session_key = changes.supervisor;
      this.update(sessionKey, columns, at);
      const after = this.get(sessionKey)!;
      const record = (field: string, oldValue: string | null, newValue: string | null) => {
        if (oldValue === newValue) return;
        this.db.prepare(INSERT_HISTORY).run(sessionKey, field, oldValue, newValue, writer.source, writer.sessionKey, at);
      };
      for (const field of FIELDS) record(STORED_NAME[field], historyValue(field, before), historyValue(field, after));
      record('supervisor', before?.supervisorSessionKey ?? null, after.supervisorSessionKey);
      return { ok: true, changedProjects: before?.project?.id === after.project?.id ? [] : this.projectsWith([before?.project?.id, after.project?.id]) };
    });
  }

  // @req FR-SBOARD-017 AC-1 AC-3
  /** Puts a session into the project of its repository unless somebody else chose its project. */
  assignRepository(sessionKey: string, tab: DeskTab, repository: FoundRepository): { sessionChanged: boolean; changedProjects: Project[] } {
    return inTransaction(this.db, () => {
      const before = this.get(sessionKey);
      if (checkFieldWrite('project', before?.sources.project ?? null, 'system')) return { sessionChanged: false, changedProjects: [] };
      const at = this.now().toISOString();
      const { id, changed } = this.projectOfRepository(repository, at);
      if (before?.project?.id === id) return { sessionChanged: false, changedProjects: changed ? this.projectsWith([id]) : [] };
      if (!before) this.insertSession(sessionKey, tab, at);
      this.update(sessionKey, { project_id: id, project_source: 'system' }, at);
      this.db.prepare(INSERT_HISTORY).run(sessionKey, 'project', before?.project?.name ?? null, this.projectById(id)!.name, 'system', null, at);
      return { sessionChanged: true, changedProjects: this.projectsWith([before?.project?.id, id]) };
    });
  }

  // @req FR-SBOARD-017 AC-2
  private projectOfRepository(repository: FoundRepository, at: string): { id: number; changed: boolean } {
    const known = this.db.prepare('SELECT project_id AS id FROM project_repositories WHERE repository_key = ?').get(repository.key) as { id: number } | undefined;
    const id = known?.id ?? this.projectForNewRepository(repository.name, at);
    if (!known) this.db.prepare('INSERT INTO project_repositories (repository_key, project_id, created_at) VALUES (?, ?, ?)').run(repository.key, id, at);
    const filled = this.db.prepare(`UPDATE projects SET root_path = coalesce(root_path, ?1), remote_url = coalesce(remote_url, ?2), updated_at = ?3
      WHERE id = ?4 AND (root_path IS NULL OR (remote_url IS NULL AND ?2 IS NOT NULL))`).run(repository.rootPath, repository.remoteUrl, at, id);
    return { id, changed: filled.changes !== 0 };
  }

  private projectForNewRepository(folderName: string, at: string): number {
    const cut = (suffix: string) => [...folderName].slice(0, FIELD_LIMITS.project - suffix.length).join('') + suffix;
    const named = this.projectByKey(projectNameKey(cut('')));
    const taken = named && this.db.prepare('SELECT 1 FROM project_repositories WHERE project_id = ?').get(named.id) !== undefined;
    if (named && !taken) return named.id;
    let name = cut('');
    for (let number = 2; this.projectByKey(projectNameKey(name)); number += 1) name = cut(` (${number})`);
    return this.insertProject(name, null, at, 'system').id;
  }

  private projectsWith(ids: ReadonlyArray<number | undefined>): Project[] {
    return ids.flatMap((id) => (id === undefined ? [] : this.projectById(id) ?? []));
  }

  private insertSession(sessionKey: string, tab: DeskTab, at: string): void {
    this.db.prepare('INSERT INTO session_meta (session_key, tab_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .run(sessionKey, tab.id, tab.workspaceId, at, at);
  }

  // @req IR-SBOARD-002 AC-3
  /** The changes of a session older than `beforeId` (null: from the last one), newest first. */
  history(sessionKey: string, beforeId: number | null, limit: number): HistoryRow[] {
    const rows = this.db.prepare(`SELECT id, at, field, old_value AS oldValue, new_value AS newValue, source, actor_session_key AS actorSessionKey
      FROM board_history WHERE session_key = ?1 AND (?2 IS NULL OR id < ?2) ORDER BY id DESC LIMIT ?3`).all(sessionKey, beforeId, limit);
    return (rows as Array<HistoryRow & { field: string; oldValue: string | null; newValue: string | null }>).map((row) => {
      const field = HISTORY_FIELD[row.field];
      return { ...row, field, oldValue: shownHistoryValue(field, row.oldValue), newValue: shownHistoryValue(field, row.newValue) };
    });
  }

  // @req FR-SBOARD-005 AC-1
  /** Answers whether there was a row to close. */
  close(sessionKey: string, lastCwd: string | null): boolean {
    const at = this.now().toISOString();
    return this.db.prepare('UPDATE session_meta SET closed_at = ?, last_cwd = coalesce(?, last_cwd), updated_at = ? WHERE session_key = ?')
      .run(at, lastCwd, at, sessionKey).changes !== 0;
  }

  // @req FR-SBOARD-005 AC-5
  /** Makes the row of an open tab say where the tab is now; answers whether it said something else. */
  follow(tab: DeskTab): boolean {
    const cwd = tab.lastCwd ?? null;
    return this.db.prepare(`UPDATE session_meta SET tab_id = ?1, workspace_id = ?2, last_cwd = coalesce(?3, last_cwd), closed_at = NULL, updated_at = ?4
      WHERE session_key = ?5 AND (tab_id <> ?1 OR workspace_id IS NOT ?2 OR last_cwd IS NOT coalesce(?3, last_cwd) OR closed_at IS NOT NULL)`)
      .run(tab.id, tab.workspaceId, cwd, this.now().toISOString(), tab.sessionKey).changes !== 0;
  }

  // @req FR-SBOARD-005 AC-7
  /** The session that has now what was kept for a tab: the last one its save was restored into. */
  heirOf(tabId: string): string | undefined {
    const first = this.db.prepare('SELECT session_key AS key FROM session_meta WHERE tab_id = ? ORDER BY closed_at IS NULL DESC, created_at DESC, rowid DESC LIMIT 1')
      .get(tabId) as { key: string } | undefined;
    const next = this.db.prepare('SELECT new_session_key AS key FROM session_key_lineage WHERE old_session_key = ? ORDER BY at DESC, rowid DESC LIMIT 1');
    // A sessionKey may come back, so a key is followed once.
    const followed = new Set<string>();
    let heir = first?.key;
    for (let key = heir; key !== undefined && !followed.has(key); key = (next.get(key) as { key: string } | undefined)?.key) {
      followed.add(key);
      if (this.get(key)) heir = key;
    }
    return heir;
  }

  // @req FR-SBOARD-005 AC-2
  /** Hands the fields of a session to the tab that replaced it; answers the sessions whose row changed. */
  inherit(oldKey: string, tab: DeskTab): string[] {
    return inTransaction(this.db, () => this.handOver(oldKey, tab, 'restore'));
  }

  // @req FR-SBOARD-005 AC-4
  /** The tab of the row now carries another sessionKey; answers the sessions whose row changed. */
  rekey(oldKey: string, tab: DeskTab): string[] {
    return inTransaction(this.db, () => {
      if (this.get(tab.sessionKey!)) return this.handOver(oldKey, tab, 'rekey');
      this.db.prepare('UPDATE session_meta SET session_key = ?, updated_at = ? WHERE session_key = ?').run(tab.sessionKey, this.now().toISOString(), oldKey);
      this.db.prepare('UPDATE board_history SET session_key = ? WHERE session_key = ?').run(tab.sessionKey, oldKey);
      return [tab.sessionKey!, ...this.link(oldKey, tab.id, tab, 'rekey')];
    });
  }

  /** Copies every field the new row does not have yet, and closes the old row. */
  private handOver(oldKey: string, tab: DeskTab, reason: 'restore' | 'rekey'): string[] {
    const at = this.now().toISOString();
    const old = this.db.prepare('SELECT * FROM session_meta WHERE session_key = ?').get(oldKey) as MetaRow;
    this.db.prepare('INSERT INTO session_meta (session_key, tab_id, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (session_key) DO NOTHING')
      .run(tab.sessionKey, tab.id, tab.workspaceId, at, at);
    for (const field of FIELDS) {
      const source = `${STORED_NAME[field]}_source`;
      const columns = [...VALUE_COLUMNS[field], source];
      // A new tab may have been given the project of its folder already; what somebody chose comes before that.
      const replaceable = old[source] === null || old[source] === 'system' ? `${source} IS NULL` : `coalesce(${source}, 'system') = 'system'`;
      this.db.prepare(`UPDATE session_meta SET ${columns.map((name) => `${name} = ?`).join(', ')} WHERE session_key = ? AND ${replaceable}`)
        .run(...columns.map((name) => old[name]), tab.sessionKey);
    }
    this.db.prepare('UPDATE session_meta SET supervisor_session_key = coalesce(supervisor_session_key, ?) WHERE session_key = ?').run(old.supervisor_session_key, tab.sessionKey);
    this.db.prepare('UPDATE session_meta SET closed_at = coalesce(closed_at, ?), updated_at = ? WHERE session_key = ?').run(at, at, oldKey);
    return [oldKey, tab.sessionKey!, ...this.link(oldKey, old.tab_id, tab, reason)];
  }

  /** Records that one key became another and points the reports and supervisor links at the new one. */
  private link(oldKey: string, oldTabId: string, tab: DeskTab, reason: 'restore' | 'rekey'): string[] {
    this.db.prepare('INSERT INTO session_key_lineage (old_session_key, new_session_key, old_tab_id, new_tab_id, reason, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING')
      .run(oldKey, tab.sessionKey, oldTabId, tab.id, reason, this.now().toISOString());
    this.db.prepare('UPDATE session_reports SET recipient_session_key = ? WHERE recipient_session_key = ?').run(tab.sessionKey, oldKey);
    return (this.db.prepare('UPDATE session_meta SET supervisor_session_key = ? WHERE supervisor_session_key = ? RETURNING session_key').all(tab.sessionKey, oldKey) as Array<{ session_key: string }>)
      .map((row) => row.session_key);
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

  openKeysOfProject(id: number): string[] {
    return (this.db.prepare('SELECT session_key FROM session_meta WHERE project_id = ? AND closed_at IS NULL').all(id) as Array<{ session_key: string }>).map((row) => row.session_key);
  }

  projects(): Project[] {
    return this.db.prepare(`${SELECT_PROJECT} ORDER BY name_key`).all() as Project[];
  }

  // @req IR-SBOARD-001 AC-3
  createProject(changes: ProjectChanges): ProjectResult {
    const name = label(changes.name, FIELD_LIMITS.project);
    const rootPath = rootPathOf(changes.rootPath ?? null);
    if (name === undefined || rootPath === undefined) return { ok: false, code: 'INVALID_VALUE' };
    if (this.projectByKey(projectNameKey(name))) return { ok: false, code: 'PROJECT_NAME_TAKEN' };
    return { ok: true, project: this.insertProject(name, rootPath, this.now().toISOString()) };
  }

  // @req IR-SBOARD-001 AC-3
  updateProject(id: number, changes: ProjectChanges): ProjectResult {
    const known = this.projectById(id);
    if (!known) return { ok: false, code: 'PROJECT_NOT_FOUND' };
    const name = changes.name === undefined ? known.name : label(changes.name, FIELD_LIMITS.project);
    const rootPath = changes.rootPath === undefined ? known.rootPath : rootPathOf(changes.rootPath);
    if (name === undefined || rootPath === undefined) return { ok: false, code: 'INVALID_VALUE' };
    const nameKey = projectNameKey(name);
    const holder = this.projectByKey(nameKey);
    if (holder && holder.id !== id) return { ok: false, code: 'PROJECT_NAME_TAKEN' };
    const updatedAt = this.now().toISOString();
    // @req FR-SBOARD-018 AC-3
    const nameSource = changes.name === undefined ? known.nameSource : 'user';
    this.db.prepare('UPDATE projects SET name = ?, name_key = ?, name_source = ?, root_path = ?, updated_at = ? WHERE id = ?').run(name, nameKey, nameSource, rootPath, updatedAt, id);
    return { ok: true, project: { ...known, name, nameSource, rootPath, updatedAt } };
  }

  // @req FR-SBOARD-018 AC-1 AC-2 AC-4
  // @req DR-SBOARD-003 AC-4
  /** Gives the sessions and repositories of a project to another one and removes it. */
  mergeProjects(id: number, intoId: unknown): MergeResult {
    if (typeof intoId !== 'number' || intoId === id) return { ok: false, code: 'INVALID_VALUE' };
    return inTransaction(this.db, () => {
      const from = this.projectById(id);
      const into = this.projectById(intoId);
      if (!from || !into) return { ok: false, code: 'PROJECT_NOT_FOUND' };
      const at = this.now().toISOString();
      const movedSessions = (this.db.prepare('UPDATE session_meta SET project_id = ?, updated_at = ? WHERE project_id = ? RETURNING session_key').all(intoId, at, id) as Array<{ session_key: string }>)
        .map((row) => row.session_key);
      const record = this.db.prepare(INSERT_HISTORY);
      for (const key of movedSessions) record.run(key, 'project', from.name, into.name, 'user', null, at);
      // A later session of that repository then goes to the project that stays.
      this.db.prepare('UPDATE project_repositories SET project_id = ? WHERE project_id = ?').run(intoId, id);
      this.db.prepare('DELETE FROM projects WHERE id = ?').run(id);
      this.db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(at, intoId);
      return { ok: true, project: this.projectById(intoId)!, movedSessions };
    });
  }

  private columnsOf(values: Partial<Record<MetaField, unknown>>, source: WriteSource, at: string, before: SessionMeta | undefined) {
    const columns: Record<string, unknown> = {};
    for (const field of FIELDS) {
      const value = values[field];
      if (value === undefined) continue;
      // @req FR-SBOARD-019 AC-8
      columns[`${STORED_NAME[field]}_source`] = value === null ? null : source;
      if (field === 'project') {
        columns.project_id = value === null ? null : this.projectNamed(value as string, at).id;
      } else if (field === 'progress') {
        const reported = value as NonNullable<MetaChanges['progress']> | null;
        // @req FR-SBOARD-019 AC-9: the state alone, chosen again, is no report, so the last one stays with its time.
        if (reported?.summary === '' && reported.state === before?.progress?.state) continue;
        columns.progress_state = reported?.state ?? null;
        columns.progress_summary = reported?.summary ?? null;
        columns.progress_reported_at = reported && at;
      } else {
        columns[VALUE_COLUMNS[field][0]] = value;
      }
    }
    return columns;
  }

  private update(sessionKey: string, columns: Record<string, unknown>, at: string): void {
    const names = Object.keys(columns);
    this.db.prepare(`UPDATE session_meta SET ${[...names, 'updated_at'].map((name) => `${name} = ?`).join(', ')} WHERE session_key = ?`)
      .run(...Object.values(columns), at, sessionKey);
  }

  // @req FR-SBOARD-019 AC-5
  private projectNamed(name: string, at: string): Project {
    return this.projectByKey(projectNameKey(name)) ?? this.insertProject(name, null, at);
  }

  private projectById(id: number): Project | undefined {
    return this.db.prepare(`${SELECT_PROJECT} WHERE id = ?`).get(id) as Project | undefined;
  }

  private projectByKey(nameKey: string): Project | undefined {
    return this.db.prepare(`${SELECT_PROJECT} WHERE name_key = ?`).get(nameKey) as Project | undefined;
  }

  private insertProject(name: string, rootPath: string | null, at: string, nameSource: Project['nameSource'] = 'user'): Project {
    const { lastInsertRowid } = this.db.prepare('INSERT INTO projects (name, name_key, name_source, root_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(name, projectNameKey(name), nameSource, rootPath, at, at);
    return this.projectById(Number(lastInsertRowid))!;
  }
}
