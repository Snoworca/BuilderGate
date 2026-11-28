// The shapes the messenger REST API returns (docs/design/messenger.contract.md §2, §9).
// @req FR-MSG-013

export type InvitePolicy = 'auto' | 'approve';
/** FR-MSG-017 AC-1: a room without one (made before this setting) is hidden. */
export type RoomVisibility = 'public' | 'hidden';
/** FR-MSG-017 AC-15, AC-16: my directory join request, as its storage PC last told: waiting, or refused. */
export type DirectoryRequest = 'pending' | 'refused';

export interface RoomPerson {
  node: string;
  invitedBy?: string;
  joinedAt: string;
  state: 'joined' | 'invited' | 'approval';
}

export interface RoomSession {
  /** `<node>::<sessionKey>` */
  id: string;
  node: string;
  sessionKey: string;
  name: string;
  enter: boolean;
  pasteAll: boolean;
  /** The AI agent detected in the session; null means none, and then nothing is pasted into it. */
  agent?: { kind: string; status: string } | null;
}

export interface Room {
  id: string;
  name: string;
  hostNode: string;
  createdBy: string;
  createdAt: string;
  settings: { invitePolicy: InvitePolicy; holdLimit: number; visibility?: RoomVisibility };
  people: RoomPerson[];
  sessions: RoomSession[];
  agentRun: number;
  held: boolean;
  lastSeq: number;
  /** The storage PC was off long enough last week that moving the room is suggested (FR-MSG-012). */
  moveSuggested?: boolean;
  offlineHours7d?: number;
}

export type SystemEvent =
  | 'joined' | 'left' | 'removed' | 'invited' | 'declined'
  | 'session-added' | 'session-removed' | 'host-moved' | 'continued';

export interface MessageFrom {
  node: string;
  sessionKey?: string;
  kind: 'human' | 'agent' | 'system';
}

export interface RoomMessage {
  seq: number | null;
  clientMsgId: string;
  roomId: string;
  at: string;
  from: MessageFrom;
  to: string[];
  text: string;
  held?: boolean;
  system?: { event: SystemEvent; actor?: string; subject?: string };
  /** Session targets and how many got it / had it pasted (GET /rooms/:id). */
  receipts?: Receipts;
  /** Agent messages in a row up to this one, as the storage PC counted (FR-MSG-005). */
  agentRun?: number;
  /** An outbox message already pasted into sessions on this PC (FR-MSG-011 AC-1). */
  localReceipt?: Pick<Receipts, 'pasted' | 'skipped' | 'skippedReasons'>;
}

export interface Receipts {
  targets: number;
  delivered: number;
  pasted: number;
  /** Targets not pasted into; `targets` includes them. */
  skipped?: number;
  skippedReasons?: { NO_AGENT?: number; PASTE_FAILED?: number; MULTILINE_UNSUPPORTED?: number; AGENT_NOT_READY?: number; INPUT_BUSY?: number; NOT_IN_ROOM?: number;
    SESSION_GONE?: number; TARGET_UNCERTAIN?: number; INPUT_REFUSED?: number };
}

export interface DeliveryCounts {
  pasted: number;
  waiting: number;
}

export interface RoomSummary {
  id: string;
  name: string;
  hostNode: string;
  isHost: boolean;
  hostOnline: boolean;
  lastAt: string;
  lastText: string;
  lastFrom: string;
  unread: number;
  /** Messages naming me or my sessions. Older servers sent a boolean; true counts as one. */
  mention: number | boolean;
  held: boolean;
  invitedPending: string[];
  /** People whose invitation waits for the storage PC to come on (mockup ⑨). */
  invitesWaitingHost?: string[];
  /** FR-MSG-017 AC-1: absent from an older server. */
  visibility?: RoomVisibility;
  /** FR-MSG-017 AC-14: joined from the public-room list; the person-only notice is not closed yet. */
  joinNotice?: true;
}

/** FR-MSG-017: a public room a contact's storage PC announced, not joined here. */
export interface DirectoryEntry {
  roomId: string;
  name: string;
  hostNode: string;
  people: number;
  joinMode: 'open' | 'approve';
  hostOnline: boolean;
  /** When it was announced or last changed (AC-17). */
  announcedAt: string;
  /** Announced since the messenger window was last opened (AC-20). */
  isNew: boolean;
  /** My join request, as its storage PC last told (AC-15, AC-16). */
  request?: DirectoryRequest;
}

export type ContactState = 'connected' | 'disconnected' | 'requested' | 'pending-in';

export interface Contact {
  name: string;
  state: ContactState;
  /** `host:port` */
  address?: string;
  /** When the link was last up (ISO); shown only while disconnected. */
  lastSeen?: string;
  /** Why the link is not usable, when the server knows. PEER_HAS_MCP_LINK: the other side's MCP remote link to this PC is in the way. */
  error?: 'TLS_FINGERPRINT_CHANGED' | 'LINK_SAVE_FAILED' | 'PEER_HAS_MCP_LINK';
  /** Its messenger key comes in on the MCP port (FR-MSG-008 AC-17). */
  viaMcpPort?: true;
  /** I offered it a contact key and it has not accepted yet (FR-MSG-008 AC-10). */
  awaitingAcceptance?: true;
}

export interface Invite {
  id: string;
  /** `sessions` are display names such as `alice::worker`. */
  room: { id: string; name: string; hostNode: string; people: string[]; sessions: string[] };
  invitedBy: string;
  message?: string;
  at: string;
  /** The join is in progress. */
  accepting?: true;
}

export interface ContactRequest {
  id: string;
  fromNode: string;
  /** The requester's IP. */
  fromAddress?: string;
  at: string;
  /** A contact key offered over an existing connection (FR-MSG-008 AC-10); absent for an address request. */
  kind?: 'offer';
  /** My MCP remote link to that node must be removed before accepting. */
  mcpLink?: true;
}

export interface Approval {
  id: string;
  roomId: string;
  roomName: string;
  invitedBy: string;
  invitee: string;
  message?: string;
  at: string;
}

/** FR-MSG-014: the company-network listener. protocol and allowList are absent from an older server. */
export interface LanStatus {
  receiving: boolean;
  port?: number;
  protocol?: 'http' | 'https';
  allowList?: string[];
  /** FR-MSG-014 AC-6: why receiving that is on is not open; the server keeps trying. */
  error?: string;
  /** FR-MSG-014 AC-9: on because nothing is saved yet; absent once the user applies a choice. Matches the server's `true`. */
  receivingByDefault?: true;
}

export interface MessengerState {
  me: { name: string };
  lan: LanStatus;
  hasWebhook: boolean;
  rooms: RoomSummary[];
  contacts: Contact[];
  invites: Invite[];
  requests: ContactRequest[];
  approvals: Approval[];
  /** FR-MSG-017: absent from an older server. */
  directory?: DirectoryEntry[];
  sessionRooms: Record<string, string[]>;
  unread: { total: number; mention: number | boolean };
}

export interface RoomDetail {
  room: Room;
  messages: RoomMessage[];
  host: { node: string; online: boolean; offlineSince?: string };
  outbox: RoomMessage[];
}

export interface SendResult {
  ok: true;
  messageId: string;
  seq: number | null;
  held: boolean;
  status: 'sequenced' | 'waiting-host';
  delivery: DeliveryCounts;
}

export interface SearchResult {
  rooms: Array<{ id: string; name: string }>;
  messages: Array<{ roomId: string; roomName: string; seq: number; text: string }>;
}
