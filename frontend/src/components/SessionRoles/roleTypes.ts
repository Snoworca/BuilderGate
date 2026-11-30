// The role registry as the server sends it (GET /api/roles and the roles:changed / roles:approval-closed
// broadcasts, server/src/services/roles/RoleRegistry.ts). Mirrored here so the screen does not
// import the server's module.
// @req FR-MEM-013 FR-MEM-014 FR-MEM-015

export type SessionRole = 'lead' | 'coordinator';
export type ReplacedLeadHandling = 'regular' | 'coordinator';
export type StaleReason = 'candidate-closed' | 'lead-changed';
export type ApprovalFinalState = 'approved' | 'rejected' | 'expired' | 'stale';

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
  /** Filled by the server from the requester's credentials: the card's "verified" mark. */
  requestedBy: SessionRef;
  candidate: SessionRef;
  currentLead: SessionRef;
  /** Written by an agent: untrusted, drawn as plain text only. */
  reason: string | null;
  replacedLead: ReplacedLeadHandling;
  createdAt: string;
  expiresAt: string;
  /** Left of the wait when the server built the answer; counted down on the screen's own clock. */
  remainingMs: number;
}

export interface RoleSnapshot {
  lead: RoleItem | null;
  coordinators: RoleItem[];
  /** Oldest first: [0] is the one the dialog shows. */
  pendingApprovals: PendingApproval[];
  serverTime: string;
}

export interface ApprovalClosed {
  approvalId: string;
  state: ApprovalFinalState;
  staleReason?: StaleReason;
  decidedAt: string;
}
