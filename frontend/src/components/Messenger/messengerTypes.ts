// The shapes the messenger REST API returns (docs/design/messenger.contract.md §2, §9).
// @req FR-MSG-013
import type { MessengerLabels } from './messengerNames.ts';

export type InvitePolicy = 'auto' | 'approve';
/** FR-MSG-020 AC-1: a room without one (made before this setting) is hidden. */
export type RoomVisibility = 'public' | 'hidden';
/** FR-MSG-020 AC-15, AC-16: my directory join request, as its storage PC last told: waiting, or refused. */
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
  /** @req FR-MSG-040 AC-9: this PC's own session pastes cc at once; absent means cc waits for a bundle. */
  ccImmediate?: boolean;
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
  | 'session-added' | 'session-removed' | 'host-moved' | 'continued'
  /** @req FR-MSG-035 AC-8 */
  | 'files-removed';

/** @req FR-MSG-031 AC-1 FR-MSG-035 AC-3: a file of a message, with the address and the state this PC answers. */
export interface RoomAttachment {
  id: string;
  name: string;
  size: number;
  mime: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' | 'application/octet-stream';
  kind: 'image' | 'file';
  width?: number;
  height?: number;
  thumb?: string;
  href?: string;
  state?: 'here' | 'remote' | 'too-large' | 'not-here' | 'removed' | 'unavailable';
}

/** @req FR-MSG-031 AC-8: why the keeping PC refused an outbox row. */
export interface RoomMessageFailure {
  code: string;
  limitBytes?: number;
}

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
  /** @req FR-MSG-040 AC-1: the targets named as cc (also in to). */
  cc?: string[];
  text: string;
  held?: boolean;
  system?: { event: SystemEvent; actor?: string; subject?: string; files?: string[] };
  /** @req FR-MSG-031 AC-1 */
  attachments?: RoomAttachment[];
  /** @req FR-MSG-031 AC-8 */
  failed?: RoomMessageFailure;
  /** Session targets and how many got it / had it pasted (GET /rooms/:id). */
  receipts?: Receipts;
  /** Agent messages in a row up to this one, as the storage PC counted (FR-MSG-005). */
  agentRun?: number;
  /** An outbox message already pasted into sessions on this PC (FR-MSG-011 AC-1). */
  localReceipt?: Pick<Receipts, 'pasted' | 'skipped' | 'skippedReasons'>;
  /** @req FR-MSG-025 AC-1: set only on a row this browser shows before the server has the message. */
  pending?: Pick<PendingRow, 'state' | 'failure'>;
}

/** @req FR-MSG-025 AC-7: why a send failed — the server's code when it gave one, and the worded text when there is one. */
export interface SendFailure {
  code?: string;
  message: string;
  /** @req FR-MSG-033 AC-13: the file a FILE_NOT_FOUND refusal names. */
  fileId?: string;
}

/** @req FR-MSG-033 AC-12: an uploaded file of a pending row, with its bytes kept for an upload again. */
export interface PendingFile {
  id: string;
  name: string;
  width?: number;
  height?: number;
  thumb?: string;
  body: Blob;
}

/** @req FR-MSG-025 AC-1: a message shown at once, before the server has stored it. */
export interface PendingRow {
  clientMsgId: string;
  text: string;
  at: string;
  state: 'sending' | 'failed';
  failure?: SendFailure;
  /** @req FR-MSG-033 AC-12: absent for a message without files. */
  files?: readonly PendingFile[];
  /** @req FR-MSG-040 AC-3: the mention texts sent as cc; absent when none. */
  cc?: readonly string[];
}

export interface Receipts {
  targets: number;
  delivered: number;
  pasted: number;
  /** Targets not pasted into; `targets` includes them. */
  skipped?: number;
  skippedReasons?: { NO_AGENT?: number; PASTE_FAILED?: number; MULTILINE_UNSUPPORTED?: number; AGENT_NOT_READY?: number; INPUT_BUSY?: number; NOT_IN_ROOM?: number;
    SESSION_GONE?: number; TARGET_UNCERTAIN?: number; INPUT_REFUSED?: number;
    /** @req FR-MSG-040 AC-12: kept as cc for a later bundle. */
    CC_DEFERRED?: number };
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
  /** FR-MSG-020 AC-1: absent from an older server. */
  visibility?: RoomVisibility;
  /** FR-MSG-020 AC-14: joined from the public-room list; the person-only notice is not closed yet. */
  joinNotice?: true;
}

/** FR-MSG-020: a public room a contact's storage PC announced, not joined here. */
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
  /**
   * Why the link is not usable, when the server knows. PEER_HAS_MCP_LINK: the other side's MCP remote link to this PC is in the way.
   * LAN_ADDRESS_DENIED: the other PC's allow list refused the link. PEER_AUTH_FAILED (a messenger contact link), LINK_AUTH_FAILED (any other link), CONNECTION_REFUSED: FR-MSG-008 AC-21.
   */
  error?: 'TLS_FINGERPRINT_CHANGED' | 'LINK_SAVE_FAILED' | 'PEER_HAS_MCP_LINK' | 'LAN_ADDRESS_DENIED' | 'PEER_AUTH_FAILED' | 'LINK_AUTH_FAILED' | 'CONNECTION_REFUSED';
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
  /** FR-MSG-018 AC-1: the joined participants who are not my contacts, asked about before the join; absent from an older server. */
  contactCandidates?: string[];
}

/** FR-MSG-018 AC-8: one participant's progress in the join contacts dialog. */
export type JoinContactState = 'waiting' | 'offline' | 'connecting' | 'done' | 'failed' | 'declined';

export interface JoinContactPerson {
  node: string;
  state: JoinContactState;
  /** Why it failed: UNREACHABLE, CODE_INVALID, NAME_TAKEN, LAN_ADDRESS_DENIED, TLS_FINGERPRINT_CHANGED, PEER_RECEIVING_OFF, ... */
  reason?: string;
  since: string;
}

/** FR-MSG-018: the room's join contacts — whom the dialog lists until it is answered, and the progress after Add. */
export interface JoinContactsView {
  candidates: string[];
  people: JoinContactPerson[];
  noticeClosed?: true;
}

/** FR-MSG-018 AC-3: a newcomer asking me to accept it as a contact, shown in the room it asked from. */
export interface JoinCard {
  newcomer: string;
  roomId: string;
  roomName: string;
  at: string;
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

/** @req FR-MSG-030 AC-12: a move that is copying. */
export interface MessengerStorageMove {
  kind: 'files' | 'logs';
  state: 'copying';
  copiedBytes: number;
  totalBytes: number;
}

/** @req FR-MSG-030 AC-8 AC-9: how the last move ended; its old folder was left as it was. */
export interface MessengerLastMove {
  kind: 'files' | 'logs';
  state: 'done' | 'failed';
  from: string;
  to: string;
  error?: string;
  step?: string;
}

/** @req FR-MSG-029 AC-8 FR-MSG-030 AC-12 AC-16: the file store and the folders as the server uses them now. */
export interface MessengerStorageView {
  state: 'ready' | 'storage-unavailable';
  /** @req FR-MSG-030 AC-15: absent while settings.json cannot be read (the folders are unknown). */
  filesDir?: string;
  logsDir?: string;
  usedBytes: number;
  reason?: string;
  path?: string;
  move?: MessengerStorageMove;
  lastMove?: MessengerLastMove;
}

/** @req FR-MSG-026 AC-4: GET and PATCH /api/messenger/settings; the webhook address itself never comes back. */
export interface MessengerSettingsView {
  hasWebhook: boolean;
  hideMoveSuggestion: boolean;
  /** @req FR-MSG-029 AC-10 */
  maxFileBytes: number;
  /** @req FR-MSG-029 AC-7 */
  storageLimitBytes: number;
  /** @req FR-MSG-034 AC-1: absent from an older server, which means on. */
  photoResize?: boolean;
  /** @req FR-MSG-038 AC-6: empty means the downloads folder of each session; absent from an older server. */
  agentDownloadDir?: string;
  /** @req FR-MSG-040 AC-6: absent from an older server. */
  ccMaxDelayMinutes?: number;
  /** Absent from a server without a file store. */
  storage?: MessengerStorageView;
}

/** @req FR-MSG-029 FR-MSG-030: what a settings PATCH may name; a folder is sent alone. */
export interface MessengerSettingsPatch {
  webhookUrl?: string;
  hideMoveSuggestion?: boolean;
  maxFileBytes?: number;
  storageLimitBytes?: number;
  photoResize?: boolean;
  /** @req FR-MSG-038 AC-6: an absolute folder, or empty for the default. */
  agentDownloadDir?: string;
  /** @req FR-MSG-040 AC-6: 5 to 120 minutes. */
  ccMaxDelayMinutes?: number;
  filesDir?: string;
  logsDir?: string;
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
  /** FR-MSG-020: absent from an older server. */
  directory?: DirectoryEntry[];
  /** FR-MSG-018 AC-3: acceptance cards waiting for me, one per person; absent from an older server. */
  joinCards?: JoinCard[];
  sessionRooms: Record<string, string[]>;
  unread: { total: number; mention: number | boolean };
  /** FR-MSG-021: names this server shows for rooms and people; absent from an older server. */
  labels?: MessengerLabels;
}

export interface RoomDetail {
  room: Room;
  messages: RoomMessage[];
  host: { node: string; online: boolean; offlineSince?: string };
  outbox: RoomMessage[];
  /** FR-MSG-018: absent from an older server. */
  joinContacts?: JoinContactsView;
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
