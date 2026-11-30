// #287: the lead (one for the whole server) and the coordinators, keyed by the tab's sessionKey.
// Replacing the lead is only a request until a signed-in browser user approves it (FR-MEM-009).
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';

export type SessionRole = 'lead' | 'coordinator';
export type ReplacedLeadHandling = 'regular' | 'coordinator';
export type ApprovalState = 'pending' | 'approved' | 'rejected' | 'expired' | 'stale';
export type StaleReason = 'candidate-closed' | 'lead-changed';

/** The tab that holds a sessionKey now (stopped tabs too). */
export interface RoleTab {
  alias: string;
  workspaceId: string;
  workspaceName: string;
  currentSessionId: string | null;
}

export interface LeadReplacementSettings {
  approvalTimeoutSeconds: number;
  replacedLead: ReplacedLeadHandling;
}

export type RoleEvent =
  | { type: 'roles:changed'; data: RoleSnapshot }
  | { type: 'roles:approval-closed'; data: { approvalId: string; state: Exclude<ApprovalState, 'pending'>; staleReason?: StaleReason; decidedAt: string } };

export interface RolePorts {
  db: SqliteDatabase;
  now: () => Date;
  tabOf: (sessionKey: string) => RoleTab | undefined;
  /** FR-MEM-011: read when a request is made and fixed into it. */
  settings: () => LeadReplacementSettings;
  /** Runs fn after ms; returns a cancel function. */
  setTimer: (fn: () => void, ms: number) => () => void;
  newApprovalId: () => string;
  /** FR-MEM-014, FR-MEM-010: told after every change, for the browsers. */
  publish: (event: RoleEvent) => void;
}

export interface SessionRef {
  sessionKey: string;
  alias: string;
  workspaceId: string | null;
  workspaceName: string | null;
  tabOpen: boolean;
}

export interface RoleItem {
  sessionKey: string;
  role: SessionRole;
  alias: string;
  currentSessionId: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  tabOpen: boolean;
  registeredBy: { sessionKey: string; alias: string };
  registeredAt: string;
}

export interface PendingApproval {
  approvalId: string;
  requestedBy: SessionRef;
  candidate: SessionRef;
  currentLead: SessionRef;
  reason: string | null;
  replacedLead: ReplacedLeadHandling;
  createdAt: string;
  expiresAt: string;
}

export interface RoleSnapshot {
  lead: RoleItem | null;
  coordinators: RoleItem[];
  pendingApprovals: PendingApproval[];
}

/**
 * FR-MEM-010 AC-4: what a browser receives — the snapshot with each request's time left by the server
 * clock (so a window with a skewed clock still counts down correctly) and the server time.
 */
export function presentRoleSnapshot(snapshot: RoleSnapshot, now: Date): Record<string, unknown> {
  return {
    ...snapshot,
    pendingApprovals: snapshot.pendingApprovals.map((approval) => ({
      ...approval,
      remainingMs: Math.max(0, Date.parse(approval.expiresAt) - now.getTime()),
    })),
    serverTime: now.toISOString(),
  };
}

export type RoleAnswer = { ok: true } & Record<string, unknown> | { ok: false; code: string } & Record<string, unknown>;

export interface RegisterInput {
  sessionKey: string;
  role: SessionRole;
  force?: boolean;
  reason?: string;
}

// @req FR-MEM-009 AC-10
export const APPROVAL_COOLDOWN_SECONDS = 60;
// @req FR-MEM-006 AC-1
export const ROLE_REASON_MAX = 500;
const ROLES: readonly string[] = ['lead', 'coordinator'];
// @req FR-MEM-007 AC-2
export const ROLE_LIST_NOTE = 'currentSessionId is for reference only and changes when a tab restarts; use sessionKey to name a session.';
/**
 * FR-MEM-008 AC-4, SEC-MEM-003 AC-1: the one answer for every attempt to remove the lead other than the
 * lead stepping down or an approved replacement.
 */
export function leadProtected(): RoleAnswer {
  return {
    ok: false,
    code: 'LEAD_PROTECTED',
    message: 'This is the lead session. Only the lead itself can step down (buildergate.roles.unregister), and its tab '
      + 'cannot be closed over MCP. To change the lead, call buildergate.roles.register with role "lead" and force: true; '
      + 'the user approves the replacement in the browser.',
  };
}

interface RoleRow {
  session_key: string;
  role: SessionRole;
  registered_by_session_key: string;
  registered_at: string;
  alias: string;
  registered_by_alias: string;
}

interface Approval {
  approvalId: string;
  seq: number;
  requestedBy: string;
  candidate: string;
  currentLead: string;
  reason: string | null;
  replacedLead: ReplacedLeadHandling;
  createdAt: Date;
  expiresAt: Date;
  cancelTimer: () => void;
}

type HistoryEvent = 'registered' | 'converted' | 'replaced' | 'unregistered' | 'swept'
  | 'replace-requested' | 'replace-approved' | 'replace-rejected' | 'replace-expired' | 'replace-stale';
type Actor = { kind: 'session'; sessionKey: string } | { kind: 'user' } | { kind: 'system' };

const SYSTEM: Actor = { kind: 'system' };
const USER: Actor = { kind: 'user' };
const bySession = (sessionKey: string): Actor => ({ kind: 'session', sessionKey });
const fail = (code: string, extra: Record<string, unknown> = {}): RoleAnswer => ({ ok: false, code, ...extra });
const CLOSING_EVENT: Record<Exclude<ApprovalState, 'pending'>, HistoryEvent> = {
  approved: 'replace-approved',
  rejected: 'replace-rejected',
  expired: 'replace-expired',
  stale: 'replace-stale',
};
const STATE_OF_EVENT = new Map(Object.entries(CLOSING_EVENT).map(([state, event]) => [event, state as ApprovalState]));

export class RoleRegistry {
  // FR-MEM-009 AC-9: requests live only in memory; a restart drops them.
  private readonly pending = new Map<string, Approval>();
  // @req FR-MEM-009 AC-10: requester sessionKey → when it may ask again (ms).
  private readonly cooldownUntil = new Map<string, number>();
  // @req FR-MEM-012 AC-2: sessionKeys missing at the last periodic check.
  private readonly missingOnce = new Set<string>();
  private seq = 0;

  constructor(private readonly ports: RolePorts) {
    // @req FR-MEM-009 AC-9: a request left open by the previous run is recorded as expired.
    const at = this.ports.now().toISOString();
    const dangling = this.ports.db.prepare(
      `SELECT session_key, approval_id FROM role_registry_history h WHERE event = 'replace-requested' AND NOT EXISTS (
         SELECT 1 FROM role_registry_history c WHERE c.approval_id = h.approval_id AND c.event <> 'replace-requested')`,
    ).all() as Array<{ session_key: string; approval_id: string }>;
    for (const row of dangling) this.record(row.session_key, 'lead', 'replace-expired', SYSTEM, row.approval_id, at);
  }

  close(): void {
    for (const approval of this.pending.values()) approval.cancelTimer();
    this.pending.clear();
  }

  // @req SEC-MEM-003
  leadSessionKey(): string | null {
    return this.leadRow()?.session_key ?? null;
  }

  // @req FR-MEM-006 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8
  register(caller: string, input: RegisterInput): RoleAnswer {
    if (typeof input.sessionKey !== 'string' || !input.sessionKey) return fail('VALIDATION_ERROR', { fieldErrors: { sessionKey: 'required' } });
    if (typeof input.role !== 'string' || !ROLES.includes(input.role)) return fail('VALIDATION_ERROR', { fieldErrors: { role: 'lead or coordinator' } });
    if (input.force !== undefined && typeof input.force !== 'boolean') return fail('VALIDATION_ERROR', { fieldErrors: { force: 'boolean' } });
    if (input.reason !== undefined && (typeof input.reason !== 'string' || input.reason.length > ROLE_REASON_MAX)) {
      return fail('VALIDATION_ERROR', { fieldErrors: { reason: `at most ${ROLE_REASON_MAX} characters` } });
    }
    const target = input.sessionKey;
    if (!this.ports.tabOf(target)) return fail('TARGET_NOT_FOUND', { message: `No open tab has sessionKey ${target}.` });
    const existing = this.row(target);
    if (existing && (existing.role === input.role || existing.role === 'lead')) {
      return fail('ROLE_ALREADY_ASSIGNED', { role: this.item(existing) });
    }
    const lead = this.leadRow();
    if (input.role === 'lead' && lead) {
      if (input.force !== true) return fail('ROLE_TAKEN', { currentLead: { sessionKey: lead.session_key, alias: this.ref(lead.session_key, lead.alias).alias } });
      return this.requestReplacement(caller, target, lead.session_key, input.reason ?? null);
    }
    const at = this.ports.now().toISOString();
    inTransaction(this.ports.db, () => this.assign(target, input.role, caller, existing, at));
    this.changed();
    return { ok: true, role: this.publicRole(this.row(target)!) };
  }

  // @req FR-MEM-008 AC-1 AC-2 AC-3 AC-4
  unregister(caller: string, input: { sessionKey: string; confirm: boolean }): RoleAnswer {
    if (input.confirm !== true) return fail('VALIDATION_ERROR', { fieldErrors: { confirm: 'must be true' } });
    const row = typeof input.sessionKey === 'string' ? this.row(input.sessionKey) : undefined;
    if (!row) return fail('TARGET_NOT_FOUND', { message: 'That session has no role.' });
    if (row.role === 'lead' && caller !== row.session_key) return leadProtected();
    const at = this.ports.now().toISOString();
    inTransaction(this.ports.db, () => {
      this.ports.db.prepare('DELETE FROM role_registry WHERE session_key = ?').run(row.session_key);
      this.record(row.session_key, row.role, 'unregistered', bySession(caller), null, at);
    });
    this.afterRolesChanged();
    return { ok: true, removed: { sessionKey: row.session_key, role: row.role } };
  }

  // @req FR-MEM-007 AC-1 AC-2 AC-3 AC-4
  list(input: { approvalId?: string }): RoleAnswer {
    const answer: Record<string, unknown> = { ok: true, ...this.snapshot(), note: ROLE_LIST_NOTE };
    if (input.approvalId === undefined) return answer as RoleAnswer;
    const approval = this.approvalState(String(input.approvalId));
    return approval ? { ...answer, ok: true, approval } : fail('TARGET_NOT_FOUND', { message: `No replacement request ${input.approvalId}.` });
  }

  /** FR-MEM-014 AC-3, FR-MEM-010 AC-4: what a window shows when it opens or reconnects. */
  snapshot(): RoleSnapshot {
    const rows = this.ports.db.prepare('SELECT * FROM role_registry ORDER BY registered_at, session_key').all() as RoleRow[];
    const lead = rows.find((row) => row.role === 'lead');
    return {
      lead: lead ? this.item(lead) : null,
      coordinators: rows.filter((row) => row.role === 'coordinator').map((row) => this.item(row)),
      pendingApprovals: [...this.pending.values()].sort((a, b) => a.seq - b.seq).map((approval) => this.publicApproval(approval)),
    };
  }

  /**
   * FR-MEM-009 AC-2/AC-3/AC-5, FR-MEM-010 AC-2: the browser user's decision. Only the first one counts;
   * later ones answer APPROVAL_CLOSED with the final state (the route turns that into HTTP 409).
   */
  decide(approvalId: string, decision: 'approve' | 'reject'): RoleAnswer {
    const approval = this.pending.get(approvalId);
    if (!approval) {
      const known = this.approvalState(approvalId);
      return known ? fail('APPROVAL_CLOSED', { state: known.state }) : fail('TARGET_NOT_FOUND');
    }
    // @req FR-MEM-009 AC-4: past expiresAt the request is over, even if its timer has not run yet.
    if (this.ports.now().getTime() >= approval.expiresAt.getTime()) {
      this.finish(approval, 'expired', SYSTEM);
      return fail('APPROVAL_CLOSED', { state: 'expired' });
    }
    if (decision === 'reject') {
      this.finish(approval, 'rejected', USER);
      return { ok: true, state: 'rejected' };
    }
    const staleReason = this.staleReasonOf(approval);
    if (staleReason) {
      this.finish(approval, 'stale', SYSTEM, staleReason);
      return fail('APPROVAL_CLOSED', { state: 'stale', staleReason });
    }
    const decidedAt = this.ports.now();
    const at = decidedAt.toISOString();
    // @req FR-MEM-009 AC-2: the replacement and its approval record commit together or not at all.
    inTransaction(this.ports.db, () => {
      const lead = this.row(approval.currentLead)!;
      this.record(lead.session_key, 'lead', 'replaced', USER, approval.approvalId, at);
      if (approval.replacedLead === 'coordinator') {
        this.ports.db.prepare("UPDATE role_registry SET role = 'coordinator' WHERE session_key = ?").run(lead.session_key);
        this.record(lead.session_key, 'coordinator', 'converted', USER, approval.approvalId, at);
      } else {
        this.ports.db.prepare('DELETE FROM role_registry WHERE session_key = ?').run(lead.session_key);
      }
      this.assign(approval.candidate, 'lead', approval.requestedBy, this.row(approval.candidate), at, approval.approvalId);
      this.record(approval.candidate, 'lead', CLOSING_EVENT.approved, USER, approval.approvalId, at);
    });
    this.settle(approval, 'approved', decidedAt);
    return { ok: true, state: 'approved' };
  }

  /** FR-MEM-012 AC-1/AC-5/AC-7: tabs removed from their workspace (closed, or their workspace deleted). */
  tabsRemoved(sessionKeys: readonly string[]): void {
    const at = this.ports.now().toISOString();
    let removed = false;
    inTransaction(this.ports.db, () => {
      for (const key of sessionKeys) removed = this.sweepOne(key, at) || removed;
    });
    if (removed) this.afterRolesChanged();
    else this.refreshPending();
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

  // @req FR-MEM-009 AC-1 AC-6 AC-7 AC-10
  private requestReplacement(requester: string, candidate: string, currentLead: string, reason: string | null): RoleAnswer {
    const open = [...this.pending.values()].find((approval) => approval.requestedBy === requester);
    if (open) return fail('APPROVAL_PENDING', { approvalId: open.approvalId, expiresAt: open.expiresAt.toISOString() });
    const now = this.ports.now();
    const until = this.cooldownUntil.get(requester) ?? 0;
    if (until > now.getTime()) {
      return fail('APPROVAL_COOLDOWN', {
        retryAfterSeconds: Math.ceil((until - now.getTime()) / 1000),
        message: 'Your last replacement request was not approved. Wait before asking again.',
      });
    }
    const settings = this.ports.settings();
    const approvalId = this.ports.newApprovalId();
    const expiresAt = new Date(now.getTime() + settings.approvalTimeoutSeconds * 1000);
    const approval: Approval = {
      approvalId,
      seq: ++this.seq,
      requestedBy: requester,
      candidate,
      currentLead,
      reason,
      replacedLead: settings.replacedLead,
      createdAt: now,
      expiresAt,
      cancelTimer: () => undefined,
    };
    // @req FR-MEM-009 AC-4: the timeout is always a refusal.
    approval.cancelTimer = this.ports.setTimer(() => {
      if (this.pending.get(approvalId) === approval) this.finish(approval, 'expired', SYSTEM);
    }, expiresAt.getTime() - now.getTime());
    this.pending.set(approvalId, approval);
    this.record(candidate, 'lead', 'replace-requested', bySession(requester), approvalId, now.toISOString());
    this.changed();
    return fail('USER_APPROVAL_REQUIRED', {
      approvalId,
      expiresAt: expiresAt.toISOString(),
      message: 'The lead was not changed. The user decides in the browser; check the result with buildergate.roles.list and this approvalId.',
    });
  }

  /** Puts sessionKey into role; a coordinator becoming the lead is a conversion. Runs inside a transaction. */
  private assign(sessionKey: string, role: SessionRole, registeredBy: string, existing: RoleRow | undefined, at: string, approvalId: string | null = null): void {
    const alias = this.ports.tabOf(sessionKey)?.alias ?? sessionKey;
    const byAlias = this.ports.tabOf(registeredBy)?.alias ?? registeredBy;
    if (existing) {
      this.ports.db.prepare(
        'UPDATE role_registry SET role = ?, registered_by_session_key = ?, registered_at = ?, alias = ?, registered_by_alias = ? WHERE session_key = ?',
      ).run(role, registeredBy, at, alias, byAlias, sessionKey);
      this.record(sessionKey, role, 'converted', bySession(registeredBy), approvalId, at);
      return;
    }
    this.ports.db.prepare(
      'INSERT INTO role_registry (session_key, role, registered_by_session_key, registered_at, alias, registered_by_alias) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(sessionKey, role, registeredBy, at, alias, byAlias);
    this.record(sessionKey, role, 'registered', bySession(registeredBy), approvalId, at);
  }

  private sweepOne(sessionKey: string, at: string): boolean {
    const row = this.row(sessionKey);
    this.missingOnce.delete(sessionKey);
    if (!row) return false;
    this.ports.db.prepare('DELETE FROM role_registry WHERE session_key = ?').run(sessionKey);
    this.record(sessionKey, row.role, 'swept', SYSTEM, null, at);
    return true;
  }

  /** Ends a request that changes no role: one history row, then settle. */
  private finish(approval: Approval, state: Exclude<ApprovalState, 'pending' | 'approved'>, actor: Actor, staleReason?: StaleReason): void {
    const decidedAt = this.ports.now();
    this.record(approval.candidate, 'lead', CLOSING_EVENT[state], actor, approval.approvalId, decidedAt.toISOString());
    this.settle(approval, state, decidedAt, staleReason);
  }

  /** After the history is written: forget the request, start the cooldown, tell the browsers. */
  private settle(approval: Approval, state: Exclude<ApprovalState, 'pending'>, decidedAt: Date, staleReason?: StaleReason): void {
    approval.cancelTimer();
    this.pending.delete(approval.approvalId);
    if (state !== 'approved') this.cooldownUntil.set(approval.requestedBy, decidedAt.getTime() + APPROVAL_COOLDOWN_SECONDS * 1000);
    this.ports.publish({
      type: 'roles:approval-closed',
      data: { approvalId: approval.approvalId, state, ...(staleReason ? { staleReason } : {}), decidedAt: decidedAt.toISOString() },
    });
    if (state === 'approved') this.afterRolesChanged();
    else this.changed();
  }

  /** FR-MEM-009 AC-5: a request is stale once its candidate tab is gone or the lead it named is not the lead. */
  private staleReasonOf(approval: Approval): StaleReason | undefined {
    if (!this.ports.tabOf(approval.candidate)) return 'candidate-closed';
    if (this.leadRow()?.session_key !== approval.currentLead) return 'lead-changed';
    return undefined;
  }

  private refreshPending(): void {
    for (const approval of [...this.pending.values()]) {
      const reason = this.staleReasonOf(approval);
      if (reason) this.finish(approval, 'stale', SYSTEM, reason);
    }
  }

  private afterRolesChanged(): void {
    this.refreshPending();
    this.changed();
  }

  private changed(): void {
    this.ports.publish({ type: 'roles:changed', data: this.snapshot() });
  }

  private approvalState(approvalId: string): { approvalId: string; state: ApprovalState; decidedAt: string | null } | undefined {
    if (this.pending.has(approvalId)) return { approvalId, state: 'pending', decidedAt: null };
    const rows = this.ports.db.prepare('SELECT event, at FROM role_registry_history WHERE approval_id = ? ORDER BY id DESC').all(approvalId) as Array<{ event: HistoryEvent; at: string }>;
    if (rows.length === 0) return undefined;
    const closing = rows.find((row) => STATE_OF_EVENT.has(row.event));
    return closing
      ? { approvalId, state: STATE_OF_EVENT.get(closing.event)!, decidedAt: closing.at }
      : { approvalId, state: 'expired', decidedAt: null };
  }

  // @req DR-MEM-002 AC-5: a session actor names itself; the user and the system do not.
  private record(sessionKey: string, role: SessionRole, event: HistoryEvent, actor: Actor, approvalId: string | null, at: string): void {
    this.ports.db.prepare(
      'INSERT INTO role_registry_history (session_key, role, event, actor_kind, actor_session_key, approval_id, at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(sessionKey, role, event, actor.kind, actor.kind === 'session' ? actor.sessionKey : null, approvalId, at);
  }

  private row(sessionKey: string): RoleRow | undefined {
    return this.ports.db.prepare('SELECT * FROM role_registry WHERE session_key = ?').get(sessionKey) as RoleRow | undefined;
  }

  private leadRow(): RoleRow | undefined {
    return this.ports.db.prepare("SELECT * FROM role_registry WHERE role = 'lead'").get() as RoleRow | undefined;
  }

  private ref(sessionKey: string, fallbackAlias = sessionKey): SessionRef {
    const tab = this.ports.tabOf(sessionKey);
    return tab
      ? { sessionKey, alias: tab.alias, workspaceId: tab.workspaceId, workspaceName: tab.workspaceName, tabOpen: true }
      : { sessionKey, alias: fallbackAlias || sessionKey, workspaceId: null, workspaceName: null, tabOpen: false };
  }

  private item(row: RoleRow): RoleItem {
    const self = this.ref(row.session_key, row.alias);
    return {
      sessionKey: row.session_key,
      role: row.role,
      alias: self.alias,
      currentSessionId: this.ports.tabOf(row.session_key)?.currentSessionId ?? null,
      workspaceId: self.workspaceId,
      workspaceName: self.workspaceName,
      tabOpen: self.tabOpen,
      registeredBy: { sessionKey: row.registered_by_session_key, alias: this.ref(row.registered_by_session_key, row.registered_by_alias).alias },
      registeredAt: row.registered_at,
    };
  }

  private publicRole(row: RoleRow): Record<string, unknown> {
    const item = this.item(row);
    return { sessionKey: item.sessionKey, role: item.role, registeredBy: item.registeredBy, registeredAt: item.registeredAt };
  }

  private publicApproval(approval: Approval): PendingApproval {
    return {
      approvalId: approval.approvalId,
      requestedBy: this.ref(approval.requestedBy),
      candidate: this.ref(approval.candidate),
      currentLead: this.ref(approval.currentLead),
      reason: approval.reason,
      replacedLead: approval.replacedLead,
      createdAt: approval.createdAt.toISOString(),
      expiresAt: approval.expiresAt.toISOString(),
    };
  }
}
