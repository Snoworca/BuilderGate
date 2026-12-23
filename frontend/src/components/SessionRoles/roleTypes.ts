// The role registry as the server sends it (GET /api/roles, POST and DELETE /api/roles and the
// roles:changed broadcast, server/src/services/roles/RoleRegistry.ts). Mirrored here so the screen
// does not import the server's module.
// @req FR-MEM-007 AC-5
// @req FR-MEM-013 FR-MEM-014

export const ROLES_CHANGED_EVENT = 'roles:changed';

export type SessionRole = 'lead' | 'coordinator';

export interface RoleItem {
  sessionKey: string;
  role: SessionRole;
  alias: string;
  currentSessionId: string | null;
  workspaceId: string | null;
  workspaceName: string | null;
  tabOpen: boolean;
  /** `user`: chosen from the browser menu, with no session to name. */
  registeredBy: { kind: 'session' | 'user'; sessionKey: string | null; alias: string | null };
  registeredAt: string;
}

export interface RoleSnapshot {
  lead: RoleItem | null;
  /** In the order they registered; a workspace may have several. */
  coordinators: RoleItem[];
  serverTime: string;
}
