// FR-MSG-001..015: the shapes of docs/design/messenger.contract.md §2. Plain data, no behaviour.

export type InvitePolicy = 'auto' | 'approve';
/** FR-MSG-017 AC-1: public rooms are announced to the storage PC's contacts; hidden ones only to invited people. */
export type RoomVisibility = 'public' | 'hidden';
/** FR-MSG-017 AC-6: how a directory entry says one joins: at once, or after the creator approves. */
export type JoinMode = 'open' | 'approve';
/** FR-MSG-017 AC-15, AC-16: this server's directory join request, as the storage PC last told: waiting, or refused. */
export type DirectoryRequest = 'pending' | 'refused';
export type PersonState = 'joined' | 'invited' | 'approval';
export type SenderKind = 'human' | 'agent' | 'system';
export type SystemEvent =
  | 'joined' | 'left' | 'removed' | 'invited' | 'declined'
  | 'session-added' | 'session-removed' | 'host-moved' | 'continued';

export interface RoomPerson {
  node: string;
  invitedBy?: string;
  joinedAt: string;
  state: PersonState;
}

export interface RoomSession {
  /** `<node>::<sessionKey>` */
  id: string;
  node: string;
  sessionKey: string;
  name: string;
  enter: boolean;
  pasteAll: boolean;
  /** The AI agent its owner server detects there, or null (nothing is pasted then). */
  agent?: SessionAgent | null;
}

export interface SessionAgent {
  kind: string;
  status: string;
}

export interface RoomSettings {
  invitePolicy: InvitePolicy;
  holdLimit: number;
  /** FR-MSG-017 AC-1: absent on a room made before this setting, which reads as hidden (roomVisibility). */
  visibility?: RoomVisibility;
}

export interface Room {
  id: string;
  name: string;
  hostNode: string;
  createdBy: string;
  createdAt: string;
  settings: RoomSettings;
  people: RoomPerson[];
  sessions: RoomSession[];
  agentRun: number;
  held: boolean;
  lastSeq: number;
}

export interface RoomMessage {
  seq: number | null;
  clientMsgId: string;
  roomId: string;
  at: string;
  from: { node: string; sessionKey?: string; kind: SenderKind };
  to: string[];
  text: string;
  held?: boolean;
  /** FR-MSG-005 AC-2: agent messages since the last human one, this one included (set by the host). */
  agentRun?: number;
  /** FR-MSG-011 AC-1: on an outbox message, what this PC pasted while the host was away. */
  localReceipt?: { pasted: number; skipped?: number; skippedReasons?: Record<string, number> };
  /** FR-MSG-002 AC-4: set by the host once numbered — receiving sessions, servers that acked, sessions pasted. */
  receipts?: { targets: number; delivered: number; pasted: number; skipped?: number; skippedReasons?: Record<string, number> };
  system?: { event: SystemEvent; actor?: string; subject?: string };
}

export const DEFAULT_HOLD_LIMIT = 20;
export const ROOM_NAME_MAX = 60;

export function sessionMemberId(node: string, sessionKey: string): string {
  return `${node}::${sessionKey}`;
}

// @req FR-MSG-017 AC-1 AC-2
export function roomVisibility(room: Pick<Room, 'settings'>): RoomVisibility {
  return room.settings.visibility ?? 'hidden';
}

export function sameNode(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}
