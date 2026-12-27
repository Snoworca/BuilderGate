// FR-MSG-008 AC-4/AC-6, FR-MSG-009 AC-1/AC-2/AC-4 (contract §7): the keys other BuilderGate servers
// present in the peer-link hello. Only SHA-256 hashes are kept (data/messenger/keys.json). A hash is
// what a hello proves (SEC-MSG-003), so it is enough to connect: treat the file as secret as the keys.
//
// - pairing token (in a bgc1 connection code): one-time, 24 h. Its first use turns it into a
//   contact key bound to the node that used it.
// - room ticket (in a bgi1 invite code or room.peer.ticket): one-time, 7 d. Its first use turns it
//   into that node's room key, which reaches only the rooms of its tickets.
// - contact key: issued when an address request is accepted, when a participant I asked to be my
//   contact accepts and asks for it (FR-MSG-008 AC-10), or made from a pairing token.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import type { PeerKeyProof } from '../peer/peerKeyExchange.js';

/** The key a hello carries, or the proof of it (SEC-MSG-003). */
export type MessengerCredential = string | PeerKeyProof;

export interface MessengerKeys {
  /**
   * One-time, 24 h. With `node`, a re-pairing token only that node may use; its first use replaces
   * the node's contact key (FR-MSG-008 AC-17). Without, it is for a node that holds no contact key here yet.
   * `ttlMs` shortens the lifetime: a code relayed by a storage PC lasts as long as the 20-second connect timeout (FR-MSG-018 AC-5).
   */
  issuePairingToken(input?: { node?: string; ttlMs?: number }): { token: string; expiresAt: string };
  issueRoomTicket(input: { roomId: string; invitee: string }): { token: string; expiresAt: string };
  /** Kick: removes that room from the node's room key. */
  revokeRoomKey(input: { roomId: string; node: string }): void;
  revokeContact(node: string): void;
  /** Used when accepting an address request, or a contact request (FR-MSG-008 AC-10). Replaces the node's previous contact key. */
  issueContactKey(node: string): string;
  /** null when the key is not a messenger key. First use of a pairing token -> contact key for node; first use of a ticket -> room key for node. */
  authenticate(credential: MessengerCredential, node: string): MessengerKeyAuth | null;
  allowedRooms(node: string): string[] | 'all' | 'none';
  /** The node a contact or room key is bound to and which of the two it is; null for any other key. Uses nothing up (FR-MSG-008 AC-10). */
  bound(credential: MessengerCredential): { node: string; kind: 'contact' | 'room' } | null;
  /** @req SEC-MSG-002 AC-2: the secret of file grants, 32 random bytes made once and kept in keys.json. */
  fileGrantKey(): Buffer;
}

export interface MessengerKeyStore extends MessengerKeys {
  /** Resolves when every change so far is on disk. */
  whenSaved(): Promise<void>;
  /** The nodes holding a contact key here (contacts that dial this server). */
  contactNodes(): string[];
}

export type MessengerKeyAuth = { kind: 'contact' | 'room'; scopes: string[]; rooms?: string[] };

export const CONTACT_SCOPES: readonly string[] = Object.freeze(['mcp:sessions.list', 'mcp:sessions.search', 'mcp:message.paste', 'mcp:room']);
export const ROOM_SCOPES: readonly string[] = Object.freeze(['mcp:room']);
export const DEFAULT_MESSENGER_KEYS_PATH = './data/messenger/keys.json';
export const PAIRING_TOKEN_TTL_MS = 24 * 3_600_000;
export const ROOM_TICKET_TTL_MS = 7 * 24 * 3_600_000;
export const ROOM_PEER_TOOL_PREFIX = 'buildergate.room.peer.';
/**
 * @req SEC-MCP-006 AC-2: the MCP tools a contact may call here, besides the room peer tools: those the contact's server calls
 * over the link for message.send and for its merged lists, and that the scopes of a contact allow.
 */
export const CONTACT_LINK_TOOLS: readonly string[] = Object.freeze([
  'buildergate.session.list',
  'buildergate.session.search',
  'buildergate.message.send',
  'buildergate.system.stats',
  'buildergate.usage.get',
]);

/** @req SEC-MSG-003 AC-4: `provesKey` -- its node has proved the key once, so the key in the clear is not taken any more. */
interface ContactKey { node: string; hash: string; createdAt: string; provesKey?: true }
interface PairingToken { hash: string; expiresAt: string; node?: string }
interface RoomTicket { hash: string; roomId: string; invitee: string; expiresAt: string }
interface RoomKey { node: string; hash: string; rooms: string[]; createdAt: string; provesKey?: true }

interface KeysFile {
  contactKeys: ContactKey[];
  pairingTokens: PairingToken[];
  roomTickets: RoomTicket[];
  roomKeys: RoomKey[];
  /** base64 of 32 bytes; absent in a file written before file grants. */
  fileGrantKey?: string;
}

const FILE_GRANT_KEY_BYTES = 32;

export function createMessengerKeys(deps: { path?: string; now?: () => number; random?: () => string }): MessengerKeyStore {
  const keysPath = path.resolve(deps.path ?? DEFAULT_MESSENGER_KEYS_PATH);
  const now = deps.now ?? Date.now;
  const random = deps.random ?? (() => randomBytes(32).toString('base64url'));
  const state = loadKeysFile(keysPath);
  let saving: Promise<void> = Promise.resolve();

  const save = () => {
    const body = JSON.stringify({ version: 1, ...state }, null, 2);
    saving = saving
      .then(() => publishStoreAtomically(keysPath, body, { writeBackup: false, ensureDirectory: true }))
      .catch((error: unknown) => console.warn('[MessengerKeys] save failed:', error instanceof Error ? error.message : String(error)));
  };

  // @req SEC-MSG-002 AC-2: made on first use and kept, so grants this server issued stay valid across a restart.
  const grantKey = (): Buffer => {
    const stored = state.fileGrantKey === undefined ? null : Buffer.from(state.fileGrantKey, 'base64');
    if (stored?.length === FILE_GRANT_KEY_BYTES) return stored;
    const created = randomBytes(FILE_GRANT_KEY_BYTES);
    state.fileGrantKey = created.toString('base64');
    save();
    return created;
  };

  const isoAfter = (ms: number) => new Date(now() + ms).toISOString();
  const isLive = (expiresAt: string) => Date.parse(expiresAt) > now();

  const pruneExpired = () => {
    const pairing = state.pairingTokens.filter((entry) => isLive(entry.expiresAt));
    const tickets = state.roomTickets.filter((entry) => isLive(entry.expiresAt));
    if (pairing.length === state.pairingTokens.length && tickets.length === state.roomTickets.length) return;
    state.pairingTokens = pairing;
    state.roomTickets = tickets;
    save();
  };

  const setContactKey = (node: string, hash: string): ContactKey => {
    state.contactKeys = state.contactKeys.filter((entry) => !sameNode(entry.node, node));
    const created: ContactKey = { node, hash, createdAt: new Date(now()).toISOString() };
    state.contactKeys.push(created);
    return created;
  };

  const addRoomToKey = (node: string, hash: string, roomId: string): RoomKey => {
    const existing = state.roomKeys.find((entry) => sameNode(entry.node, node));
    if (existing) {
      existing.hash = hash;
      delete existing.provesKey;
      if (!existing.rooms.includes(roomId)) existing.rooms.push(roomId);
      return existing;
    }
    const created: RoomKey = { node, hash, rooms: [roomId], createdAt: new Date(now()).toISOString() };
    state.roomKeys.push(created);
    return created;
  };

  const holdsContactKey = (node: string) => state.contactKeys.some((entry) => sameNode(entry.node, node));
  const holdsRoomKey = (node: string) => state.roomKeys.some((entry) => sameNode(entry.node, node));
  /** A ticket names its invitee, or is open ('') and then only for a node that holds no key yet. */
  const ticketFits = (ticket: RoomTicket, node: string) => {
    if (holdsContactKey(node)) return false;
    return ticket.invitee === '' ? !holdsRoomKey(node) : sameNode(ticket.invitee, node);
  };

  // @req FR-MSG-008 AC-17
  // FR-MSG-008 AC-17 (FND-401): a token bound to a node only replaces the contact key that node holds.
  const pairingFits = (pairing: PairingToken, node: string) =>
    (pairing.node === undefined ? !holdsContactKey(node) : sameNode(pairing.node, node) && holdsContactKey(node));

  /** The contact or room key that `credential` is, with the node it is bound to; null for any other key. */
  const boundKey = (credential: MessengerCredential): { node: string; kind: 'contact' | 'room' } | null => {
    if (credential === '') return null;
    const matches = matcherOf(credential);
    const contact = state.contactKeys.find(matches);
    if (contact) return { node: contact.node, kind: 'contact' };
    const room = state.roomKeys.find(matches);
    return room ? { node: room.node, kind: 'room' } : null;
  };

  const contactAuth = (): MessengerKeyAuth => ({ kind: 'contact', scopes: [...CONTACT_SCOPES] });
  const roomAuth = (key: RoomKey): MessengerKeyAuth => ({ kind: 'room', scopes: [...ROOM_SCOPES], rooms: [...key.rooms] });

  // @req SEC-MSG-003 AC-1 AC-4
  /** Whether `node` may use its key this way: a key once proved is refused in the clear. */
  const admits = (key: ContactKey | RoomKey, node: string, credential: MessengerCredential): boolean => {
    if (!sameNode(key.node, node)) return false;
    if (typeof credential === 'string') return !key.provesKey;
    if (!key.provesKey) {
      key.provesKey = true;
      save();
    }
    return true;
  };

  const authenticate = (credential: MessengerCredential, node: string): MessengerKeyAuth | null => {
    if (credential === '') return null;
    pruneExpired();
    const matches = matcherOf(credential);
    const contact = state.contactKeys.find(matches);
    if (contact) return admits(contact, node, credential) ? contactAuth() : null;
    const roomKey = state.roomKeys.find(matches);
    if (roomKey) return admits(roomKey, node, credential) ? roomAuth(roomKey) : null;
    const pairing = state.pairingTokens.find(matches);
    // Review H1: a first use never takes over a name that already holds a contact key here, unless the token was made for
    // that node (AC-17).
    if (pairing && !pairingFits(pairing, node)) return null;
    if (pairing) {
      state.pairingTokens = state.pairingTokens.filter((entry) => entry !== pairing);
      const created = setContactKey(pairing.node ?? node, pairing.hash);
      if (typeof credential !== 'string') created.provesKey = true;
      save();
      return contactAuth();
    }
    const ticket = state.roomTickets.find(matches);
    if (ticket && !ticketFits(ticket, node)) return null;
    if (ticket) {
      state.roomTickets = state.roomTickets.filter((entry) => entry !== ticket);
      const created = addRoomToKey(node, ticket.hash, ticket.roomId);
      if (typeof credential !== 'string') created.provesKey = true;
      save();
      return roomAuth(created);
    }
    return null;
  };

  return {
    // @req FR-MSG-018 AC-5
    issuePairingToken: (input) => {
      const token = random();
      const expiresAt = isoAfter(input?.ttlMs ?? PAIRING_TOKEN_TTL_MS);
      state.pairingTokens.push({ hash: hashKey(token), expiresAt, ...(input?.node !== undefined ? { node: input.node } : {}) });
      save();
      return { token, expiresAt };
    },
    issueRoomTicket: ({ roomId, invitee }) => {
      const token = random();
      const expiresAt = isoAfter(ROOM_TICKET_TTL_MS);
      state.roomTickets.push({ hash: hashKey(token), roomId, invitee, expiresAt });
      save();
      return { token, expiresAt };
    },
    revokeRoomKey: ({ roomId, node }) => {
      for (const entry of state.roomKeys) {
        if (sameNode(entry.node, node)) entry.rooms = entry.rooms.filter((room) => room !== roomId);
      }
      state.roomKeys = state.roomKeys.filter((entry) => entry.rooms.length > 0);
      state.roomTickets = state.roomTickets.filter((entry) => !(entry.roomId === roomId && sameNode(entry.invitee, node)));
      save();
    },
    revokeContact: (node) => {
      state.contactKeys = state.contactKeys.filter((entry) => !sameNode(entry.node, node));
      // FR-MSG-008 AC-6 (FND-401): a re-pairing token bound to the node goes with its contact key.
      state.pairingTokens = state.pairingTokens.filter((entry) => entry.node === undefined || !sameNode(entry.node, node));
      save();
    },
    issueContactKey: (node) => {
      const token = random();
      setContactKey(node, hashKey(token));
      save();
      return token;
    },
    authenticate,
    allowedRooms: (node) => {
      if (holdsContactKey(node)) return 'all';
      const roomKey = state.roomKeys.find((entry) => sameNode(entry.node, node));
      return roomKey ? [...roomKey.rooms] : 'none';
    },
    // @req FR-MSG-008 AC-10 AC-17
    bound: boundKey,
    fileGrantKey: grantKey,
    whenSaved: () => saving,
    contactNodes: () => state.contactKeys.map((entry) => entry.node),
  };
}

/**
 * FR-MSG-009 AC-2 (contract §3): a link whose scopes are exactly ['mcp:room'] (a room key, or my own room link) may
 * call room peer tools only, and a node whose key is limited to some rooms reaches only those
 * (checked on `arguments.roomId`). A contact link, the other kind that holds mcp:room, reaches room peer tools and
 * CONTACT_LINK_TOOLS only. Answers null when the call may go on.
 */
export function guardMessengerPeerCall(
  call: { tool: string; args: Record<string, unknown>; actor: { type?: unknown; peer?: unknown; scopes?: unknown; linkScopes?: unknown } },
  allowedRooms: (node: string) => string[] | 'all' | 'none',
): { ok: false; code: 'INVALID_SCOPE' } | null {
  if (call.actor.type !== 'mcp-peer' || typeof call.actor.peer !== 'string') return null;
  // Review M4: judged from the scopes of the link, which the caller cannot narrow.
  const linkScopes = call.actor.linkScopes ?? call.actor.scopes;
  const isRoomPeerTool = call.tool.startsWith(ROOM_PEER_TOOL_PREFIX);
  if (isRoomOnly(linkScopes) && !isRoomPeerTool) return refused();
  // @req SEC-MCP-006 AC-2 AC-3
  if (isMessengerLink(linkScopes) && !isRoomPeerTool && !CONTACT_LINK_TOOLS.includes(call.tool)) return refused();
  if (!isRoomPeerTool) return null;
  const allowed = allowedRooms(call.actor.peer);
  if (allowed === 'all') return null;
  // No key of mine (a fixed-key peer, or a room host over my own room link): the rooms side checks membership.
  if (allowed === 'none') return null;
  const roomId = call.args.roomId;
  return typeof roomId === 'string' && allowed.includes(roomId) ? null : refused();
}

function refused(): { ok: false; code: 'INVALID_SCOPE' } {
  return { ok: false, code: 'INVALID_SCOPE' };
}

/** mcp:room is given to room and contact links only, never to a fixed key or by the inbound scope settings. */
function isMessengerLink(scopes: unknown): scopes is unknown[] {
  return Array.isArray(scopes) && scopes.includes(ROOM_SCOPES[0]);
}

function isRoomOnly(scopes: unknown): boolean {
  return isMessengerLink(scopes) && scopes.length === 1;
}

function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

/** Finds the stored hash a presented key, or the proof of one, belongs to. */
function matcherOf(credential: MessengerCredential): (entry: { hash: string }) => boolean {
  if (typeof credential !== 'string') return (entry) => credential.matches(Buffer.from(entry.hash, 'hex'));
  const hash = hashKey(credential);
  return (entry) => sameHash(entry.hash, hash);
}

function sameHash(stored: string, presented: string): boolean {
  const a = Buffer.from(stored, 'hex');
  const b = Buffer.from(presented, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

function sameNode(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function loadKeysFile(keysPath: string): KeysFile {
  const empty: KeysFile = { contactKeys: [], pairingTokens: [], roomTickets: [], roomKeys: [] };
  if (!fs.existsSync(keysPath)) return empty;
  const parsed = parseJsonRecord(fs.readFileSync(keysPath, 'utf8'));
  if (!parsed) {
    console.warn('[MessengerKeys] keys.json is not valid JSON; starting with no keys');
    return empty;
  }
  return {
    contactKeys: arrayOf<ContactKey>(parsed.contactKeys),
    pairingTokens: arrayOf<PairingToken>(parsed.pairingTokens),
    roomTickets: arrayOf<RoomTicket>(parsed.roomTickets),
    roomKeys: arrayOf<RoomKey>(parsed.roomKeys),
    ...(typeof parsed.fileGrantKey === 'string' ? { fileGrantKey: parsed.fileGrantKey } : {}),
  };
}

function parseJsonRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function arrayOf<T>(value: unknown): T[] {
  return Array.isArray(value) ? value.filter((entry) => entry !== null && typeof entry === 'object') as T[] : [];
}
