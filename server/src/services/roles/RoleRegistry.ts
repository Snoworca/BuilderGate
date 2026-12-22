// #287, #304: the lead (one for the whole server) and the coordinators (one per workspace), keyed by the
// tab's sessionKey. The lead is set and released only by the signed-in browser user (FR-MEM-025); MCP
// registers and releases coordinators only (FR-MEM-024, FR-MEM-008).
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';

export type SessionRole = 'lead' | 'coordinator';

/** The tab that holds a sessionKey now (stopped tabs too). */
export interface RoleTab {
  alias: string;
  workspaceId: string;
  workspaceName: string;
  currentSessionId: string | null;
}

export interface RolePorts {
  db: SqliteDatabase;
  now: () => Date;
  tabOf: (sessionKey: string) => RoleTab | undefined;
  /** FR-MEM-014: told the whole registry after every change, for the browsers. */
  publish: (snapshot: RoleSnapshot) => void;
}

export interface RoleItem {
  sessionKey: string;
  role: SessionRole;
  alias: string;
  currentSessionId: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  tabOpen: boolean;
  registeredBy: RoleRegistrant;
  registeredAt: string;
}

/** DR-MEM-002 AC-7, FR-MEM-007 AC-5: a session (MCP) or the browser user, who has no sessionKey. */
export type RoleRegistrant = { kind: 'session'; sessionKey: string; alias: string } | { kind: 'user'; sessionKey: null; alias: null };

// @req FR-MEM-032 AC-1
export interface RoleHistoryItem {
  id: number;
  at: string;
  event: string;
  role: SessionRole;
  /** The history stores session keys only: the alias is the open tab's, null once the tab is closed. */
  session: { sessionKey: string; alias: string | null };
  actor: { kind: 'session' | 'user' | 'system'; sessionKey: string | null; alias: string | null };
}

export interface RoleHistoryPage {
  items: RoleHistoryItem[];
  nextCursor: string | null;
}

export interface RoleSnapshot {
  lead: RoleItem | null;
  coordinators: RoleItem[];
}

/** FR-MEM-025 AC-14: what a browser receives (REST and roles:changed): the snapshot and the server time. */
export function presentRoleSnapshot(snapshot: RoleSnapshot, now: Date): RoleSnapshot & { serverTime: string } {
  return { ...snapshot, serverTime: now.toISOString() };
}

export type RoleFailure = { ok: false; code: string } & Record<string, unknown>;
export type RoleAnswer = { ok: true } & Record<string, unknown> | RoleFailure;

export interface RegisterInput {
  sessionKey: string;
  role?: string;
  replace?: boolean;
  reason?: string;
}

// @req FR-MEM-024 AC-1
export const ROLE_REASON_MAX = 500;
// @req FR-MEM-032 AC-1
export const ROLE_HISTORY_PAGE = 50;
// @req FR-MEM-007 AC-2
export const ROLE_LIST_NOTE = 'currentSessionId is for reference only and changes when a tab restarts; use sessionKey to name a session.';
const MENU_ONLY = 'The lead is set and released only from the session context menu in the browser.';
const ROLES: readonly string[] = ['lead', 'coordinator'];

interface RoleRow {
  session_key: string;
  role: SessionRole;
  registered_by_kind: 'session' | 'user';
  registered_by_session_key: string | null;
  registered_at: string;
  alias: string;
  registered_by_alias: string;
}

interface HistoryRow {
  id: number;
  session_key: string;
  role: SessionRole;
  event: string;
  actor_kind: 'session' | 'user' | 'system';
  actor_session_key: string | null;
  at: string;
}

type HistoryEvent = 'registered' | 'converted' | 'replaced' | 'unregistered' | 'swept' | 'demoted' | 'deduplicated';
type Actor = { kind: 'session'; sessionKey: string } | { kind: 'user' } | { kind: 'system' };

const SYSTEM: Actor = { kind: 'system' };
const USER: Actor = { kind: 'user' };
const bySession = (sessionKey: string): Actor => ({ kind: 'session', sessionKey });
const fail = (code: string, extra: Record<string, unknown> = {}): RoleFailure => ({ ok: false, code, ...extra });
const isRole = (value: unknown): value is SessionRole => typeof value === 'string' && ROLES.includes(value);

/** FR-MEM-008 AC-6, SEC-MEM-003 AC-7: the one answer for every MCP attempt to remove the lead. */
export function leadProtected(): RoleFailure {
  return fail('LEAD_PROTECTED', { message: `This is the lead session; MCP cannot release it or close its tab. ${MENU_ONLY}` });
}

export class RoleRegistry {
  // @req FR-MEM-012 AC-2: sessionKeys missing at the last periodic check.
  private readonly missingOnce = new Set<string>();

  constructor(private readonly ports: RolePorts) {}

  // @req SEC-MEM-003
  leadSessionKey(): string | null {
    return this.leadRow()?.session_key ?? null;
  }

  // @req FR-MCP-031 AC-2
  coordinatorOf(workspaceId: string): string | null {
    return this.coordinatorRowsIn(workspaceId)[0]?.session_key ?? null;
  }

  // @req FR-MEM-024 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
  register(caller: string, input: RegisterInput): RoleAnswer {
    if (typeof input.sessionKey !== 'string' || !input.sessionKey) return fail('VALIDATION_ERROR', { fieldErrors: { sessionKey: 'required' } });
    if (input.role === 'lead' || 'force' in input) {
      return fail('VALIDATION_ERROR', { fieldErrors: { role: 'coordinator only' }, message: `MCP registers coordinators only. ${MENU_ONLY}` });
    }
    if (input.role !== undefined && input.role !== 'coordinator') return fail('VALIDATION_ERROR', { fieldErrors: { role: 'coordinator' } });
    if (input.replace !== undefined && typeof input.replace !== 'boolean') return fail('VALIDATION_ERROR', { fieldErrors: { replace: 'boolean' } });
    if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > ROLE_REASON_MAX)) {
      return fail('VALIDATION_ERROR', { fieldErrors: { reason: `at most ${ROLE_REASON_MAX} characters` } });
    }
    const placed = this.place(input.sessionKey, 'coordinator', bySession(caller), input.replace === true);
    if (!placed.ok) return placed;
    return { ok: true, role: this.publicRole(this.row(input.sessionKey)!), ...(placed.replaced ? { replaced: placed.replaced } : {}) };
  }

  // @req FR-MEM-008 AC-1 AC-2 AC-6
  unregister(caller: string, input: { sessionKey: string; confirm: boolean }): RoleAnswer {
    if (input.confirm !== true) return fail('VALIDATION_ERROR', { fieldErrors: { confirm: 'must be true' } });
    const row = typeof input.sessionKey === 'string' ? this.row(input.sessionKey) : undefined;
    if (!row) return fail('TARGET_NOT_FOUND', { message: 'That session has no role.' });
    if (row.role === 'lead') return leadProtected();
    this.remove(row, 'unregistered', bySession(caller));
    return { ok: true, removed: { sessionKey: row.session_key, role: row.role } };
  }

  // @req FR-MEM-007 AC-2 AC-5 AC-6
  list(): RoleAnswer {
    return { ok: true, ...this.snapshot(), note: ROLE_LIST_NOTE };
  }

  /** FR-MEM-014 AC-3: what a window shows when it opens or reconnects. */
  snapshot(): RoleSnapshot {
    const rows = this.ports.db.prepare('SELECT * FROM role_registry ORDER BY registered_at, session_key').all() as RoleRow[];
    const lead = rows.find((row) => row.role === 'lead');
    return {
      lead: lead ? this.item(lead) : null,
      coordinators: rows.filter((row) => row.role === 'coordinator').map((row) => this.item(row)),
    };
  }

  // @req FR-MEM-032 AC-1
  /** The changes, newest first; null when the cursor is not one this method gave. */
  history(cursor: string | undefined): RoleHistoryPage | null {
    if (cursor !== undefined && !/^\d{1,15}$/.test(cursor)) return null;
    const rows = this.ports.db.prepare(
      'SELECT id, session_key, role, event, actor_kind, actor_session_key, at FROM role_registry_history WHERE id < ? ORDER BY id DESC LIMIT ?',
    ).all(cursor === undefined ? Number.MAX_SAFE_INTEGER : Number(cursor), ROLE_HISTORY_PAGE + 1) as HistoryRow[];
    const shown = rows.slice(0, ROLE_HISTORY_PAGE);
    const aliasOf = (key: string | null) => (key === null ? null : this.ports.tabOf(key)?.alias ?? null);
    return {
      items: shown.map((row) => ({
        id: row.id,
        at: row.at,
        event: row.event,
        role: row.role,
        session: { sessionKey: row.session_key, alias: aliasOf(row.session_key) },
        actor: { kind: row.actor_kind, sessionKey: row.actor_session_key, alias: aliasOf(row.actor_session_key) },
      })),
      nextCursor: rows.length > shown.length ? String(shown[shown.length - 1].id) : null,
    };
  }

  // @req FR-MEM-025 AC-1 AC-4 AC-7 AC-8 AC-13 AC-14
  setByUser(sessionKey: string, role: SessionRole): RoleAnswer {
    if (!isRole(role)) return fail('VALIDATION_ERROR', { fieldErrors: { role: 'lead or coordinator' } });
    const placed = this.place(sessionKey, role, USER, false);
    return placed.ok ? { ok: true, snapshot: this.snapshot() } : placed;
  }

  // @req FR-MEM-025 AC-3 AC-5 AC-13
  clearByUser(sessionKey: string, role: SessionRole): RoleAnswer {
    if (!isRole(role)) return fail('VALIDATION_ERROR', { fieldErrors: { role: 'lead or coordinator' } });
    const row = this.row(sessionKey);
    if (row?.role === role) this.remove(row, 'unregistered', USER);
    return { ok: true, snapshot: this.snapshot() };
  }

  /**
   * FR-MEM-027 AC-1/AC-2/AC-3: a tab moved. A coordinator entering a workspace that has one gives way;
   * the workspace is left with one coordinator, a resident first (DR-MEM-002 AC-9). A role tab's move is
   * always broadcast, since its workspace changed (FR-MEM-014 AC-6).
   */
  tabMoved(sessionKey: string): void {
    const row = this.row(sessionKey);
    if (!row) return;
    const workspaceId = this.ports.tabOf(sessionKey)?.workspaceId;
    const here = row.role === 'coordinator' && workspaceId !== undefined ? this.coordinatorRowsIn(workspaceId) : [];
    if (here.length > 1) {
      const keeper = here.find((other) => other.session_key !== sessionKey)!;
      const at = this.ports.now().toISOString();
      inTransaction(this.ports.db, () => {
        for (const extra of here.filter((other) => other !== keeper)) {
          this.deleteRow(extra, extra.session_key === sessionKey ? 'demoted' : 'deduplicated', SYSTEM, at);
        }
      });
    }
    this.changed();
  }

  /**
   * FR-MEM-027 AC-4/AC-5: at start, once the workspaces are loaded. Each workspace keeps its earliest
   * coordinator (then the first sessionKey); the lead, closed tabs and memories are not touched.
   */
  dedupeCoordinators(): void {
    const kept = new Set<string>();
    const doomed: RoleRow[] = [];
    for (const row of this.coordinatorRows()) {
      const workspaceId = this.ports.tabOf(row.session_key)?.workspaceId;
      if (workspaceId === undefined) continue;
      if (kept.has(workspaceId)) doomed.push(row);
      else kept.add(workspaceId);
    }
    if (doomed.length === 0) return;
    const at = this.ports.now().toISOString();
    inTransaction(this.ports.db, () => {
      for (const row of doomed) this.deleteRow(row, 'deduplicated', SYSTEM, at);
    });
    this.changed();
  }

  /** FR-MEM-012 AC-1/AC-5: tabs removed from their workspace (closed, or their workspace deleted). */
  tabsRemoved(sessionKeys: readonly string[]): void {
    const at = this.ports.now().toISOString();
    let removed = false;
    inTransaction(this.ports.db, () => {
      for (const key of sessionKeys) removed = this.sweepOne(key, at) || removed;
    });
    if (removed) this.changed();
  }

  /**
   * FR-MEM-012 AC-2/AC-3/AC-8: the periodic check. undefined means the workspaces are not loaded yet.
   * An entry goes only when its sessionKey is missing at two checks in a row.
   */
  sweep(openSessionKeys: ReadonlySet<string> | undefined): void {
    if (!openSessionKeys) return;
    const keys = (this.ports.db.prepare('SELECT session_key FROM role_registry').all() as Array<{ session_key: string }>).map((row) => row.session_key);
    const doomed = keys.filter((key) => !openSessionKeys.has(key) && this.missingOnce.has(key));
    const marked = keys.filter((key) => !openSessionKeys.has(key) && !this.missingOnce.has(key));
    this.missingOnce.clear();
    for (const key of marked) this.missingOnce.add(key);
    if (doomed.length > 0) this.tabsRemoved(doomed);
  }

  // ---------------------------------------------------------------------------------------------

  /**
   * DR-MEM-002 AC-2/AC-9: puts target into role. One role per session; one lead; one coordinator per
   * workspace, unless replace takes the seat (FR-MEM-024 AC-6). A coordinator becoming the lead is a
   * conversion (FR-MEM-025 AC-8). Node runs this synchronously, so the check and the write are one step.
   */
  private place(target: string, role: SessionRole, actor: Actor, replace: boolean): { ok: true; replaced?: { sessionKey: string; alias: string } } | RoleFailure {
    const tab = this.ports.tabOf(target);
    if (!tab) return fail('TARGET_NOT_FOUND', { message: `No open tab has sessionKey ${target}.` });
    const existing = this.row(target);
    if (existing && (existing.role === role || existing.role === 'lead')) {
      return fail('ROLE_ALREADY_ASSIGNED', { role: this.publicRole(existing) });
    }
    const lead = this.leadRow();
    const holders = role === 'lead' ? (lead ? [lead] : []) : this.coordinatorRowsIn(tab.workspaceId);
    const holder = holders[0];
    if (holder && !(role === 'coordinator' && replace)) {
      return fail('ROLE_TAKEN', { current: this.holderRef(holder) });
    }
    const at = this.ports.now().toISOString();
    // DR-MEM-002 AC-9: replace clears every coordinator the workspace holds, a racing duplicate too.
    inTransaction(this.ports.db, () => {
      for (const seated of holders) this.deleteRow(seated, 'replaced', actor, at);
      this.write(target, role, actor, existing, at);
    });
    this.changed();
    return holder ? { ok: true, replaced: { sessionKey: holder.session_key, alias: this.holderRef(holder).alias } } : { ok: true };
  }

  /** Runs inside a transaction. */
  private write(sessionKey: string, role: SessionRole, actor: Actor, existing: RoleRow | undefined, at: string): void {
    const alias = this.ports.tabOf(sessionKey)?.alias ?? sessionKey;
    const byKey = actor.kind === 'session' ? actor.sessionKey : null;
    const byAlias = byKey === null ? '' : this.ports.tabOf(byKey)?.alias ?? byKey;
    const byKind = actor.kind === 'session' ? 'session' : 'user';
    if (existing) {
      this.ports.db.prepare(
        'UPDATE role_registry SET role = ?, registered_by_kind = ?, registered_by_session_key = ?, registered_at = ?, alias = ?, registered_by_alias = ? WHERE session_key = ?',
      ).run(role, byKind, byKey, at, alias, byAlias, sessionKey);
      this.record(sessionKey, role, 'converted', actor, at);
      return;
    }
    this.ports.db.prepare(
      'INSERT INTO role_registry (session_key, role, registered_by_kind, registered_by_session_key, registered_at, alias, registered_by_alias) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(sessionKey, role, byKind, byKey, at, alias, byAlias);
    this.record(sessionKey, role, 'registered', actor, at);
  }

  private remove(row: RoleRow, event: HistoryEvent, actor: Actor): void {
    const at = this.ports.now().toISOString();
    inTransaction(this.ports.db, () => this.deleteRow(row, event, actor, at));
    this.changed();
  }

  private deleteRow(row: RoleRow, event: HistoryEvent, actor: Actor, at: string): void {
    this.ports.db.prepare('DELETE FROM role_registry WHERE session_key = ?').run(row.session_key);
    this.record(row.session_key, row.role, event, actor, at);
  }

  private sweepOne(sessionKey: string, at: string): boolean {
    const row = this.row(sessionKey);
    this.missingOnce.delete(sessionKey);
    if (!row) return false;
    this.deleteRow(row, 'swept', SYSTEM, at);
    return true;
  }

  private changed(): void {
    this.ports.publish(this.snapshot());
  }

  // @req DR-MEM-002 AC-8: a session actor names itself; the user and the system do not.
  private record(sessionKey: string, role: SessionRole, event: HistoryEvent, actor: Actor, at: string): void {
    this.ports.db.prepare(
      'INSERT INTO role_registry_history (session_key, role, event, actor_kind, actor_session_key, approval_id, at) VALUES (?, ?, ?, ?, ?, NULL, ?)',
    ).run(sessionKey, role, event, actor.kind, actor.kind === 'session' ? actor.sessionKey : null, at);
  }

  private row(sessionKey: string): RoleRow | undefined {
    return this.ports.db.prepare('SELECT * FROM role_registry WHERE session_key = ?').get(sessionKey) as RoleRow | undefined;
  }

  private leadRow(): RoleRow | undefined {
    return this.ports.db.prepare("SELECT * FROM role_registry WHERE role = 'lead'").get() as RoleRow | undefined;
  }

  private coordinatorRows(): RoleRow[] {
    return this.ports.db.prepare("SELECT * FROM role_registry WHERE role = 'coordinator' ORDER BY registered_at, session_key").all() as RoleRow[];
  }

  // @req DR-MEM-002 AC-9: the workspace belongs to the tab (WorkspaceService), so it is looked up, not stored.
  private coordinatorRowsIn(workspaceId: string): RoleRow[] {
    return this.coordinatorRows().filter((row) => this.ports.tabOf(row.session_key)?.workspaceId === workspaceId);
  }

  /** FR-MEM-024 AC-5, FR-MEM-025 AC-13: who holds the seat. */
  private holderRef(row: RoleRow): { sessionKey: string; alias: string; workspaceId: string | null; workspaceName: string | null } {
    const tab = this.ports.tabOf(row.session_key);
    return { sessionKey: row.session_key, alias: tab?.alias ?? (row.alias || row.session_key), workspaceId: tab?.workspaceId ?? null, workspaceName: tab?.workspaceName ?? null };
  }

  private registrant(row: RoleRow): RoleRegistrant {
    if (row.registered_by_kind === 'user' || row.registered_by_session_key === null) return { kind: 'user', sessionKey: null, alias: null };
    const key = row.registered_by_session_key;
    return { kind: 'session', sessionKey: key, alias: this.ports.tabOf(key)?.alias ?? (row.registered_by_alias || key) };
  }

  private item(row: RoleRow): RoleItem {
    const tab = this.ports.tabOf(row.session_key);
    return {
      sessionKey: row.session_key,
      role: row.role,
      alias: tab?.alias ?? (row.alias || row.session_key),
      currentSessionId: tab?.currentSessionId ?? null,
      workspaceId: tab?.workspaceId ?? null,
      workspaceName: tab?.workspaceName ?? null,
      tabOpen: tab !== undefined,
      registeredBy: this.registrant(row),
      registeredAt: row.registered_at,
    };
  }

  private publicRole(row: RoleRow): Record<string, unknown> {
    const item = this.item(row);
    return { sessionKey: item.sessionKey, role: item.role, workspaceId: item.workspaceId, registeredBy: item.registeredBy, registeredAt: item.registeredAt };
  }
}
