// FR-MCP-031 (#304): who buildergate.message.send means by to: "lead" or to: "coordinator". Read only
// from this server's role registry (SEC-MEM-002 AC-8).
import type { RoleRegistry, RoleTab, SessionRole } from './RoleRegistry.js';

export interface RoleRecipientRequest {
  to: SessionRole;
  /** A workspace id or exact name; to "coordinator" only. */
  workspace?: string;
  /** The session the message names as its sender (FR-MCP-011). */
  senderSessionKey: string;
}

export type RoleRecipientAnswer =
  | { ok: true; sessionKey: string }
  | { ok: false; code: string } & Record<string, unknown>;

export type FindRoleRecipient = (request: RoleRecipientRequest) => RoleRecipientAnswer;

interface WorkspaceRef {
  id: string;
  name: string;
}

export interface RoleRecipientPorts {
  roles: Pick<RoleRegistry, 'leadSessionKey' | 'coordinatorOf'>;
  tabOf: (sessionKey: string) => RoleTab | undefined;
  workspaces: () => ReadonlyArray<WorkspaceRef>;
}

// @req FR-MCP-031 AC-1 AC-2 AC-3 AC-4 AC-5
export function createRoleRecipientFinder(ports: RoleRecipientPorts): FindRoleRecipient {
  const notAssigned = (role: SessionRole, workspace?: WorkspaceRef): RoleRecipientAnswer => ({
    ok: false,
    code: 'ROLE_NOT_ASSIGNED',
    role,
    ...(workspace ? { workspace } : {}),
    message: role === 'lead' ? 'There is no lead session now.' : `Workspace ${workspace?.name ?? ''} has no coordinator now.`,
  });

  const workspaceOf = (request: RoleRecipientRequest): { ok: true; workspace: WorkspaceRef } | { ok: false; code: string } & Record<string, unknown> => {
    const all = ports.workspaces();
    if (request.workspace !== undefined) {
      const byId = all.find((workspace) => workspace.id === request.workspace);
      if (byId) return { ok: true, workspace: { id: byId.id, name: byId.name } };
      const byName = all.filter((workspace) => workspace.name === request.workspace).map(({ id, name }) => ({ id, name }));
      if (byName.length === 1) return { ok: true, workspace: byName[0] };
      return byName.length > 1
        ? { ok: false, code: 'AMBIGUOUS_TARGET', candidates: byName }
        : { ok: false, code: 'TARGET_NOT_FOUND', fieldErrors: { workspace: 'no workspace has this id or name' } };
    }
    const tab = ports.tabOf(request.senderSessionKey);
    if (!tab) return { ok: false, code: 'TARGET_NOT_FOUND', fieldErrors: { workspace: 'your session is in no workspace; name one' } };
    return { ok: true, workspace: { id: tab.workspaceId, name: tab.workspaceName } };
  };

  return (request) => {
    if (request.to === 'lead') {
      const lead = ports.roles.leadSessionKey();
      return lead ? { ok: true, sessionKey: lead } : notAssigned('lead');
    }
    const found = workspaceOf(request);
    if (!found.ok) return found;
    const coordinator = ports.roles.coordinatorOf(found.workspace.id);
    return coordinator ? { ok: true, sessionKey: coordinator } : notAssigned('coordinator', found.workspace);
  };
}
