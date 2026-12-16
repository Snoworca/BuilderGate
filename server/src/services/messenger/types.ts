// FR-MSG-001..015: the shapes of docs/design/messenger.contract.md §2. Plain data, no behaviour.
import type { Attachment } from './attachments.js';

export type { Attachment } from './attachments.js';

export type InvitePolicy = 'auto' | 'approve';
/** FR-MSG-020 AC-1: public rooms are announced to the storage PC's contacts; hidden ones only to invited people. */
export type RoomVisibility = 'public' | 'hidden';
/** FR-MSG-020 AC-6: how a directory entry says one joins: at once, or after the creator approves. */
export type JoinMode = 'open' | 'approve';
/** FR-MSG-020 AC-15, AC-16: this server's directory join request, as the storage PC last told: waiting, or refused. */
export type DirectoryRequest = 'pending' | 'refused';
export type PersonState = 'joined' | 'invited' | 'approval';
export type SenderKind = 'human' | 'agent' | 'system';
export type SystemEvent =
  | 'joined' | 'left' | 'removed' | 'invited' | 'declined'
  | 'session-added' | 'session-removed' | 'host-moved' | 'continued'
  // @req FR-MSG-035 AC-7: the keeping PC's file store removed files this room refers to (system.files).
  | 'files-removed';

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
  /** FR-MSG-020 AC-1: absent on a room made before this setting, which reads as hidden (roomVisibility). */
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
  /** @req FR-MSG-040 AC-1 AC-13: the targets named as cc — always also in `to`, so a PC that does not know cc pastes them at once. */
  cc?: string[];
  text: string;
  held?: boolean;
  /** FR-MSG-005 AC-2: agent messages since the last human one, this one included (set by the host). */
  agentRun?: number;
  /** FR-MSG-011 AC-1: on an outbox message, what this PC pasted while the host was away. */
  localReceipt?: { pasted: number; skipped?: number; skippedReasons?: Record<string, number> };
  /** FR-MSG-002 AC-4: set by the host once numbered — receiving sessions, servers that acked, sessions pasted. */
  receipts?: { targets: number; delivered: number; pasted: number; skipped?: number; skippedReasons?: Record<string, number> };
  system?: { event: SystemEvent; actor?: string; subject?: string; files?: string[] };
  /** @req FR-MSG-031 AC-8: on an outbox message, the keeping PC refused it; it is not offered again. */
  failed?: { code: string; limitBytes?: number };
  /** @req FR-MSG-032 AC-1: the files of the message; the bytes stay in the store of the PC that took the upload. */
  attachments?: Attachment[];
}

export const DEFAULT_HOLD_LIMIT = 20;
export const ROOM_NAME_MAX = 60;

export function sessionMemberId(node: string, sessionKey: string): string {
  return `${node}::${sessionKey}`;
}

// @req FR-MSG-020 AC-1 AC-2
export function roomVisibility(room: Pick<Room, 'settings'>): RoomVisibility {
  return room.settings.visibility ?? 'hidden';
}

export function sameNode(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/** FR-MSG-018 AC-5, AC-8: how long a participant connection may take, and how long a relayed connection code lives. */
export const JOIN_CONTACT_TIMEOUT_MS = 20_000;

/**
 * FR-MSG-018 AC-8: one participant in the newcomer's join contacts progress — waiting for its acceptance card, its PC off,
 * connecting, a contact now, failed (with a reason), or declined.
 */
export type JoinContactState = 'waiting' | 'offline' | 'connecting' | 'done' | 'failed' | 'declined';

export interface JoinContactPerson {
  node: string;
  state: JoinContactState;
  /** Why it failed: LAN_ADDRESS_DENIED, TLS_FINGERPRINT_CHANGED, PEER_RECEIVING_OFF, UNREACHABLE, or a code a redeem refused. */
  reason?: string;
  /** When it entered its state. */
  since: string;
  /** Its ask reached the storage PC; until then it is sent again when the storage PC is reachable. */
  sent?: boolean;
}

/** FR-MSG-018 (newcomer): the join contacts dialog was answered for the room, and each participant's progress. */
export interface JoinContacts {
  asked: boolean;
  people?: JoinContactPerson[];
  /** The room notice of people still not contacts was closed. */
  noticeClosed?: boolean;
}

/**
 * FR-MSG-018: a letter the storage PC passes between a newcomer and a participant, delivered by the recipient's next sync
 * (or at once when the storage PC is the recipient). `code` is a connection code the storage PC does not open (AC-4).
 *   ask     newcomer -> participant: accept me (the acceptance card)
 *   status  storage PC -> newcomer: the participant `from` got the card (that it is off comes back in the ask's answer)
 *   answer  participant -> newcomer: accepted (with a code, or over an existing connection), declined, or lan-off (no code)
 *   code    newcomer -> participant: the newcomer's code, when only the newcomer receives connections (AC-16)
 */
export interface ContactLetter {
  kind: 'ask' | 'status' | 'answer' | 'code';
  from: string;
  to: string;
  at: string;
  answer?: 'accepted' | 'declined' | 'lan-off';
  code?: string;
  /** Set by the storage PC: the recipient acknowledges it with its next sync, and only then is it removed (AC-8). */
  id?: string;
  /** Set by the storage PC: an acceptance whose code outlived its 20 seconds in the mail, handed out without the code (AC-5). */
  expired?: true;
}

/** FR-MSG-018 AC-3 (participant): a newcomer waiting for my acceptance in a room. */
export interface JoinCard {
  newcomer: string;
  at: string;
}
