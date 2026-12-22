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
  roles: Pick<RoleRegistry, 'leadSessionKey' | 'coordinatorsOf'>;
  tabOf: (sessionKey: string) => RoleTab | undefined;
  workspaces: () => ReadonlyArray<WorkspaceRef>;
  /** Who assigned the session its work, else the leader that opened it. */
  supervisorOf: (sessionKey: string) => string | null;
}

const SEVERAL_COORDINATORS = 'Several coordinators share this workspace and none of them supervises you, so nothing was sent. '
  + 'Send again to one of candidates by its alias or sessionKey.';

// @req FR-MCP-031 AC-1 AC-2 AC-3 AC-4 AC-5 AC-10 AC-11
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

  const severalCoordinators = (workspace: WorkspaceRef, keys: readonly string[]): RoleRecipientAnswer => ({
    ok: false,
    code: 'AMBIGUOUS_TARGET',
    role: 'coordinator',
    workspace,
    candidates: keys.map((sessionKey) => ({ sessionKey, alias: ports.tabOf(sessionKey)?.alias ?? sessionKey })),
    next: SEVERAL_COORDINATORS,
  });

  return (request) => {
    if (request.to === 'lead') {
      const lead = ports.roles.leadSessionKey();
      return lead ? { ok: true, sessionKey: lead } : notAssigned('lead');
    }
    const found = workspaceOf(request);
    if (!found.ok) return found;
    const coordinators = ports.roles.coordinatorsOf(found.workspace.id);
    if (coordinators.length === 0) return notAssigned('coordinator', found.workspace);
    if (coordinators.length === 1) return { ok: true, sessionKey: coordinators[0] };
    const supervisor = ports.supervisorOf(request.senderSessionKey);
    return supervisor !== null && coordinators.includes(supervisor)
      ? { ok: true, sessionKey: supervisor }
      : severalCoordinators(found.workspace, coordinators);
  };
}
