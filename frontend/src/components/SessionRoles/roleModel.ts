// What the screen makes of the role registry: the icon each session wears, the role items a session's
// menu offers, and what the server's answer to a menu choice means. Plain values, so the rules can be
// read and tested without a DOM. docs/design/session-roles-menu.html ①, ②
import type { MessageKey } from '../../i18n/i18n.ts';
import type { RoleSnapshot, SessionRole } from './roleTypes.ts';

/** The role icon (14px) and the gap before the name (6px). @req FR-MEM-013 AC-7 */
export const ROLE_LEADING_WIDTH = 20;

/** The lead wins when a key is listed twice; a session wears one icon. @req FR-MEM-013 AC-4 */
export function roleOfSession(snapshot: RoleSnapshot | null, sessionKey: string | undefined): SessionRole | null {
  if (!snapshot || !sessionKey) return null;
  if (snapshot.lead?.sessionKey === sessionKey) return 'lead';
  return snapshot.coordinators.some((item) => item.sessionKey === sessionKey) ? 'coordinator' : null;
}

/** @req FR-MEM-013 AC-7 */
export function roleLeadingWidth(role: SessionRole | null): number {
  return role === null ? 0 : ROLE_LEADING_WIDTH;
}

export type RoleMenuAction = 'set-lead' | 'clear-lead' | 'set-coordinator' | 'clear-coordinator';

export interface RoleMenuEntry {
  action: RoleMenuAction;
  /** Set as lead from a coordinator session: its coordinator role ends (D′). */
  endsCoordinator: boolean;
}

/**
 * The role items at the top of a session's menu, lead first. One lead for the server, one
 * coordinator per workspace, one role per session; an item that cannot apply is left out.
 * @req FR-MEM-025 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8 AC-9
 */
export function roleMenuActions(snapshot: RoleSnapshot | null, sessionKey: string | undefined, workspaceId: string): RoleMenuEntry[] {
  if (!snapshot || !sessionKey) return [];
  const own = roleOfSession(snapshot, sessionKey);
  if (own === 'lead') return [{ action: 'clear-lead', endsCoordinator: false }];
  const entries: RoleMenuEntry[] = [];
  if (snapshot.lead === null) entries.push({ action: 'set-lead', endsCoordinator: own === 'coordinator' });
  if (own === 'coordinator') {
    entries.push({ action: 'clear-coordinator', endsCoordinator: false });
  } else if (!snapshot.coordinators.some((item) => item.workspaceId === workspaceId)) {
    entries.push({ action: 'set-coordinator', endsCoordinator: false });
  }
  return entries;
}

export interface RoleChangeRequest {
  method: 'POST' | 'DELETE';
  role: SessionRole;
}

const ROLE_CHANGE_REQUESTS = {
  'set-lead': { method: 'POST', role: 'lead' },
  'clear-lead': { method: 'DELETE', role: 'lead' },
  'set-coordinator': { method: 'POST', role: 'coordinator' },
  'clear-coordinator': { method: 'DELETE', role: 'coordinator' },
} as const satisfies Record<RoleMenuAction, RoleChangeRequest>;

/** POST /api/roles registers, DELETE /api/roles/:sessionKey?role= releases. @req FR-MEM-025 AC-14 */
export function roleChangeRequest(action: RoleMenuAction): RoleChangeRequest {
  return ROLE_CHANGE_REQUESTS[action];
}

export interface RoleHolder {
  sessionKey: string;
  alias: string;
  workspaceName: string | null;
}

export type RoleChangeAnswer =
  /** `snapshot` null: the registry is to be read again. */
  | { kind: 'changed'; snapshot: RoleSnapshot | null }
  | { kind: 'taken'; role: SessionRole; holder: RoleHolder }
  | { kind: 'failed' };

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/**
 * Whether the registry now says what the choice asked for. A stale menu can be answered "already
 * assigned" for a session that holds the other role; that is not the change the user asked for.
 * @req FR-MEM-025 AC-13 AC-14
 */
export function roleActionHolds(action: RoleMenuAction, snapshot: RoleSnapshot | null, sessionKey: string): boolean {
  if (snapshot === null) return false;
  const now = roleOfSession(snapshot, sessionKey);
  const { method, role } = roleChangeRequest(action);
  return method === 'POST' ? now === role : now !== role;
}

/** The newer of two registries by the server's own time; the later arrival on a tie. @req FR-MEM-014 AC-5 */
export function newerSnapshot(current: RoleSnapshot | null, next: RoleSnapshot): RoleSnapshot {
  if (current === null) return next;
  return Date.parse(next.serverTime) < Date.parse(current.serverTime) ? current : next;
}

/** A roles:changed payload or a route's answer, or null when it is not one. @req FR-MEM-014 AC-3 AC-5 */
export function readRoleSnapshot(data: unknown): RoleSnapshot | null {
  const body = recordOf(data);
  if (!body || !Array.isArray(body.coordinators)) return null;
  if (body.lead !== null && recordOf(body.lead) === null) return null;
  return body as unknown as RoleSnapshot;
}

/**
 * The answer to a menu choice. A 200 carries the registry (a release already done answers 200
 * too); ROLE_ALREADY_ASSIGNED on a register is settled against the registry read again; ROLE_TAKEN
 * names who holds the role. Everything else changes nothing.
 * @req FR-MEM-025 AC-13 AC-14
 */
export function readRoleChangeAnswer(action: RoleMenuAction, status: number, data: unknown): RoleChangeAnswer {
  if (status === 200) return { kind: 'changed', snapshot: readRoleSnapshot(data) };
  const error = recordOf(recordOf(data)?.error);
  const code = error?.code;
  const { method, role } = roleChangeRequest(action);
  if (method === 'POST' && status === 409 && code === 'ROLE_ALREADY_ASSIGNED') return { kind: 'changed', snapshot: null };
  const current = recordOf(error?.current);
  if (status === 409 && code === 'ROLE_TAKEN' && typeof current?.sessionKey === 'string' && typeof current.alias === 'string') {
    const workspaceName = typeof current.workspaceName === 'string' ? current.workspaceName : null;
    return { kind: 'taken', role, holder: { sessionKey: current.sessionKey, alias: current.alias, workspaceName } };
  }
  return { kind: 'failed' };
}

export type RoleNotice =
  | { kind: 'taken'; role: SessionRole; name: string; workspace: string | null }
  | { kind: 'failed' };

export interface RoleNoticeLines {
  title: MessageKey;
  detail: { key: MessageKey; params: Record<string, string> } | null;
}

/** The two lines of the notice over the bottom bar. @req FR-MEM-025 AC-18 */
export function roleNoticeLines(notice: RoleNotice): RoleNoticeLines {
  if (notice.kind === 'failed') return { title: 'sessionRole.change.failed', detail: { key: 'sessionRole.change.retry', params: {} } };
  if (notice.role === 'coordinator') {
    return { title: 'sessionRole.taken.coordinator', detail: { key: 'sessionRole.taken.currentCoordinator', params: { name: notice.name } } };
  }
  return {
    title: 'sessionRole.taken.lead',
    detail: notice.workspace === null
      ? { key: 'sessionRole.taken.currentLeadName', params: { name: notice.name } }
      : { key: 'sessionRole.taken.currentLead', params: { name: notice.name, workspace: notice.workspace } },
  };
}

const ANNOUNCEMENT_KEYS = {
  'set-lead': 'sessionRole.announce.leadSet',
  'clear-lead': 'sessionRole.announce.leadCleared',
  'set-coordinator': 'sessionRole.announce.coordinatorSet',
  'clear-coordinator': 'sessionRole.announce.coordinatorCleared',
} as const satisfies Record<RoleMenuAction, MessageKey>;

/** What a screen reader hears after a change that worked. @req FR-MEM-025 AC-18 */
export function roleAnnouncementKey(action: RoleMenuAction): MessageKey {
  return ANNOUNCEMENT_KEYS[action];
}
