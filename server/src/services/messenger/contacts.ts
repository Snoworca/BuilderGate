// FR-MSG-008, FR-MSG-009 (room links), FR-MSG-014 (contract §1, §7, §9): who this server talks to.
//
// A contact is a peer link (kind 'contact') named after the remote's own nodeName, or a node that
// holds a contact key here and dials in. Contacts are made three ways:
//   - redeeming a bgc1 connection code (no acceptance: the code carries a one-time pairing token);
//   - adding by address: an unauthenticated request to the remote's MCP listener, accepted there
//     by a person, then polled every 5 s until the key comes back (TOFU on the certificate);
//   - accepting someone else's address request.
// Room links (kind 'room') are opened with a room ticket and are not contacts.
//
// MessengerNet, the one object the rest of the messenger uses:
//
//   contactsView(): Contact[]                           for GET /api/messenger/state
//   requestsView(): ContactRequestView[]                incoming address requests waiting for me
//   connectInfo(): { urls, fp }                         ws(s)://<LAN IPv4>:<LAN port>/mcp/peer + cert hash over https ([] when LAN is off)
//   ensureRoomLink({ hostNode, urls, fp, token })       link to a room host with a ticket (no-op for a contact)
//   dropRoomLink(hostNode)                              remove that room link (a contact link stays)
//   isContact(node): boolean
//   contactScope(): string[]                          FR-MSG-020: who exchanges public-room directory entries with me
//   renameMe(name) · connectionCode() · redeemCode(code) · addContactByAddress({ name, address })
//   removeContact(name) · acceptRequest(id) · declineRequest(id) · lan() · setLan({ receiving, port?, protocol?, allowList? })
//   handleContactRequest(call)                          POST/GET /mcp/contact-request on the LAN listener
//   onPeerConnected(info)                               renames a link to the name the remote calls itself
//   onPeerRefused(info)                                 a dial refused PEER_NAME_IN_USE: yield my link when the rule says so
//   addParticipantContact(node) · receiveContactRequest(fromNode, args)   a contact request over an existing connection
//   receiveContactKeyRequest(fromNode, args)            the receiver accepted my request: issue its contact key
//   receiveContactRequestAnswer(fromNode, args)         the receiver declined my request: stop waiting
//   notePeerHello(node, hello) · reconnectCode(name)    how an admitted inbound connection authenticated; contacts whose messenger key came in on the MCP port
//   onPeerDisconnected(info)                            an inbound connection ended: forget how it authenticated
//   relayCode() · consentsTo(node) · removedContacts()  FR-MSG-018: a 20-second code for a storage PC to pass on; who I agreed to; whom I removed
//   linkFailure(node) · withdrawContactLink(node)       FR-MSG-018 AC-7: why a relayed contact link fails; take back one that never connected
//   tick()                                              one poll step (address requests, address rotation)
//   start() / stop()                                    tick every 5 s
//   whenIdle()                                          resolves when queued link changes are saved
//   setInviteRedeemer(fn)                               the rooms side handles bgi1 codes (else INVITE_UNSUPPORTED)
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import {
  CONTACT_PROOF_HEADER, joinContactExchange, openContactKey, pollProof, pollTurn, sealContactKey, startContactExchange,
} from './contactExchange.js';
import { isAllowedPeerUrl, normalizeFingerprint, PEER_NAME_PATTERN, replacedKeyHash, type PeerLinkEntry, type PeerLinkSettings } from '../peer/peerLinkSettings.js';
import type { PeerRefusal, PeerStatus } from '../peer/peerLinkManager.js';
import type { MessengerKeys } from './keys.js';
import type { LanProtocol, LanSetInput, LanSetResult, LanStatus } from './lanListener.js';
import { JOIN_CONTACT_TIMEOUT_MS } from './types.js';

export interface Contact {
  name: string;
  state: 'connected' | 'disconnected' | 'requested' | 'pending-in';
  /** ISO time the link to this contact was last up (kept across restarts); absent before the first connection. */
  lastSeen?: string;
  /** host:port, when this server dials the contact. */
  address?: string;
  /**
   * TLS_FINGERPRINT_CHANGED: the remote presented another certificate (FR-MSG-008 AC-5).
   * PEER_HAS_MCP_LINK: the remote refused my link because its MCP remote link to me has this name (AC-14).
   */
  error?: string;
  /** Its messenger key came in on the MCP port, not the company-network listener (FR-MSG-008 AC-17). */
  viaMcpPort?: true;
  /** @req SEC-MSG-003 AC-3: its connection sends the key over the network in plain text: it runs an older server, and there is no TLS. */
  keyInClear?: true;
  /** I offered it a contact key over its connection and it has not accepted yet (FR-MSG-008 AC-10). */
  awaitingAcceptance?: true;
}

export interface ContactRequestView {
  id: string;
  fromNode: string;
  fromAddress?: string;
  at: string;
  /** A contact request over an existing connection (FR-MSG-008 AC-10); absent for an address request. */
  kind?: 'offer';
  /** My MCP remote link to that node must be removed before the request can be accepted. */
  mcpLink?: true;
}

/** FR-MSG-008 AC-10 (D-008): the peer tool that asks a participant to be my contact over a connection that already exists; no key. */
export const MESSENGER_CONTACT_REQUEST_TOOL = 'buildergate.messenger.peer.contactRequest';
/** FR-MSG-008 AC-10: the receiver declines a waiting contact request, over its link to the sender. */
export const MESSENGER_CONTACT_REQUEST_ANSWER_TOOL = 'buildergate.messenger.peer.contactRequestAnswer';
/** FR-MSG-008 AC-10: the receiver, having accepted, asks the sender for the contact key over the same connection. */
export const MESSENGER_CONTACT_KEY_TOOL = 'buildergate.messenger.peer.contactKey';

/** How an admitted inbound hello authenticated: through which listener, and with a messenger key bound to that node or not. */
export interface PeerHello {
  listener: 'mcp' | 'lan';
  messengerKey: boolean;
  /** FR-MSG-008 AC-10 (FND-601): the messenger key was a contact key bound to the node, not a room key. */
  contactKey?: boolean;
}

export type NetResult = { ok: boolean; code?: string } & Record<string, unknown>;

/** One HTTPS request to another server's MCP listener. status 0 means it could not be reached. */
export type ContactHttp = (request: { method: 'GET' | 'POST'; url: string; body?: unknown; headers?: Record<string, string> }) => Promise<{
  status: number;
  body: unknown;
  /** SHA-256 of the certificate the remote presented, lower-case hex; '' without TLS. */
  fingerprint: string;
}>;

/** An unauthenticated request to /mcp/contact-request, transport-neutral. */
export interface ContactRequestCall {
  method: string;
  path: string;
  query: Record<string, string>;
  body: unknown;
  remoteAddress: string;
  /** The value of CONTACT_PROOF_HEADER (contactExchange.ts), when the request carries one. */
  proof?: string;
}

export interface MessengerNetDeps {
  keys: MessengerKeys & { contactNodes(): string[] };
  peers: {
    nodeName(): string;
    list(): PeerStatus[];
    dropPeer(name: string): void;
    call(input: { peer: string; tool: string; arguments: Record<string, unknown>; scopes: string[] }): Promise<Record<string, unknown>>;
  };
  peerSettings: {
    get(): PeerLinkSettings;
    update(patch: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  /** FR-MSG-014: the dedicated LAN listener (lanListener.ts createLanReceiver). */
  lan: {
    status(): LanStatus;
    set(input: LanSetInput): Promise<LanSetResult>;
  };
  /** SHA-256 hex of the server certificate the LAN listener uses; '' when there is none. */
  certificateFingerprint(): string;
  lanAddresses?: () => string[];
  http: ContactHttp;
  /** Provided by the rooms side: turns a bgi1 payload into an invitation. */
  redeemInvite?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  notify?: (reason: string) => void;
  dataPath?: string;
  now?: () => number;
  random?: () => string;
}

export interface MessengerNet {
  contactsView(): Contact[];
  requestsView(): ContactRequestView[];
  connectInfo(): { urls: string[]; fp: string };
  ensureRoomLink(input: { hostNode: string; urls: string[]; fp: string; token: string }): Promise<NetResult>;
  dropRoomLink(hostNode: string): Promise<NetResult>;
  isContact(node: string): boolean;
  /** FR-MSG-020 AC-5: nodes holding a contact key I issued, and my contact-kind links; never room-key or MCP remote links, nor a name whose connection here came with the fixed MCP key. */
  contactScope(): string[];
  renameMe(name: string): Promise<NetResult>;
  /** FR-MCP-020 AC-6: what renameMe would refuse for `name`, for the remote links tab of the MCP settings; null when it may be used. */
  nodeNameRefusal(name: string): ContactNameCode | 'NAME_HAS_CONTACTS' | null;
  /** LAN_OFF when receiving is off: a code without addresses could not be used. */
  connectionCode(): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' };
  /** FR-MSG-018 AC-4, AC-5: a connection code made right before connecting, single-use and good for the 20-second connect timeout. */
  relayCode(): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' };
  /** FR-MSG-018: I agreed to have that node as a contact (its Add to contacts click or acceptance card), compared without case. */
  consentsTo(node: string): boolean;
  /** FR-MSG-018 AC-14: contacts the user removed, until the user consents to that node again. */
  removedContacts(): string[];
  /** FR-MSG-018 AC-7: why my link to that node does not connect (LAN_ADDRESS_DENIED, TLS_FINGERPRINT_CHANGED, ...), when known. */
  linkFailure(node: string): string | undefined;
  /** FR-MSG-018 AC-7: removes my contact link to that node when it never connected; CONTACT_CONNECTED when it is up. */
  withdrawContactLink(node: string): Promise<NetResult>;
  /** With `expectName` (FR-MSG-018 AC-4: a relayed code), only a contact code that names that node is redeemed. */
  redeemCode(code: string, expectName?: string): Promise<NetResult>;
  addContactByAddress(input: { name: string; address: string }): Promise<NetResult>;
  removeContact(name: string): Promise<NetResult>;
  /** A contact request that meets my MCP remote link answers MCP_LINK_FIRST: the user removes that link first (FR-MSG-008 AC-10). */
  acceptRequest(id: string): Promise<NetResult>;
  declineRequest(id: string): Promise<NetResult>;
  /** A room participant added as a contact: records my consent, and sends a contact request over its inbound connection. */
  addParticipantContact(node: string): Promise<NetResult>;
  /** The MESSENGER_CONTACT_REQUEST_TOOL call of `fromNode`, which arrived over my link to it. */
  receiveContactRequest(fromNode: string, args: Record<string, unknown>): Promise<NetResult>;
  /** The MESSENGER_CONTACT_REQUEST_ANSWER_TOOL call of `fromNode`, which arrived over its connection to me. */
  receiveContactRequestAnswer(fromNode: string, args: Record<string, unknown>): Promise<NetResult>;
  /** The MESSENGER_CONTACT_KEY_TOOL call of `fromNode`, which arrived over its connection to me. */
  receiveContactKeyRequest(fromNode: string, args: Record<string, unknown>): Promise<NetResult>;
  onPeerRefused(info: PeerRefusal): void;
  /** The inbound connection of `node` was admitted: through which listener, and with a messenger key bound to it or not (FR-MSG-008 AC-10, AC-11, AC-17). */
  notePeerHello(node: string, hello: PeerHello): void;
  /** A connection went down; for an inbound one, how it authenticated no longer holds (FR-MSG-008 AC-17). */
  onPeerDisconnected(info: { name: string; direction: 'outbound' | 'inbound' }): void;
  /** A connection code for that contact only, which replaces its key when first used (FR-MSG-008 AC-17). */
  reconnectCode(name: string): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' | 'CONTACT_NOT_FOUND' };
  lan(): Promise<{ ok: true } & LanStatus>;
  setLan(input: LanSetInput): Promise<NetResult>;
  handleContactRequest(call: ContactRequestCall): Promise<{ status: number; body: Record<string, unknown> }>;
  onPeerConnected(info: { name: string; direction: 'outbound' | 'inbound'; remoteNode: string }): void;
  tick(): Promise<void>;
  start(): void;
  stop(): void;
  whenIdle(): Promise<void>;
  setInviteRedeemer(redeem: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>): void;
}

/** FR-MSG-008 AC-10 (FND-811, FND-812): the accept ended because its card was removed or declined meanwhile. */
const acceptCancelled = (): NetResult => ({ ok: false, code: 'REQUEST_NOT_FOUND' });

/** The code a refusing answer from another server gives, REQUEST_REFUSED when it names none. */
const refusalCode = (answer: Record<string, unknown>): string => (typeof answer.code === 'string' ? answer.code : 'REQUEST_REFUSED');

export const DEFAULT_MESSENGER_CONTACTS_PATH = './data/messenger/contacts.json';
export const CONTACT_POLL_MS = 5_000;
export const CONTACT_REQUEST_TTL_MS = 24 * 3_600_000;
export const MAX_PENDING_CONTACT_REQUESTS = 20;
/** Review M2: one address cannot fill the waiting list. */
export const MAX_PENDING_PER_ADDRESS = 3;
/** How long a link may stay down before it tries the next address of its code. */
export const ADDRESS_ROTATE_AFTER_MS = 15_000;
/** How often lastSeen of a contact that stays connected is written again. */
export const LAST_SEEN_REFRESH_MS = 60_000;
/** FR-MSG-014: the default LAN listener port (MCP port 3333 + 1), used when an address has none. */
const DEFAULT_LAN_PORT = 3334;
const CONTACT_REQUEST_PATH = '/mcp/contact-request';
const SECRET_MIN = 8;
const SECRET_MAX = 256;
const NAME_MAX = 32;

export type ContactNameCode = 'NAME_EMPTY' | 'NAME_TOO_LONG' | 'NAME_HAS_SPACE' | 'NAME_INVALID_CHAR' | 'NAME_IS_SELF' | 'NAME_TAKEN';

/** FR-MSG-008 AC-1: null when the name may be used. `taken` compares without case. */
export function checkContactName(name: string, context: { myName: string; taken: readonly string[] }): ContactNameCode | null {
  if (name === '') return 'NAME_EMPTY';
  if (/\s/u.test(name)) return 'NAME_HAS_SPACE';
  if (!PEER_NAME_PATTERN.test(name)) return [...name].length > NAME_MAX && PEER_NAME_PATTERN.test(name.slice(0, NAME_MAX)) ? 'NAME_TOO_LONG' : 'NAME_INVALID_CHAR';
  if (sameName(name, context.myName)) return 'NAME_IS_SELF';
  if (context.taken.some((taken) => sameName(taken, name))) return 'NAME_TAKEN';
  return null;
}

export type MessengerCode = { kind: 'contact' | 'invite'; payload: Record<string, unknown> };

export function encodeMessengerCode(kind: MessengerCode['kind'], payload: Record<string, unknown>): string {
  return `${kind === 'contact' ? 'bgc1' : 'bgi1'}.${Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url')}`;
}

export function decodeMessengerCode(code: string): MessengerCode | null {
  const match = /^(bgc1|bgi1)\.([A-Za-z0-9_-]+)$/u.exec(code.trim());
  if (!match) return null;
  const payload = parseRecord(Buffer.from(match[2]!, 'base64url').toString('utf8'));
  if (!payload || payload.v !== 1) return null;
  return { kind: match[1] === 'bgc1' ? 'contact' : 'invite', payload };
}

/** Each IPv4 address of this host that another PC could reach, LAN ranges first. */
export function listLanAddresses(): string[] {
  const addresses = Object.values(os.networkInterfaces())
    .flatMap((entries) => entries ?? [])
    .filter((entry) => entry.family === 'IPv4' && !entry.internal)
    .map((entry) => entry.address);
  const rank = (address: string) => (address.startsWith('192.168.') ? 0 : address.startsWith('10.') ? 1 : address.startsWith('172.') ? 2 : 3);
  return [...new Set(addresses)].sort((a, b) => rank(a) - rank(b));
}

interface OutgoingRequest {
  id: string;
  name: string;
  address: string;
  /** SEC-MSG-003 AC-1: made with the key exchange; proves my polls and opens the contact key. */
  exchangeKey?: string;
  /** SEC-MSG-003 AC-2: the turn of my last poll. */
  lastTurn?: number;
  /** What an older server knows this request by, instead of exchangeKey (SEC-MSG-003 AC-3). */
  secret?: string;
  fp: string;
  /** FR-MSG-008 AC-7: the protocol the other side answered on; a request saved before it is https. */
  scheme?: LanProtocol;
  startedAt: number;
  error?: string;
}

interface IncomingRequest {
  id: string;
  fromNode: string;
  fromAddress?: string;
  /** SEC-MSG-003 AC-1: made with the key exchange; checks the polls and seals the contact key. */
  exchangeKey?: string;
  /** SEC-MSG-003 AC-2: the turn of the last poll taken. */
  lastTurn?: number;
  /** Of the secret an older server sent, instead of exchangeKey (SEC-MSG-003 AC-3). */
  secretHash?: string;
  state: 'pending' | 'accepted' | 'declined';
  at: number;
}

/** FR-MSG-008 AC-10: a contact request that came over an existing connection, waiting for my approval. It carries no key. */
interface ParticipantRequest {
  id: string;
  fromNode: string;
  urls: string[];
  fp: string;
  at: number;
}

/** FR-MSG-008 AC-10: a contact request I sent over a connection; it ends when I issue the key, it is declined, it expires, or the node connects with a contact key. */
interface SentParticipantRequest {
  /** As the connection names the node. */
  node: string;
  at: number;
}

/** FR-MSG-008 AC-10 (FND-811, FND-812): my accept of a contact request while its key call is out; removing the node or declining the card cancels it. */
interface AcceptAttempt {
  request: ParticipantRequest;
  cancelled: boolean;
}

interface Candidates {
  urls: string[];
  index: number;
}

interface ContactsFile {
  outgoing: OutgoingRequest[];
  incoming: IncomingRequest[];
  candidates: Record<string, Candidates>;
  /** Lower-cased name -> epoch ms the link was last seen up. */
  lastSeen: Record<string, number>;
  participantRequests: ParticipantRequest[];
  /** Lower-cased nodes I agreed to have as contacts (FR-MSG-008 AC-10). */
  consents: string[];
  /** Contact requests I sent whose key the receiver has not connected with yet (FR-MSG-008 AC-10). */
  participantRequestsSent: SentParticipantRequest[];
  /** FR-MSG-018 AC-14: contacts the user removed, as named then; a later consent to that node clears it. */
  removed: string[];
}

export function createMessengerNet(deps: MessengerNetDeps): MessengerNet {
  const now = deps.now ?? Date.now;
  const random = deps.random ?? (() => randomBytes(24).toString('base64url'));
  const notify = deps.notify ?? (() => {});
  const lanAddresses = deps.lanAddresses ?? listLanAddresses;
  let redeemInvite = deps.redeemInvite;
  const dataPath = path.resolve(deps.dataPath ?? DEFAULT_MESSENGER_CONTACTS_PATH);
  const state = loadContactsFile(dataPath);
  /** When each link last started trying its current address (in memory). */
  const tryingSince = new Map<string, number>();
  /** FR-MSG-018 AC-7: lower-cased name -> the room link a relayed contact code replaced, given back if that link is withdrawn (in memory). */
  const replacedRoomLinks = new Map<string, PeerLinkEntry>();
  /** Lower-cased link name -> the kind of the link that last refused it PEER_NAME_IN_USE (FR-MSG-008 AC-14). */
  const refusals = new Map<string, PeerRefusal['refusingKind']>();
  /** Node (exact name, as the peer link names its connection) -> how its admitted inbound connection authenticated (FR-MSG-008 AC-10, AC-11, AC-17). */
  const hellos = new Map<string, PeerHello>();
  /** Lower-cased node -> the contact key issued to it for a contact request, returned again when asked again (FR-MSG-008 AC-10). */
  const issuedKeys = new Map<string, string>();
  /**
   * Lower-cased node -> the contact key issued for my request to it that it has not connected with yet (FR-MSG-008 AC-10,
   * FND-811, FND-812): the one key the receiver's decline may still take back.
   */
  const unusedRequestKeys = new Map<string, string>();
  /** Lower-cased node -> my accept of its contact request whose key call is out (FND-811, FND-812; one at a time, R-811). */
  const acceptAttempts = new Map<string, AcceptAttempt>();
  let saving: Promise<void> = Promise.resolve();
  let linkChain: Promise<unknown> = Promise.resolve();
  /** FR-MSG-008 AC-10 (FND-802): consented accepts running off the chain while their key call is out; whenIdle waits for them. */
  const backgroundAccepts = new Set<Promise<void>>();
  let timer: NodeJS.Timeout | undefined;
  let ticking = false;

  const save = () => {
    const body = JSON.stringify({ version: 1, ...state }, null, 2);
    saving = saving
      .then(() => publishStoreAtomically(dataPath, body, { writeBackup: false, ensureDirectory: true }))
      .catch((error: unknown) => console.warn('[Messenger] contacts save failed:', error instanceof Error ? error.message : String(error)));
  };

  /** Link changes run one after another, each on the settings the one before left. */
  const serially = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = linkChain.then(fn);
    linkChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const myName = () => deps.peers.nodeName();
  const links = () => deps.peerSettings.get().links;
  const contactLinks = () => links().filter((link) => link.kind !== 'room');
  const findLink = (name: string) => links().find((link) => sameName(link.name, name));
  const statusOf = (name: string, direction: PeerStatus['direction']) =>
    deps.peers.list().find((peer) => peer.direction === direction && sameName(peer.name, name));

  const saveLinks = async (next: PeerLinkEntry[]): Promise<NetResult> => {
    const result = await deps.peerSettings.update({ links: next });
    return result.ok === false ? { ok: false, code: 'LINK_SAVE_FAILED', fieldErrors: result.fieldErrors } : { ok: true };
  };

  // FR-MSG-008 AC-8: a room link's name stays free; adding that person as a contact converts the link.
  /**
   * @req SEC-MSG-003 AC-6: a code or an invitation used again. A link has its token, or the key that followed it, so that link is
   * switched on and otherwise stays as it is: whoever read the token could write other addresses beside it. Undefined for a new token.
   */
  const reuseLinkOf = async (token: string): Promise<{ link: PeerLinkEntry; saved: NetResult } | undefined> => {
    const link = links().find((entry) => entry.accessKey === token || entry.replacedKeyHashes?.includes(replacedKeyHash(token)));
    if (!link) return undefined;
    return { link, saved: link.enabled ? { ok: true } : await saveLinks(links().map((entry) => (entry === link ? { ...link, enabled: true } : entry))) };
  };

  /** FR-MSG-008 AC-8 (M1): host:port a link reaches -- its own address and the other addresses of its code. */
  const serverAddresses = (link: PeerLinkEntry): string[] =>
    [link.url, ...(state.candidates[link.name]?.urls ?? [])].map(addressOfUrl).filter((address): address is string => address !== undefined);

  /**
   * FR-MSG-008 AC-8 (M1): whether `link` reaches the server described by `other`: the same pinned
   * certificate, or a shared host:port (a bare host, as a request's source address, matches its host).
   */
  const reaches = (link: PeerLinkEntry, other: { addresses: string[]; fp?: string }) => {
    if (other.fp && link.tlsFingerprintSha256 === other.fp) return true;
    const mine = serverAddresses(link);
    return other.addresses.some((address) => mine.some((own) => own === address || hostOf(own) === address));
  };

  /** FR-MSG-008 AC-8 (M1): a room link named `name` that goes to another server than `other`. */
  const roomLinkElsewhere = (name: string, other: { addresses: string[]; fp?: string }) => {
    const link = findLink(name);
    return link?.kind === 'room' && !reaches(link, other);
  };

  const takenNames = () => [
    ...contactLinks().map((link) => link.name),
    ...deps.keys.contactNodes(),
    ...state.outgoing.map((request) => request.name),
  ];

  const setCandidates = (name: string, urls: string[]) => {
    for (const key of Object.keys(state.candidates)) if (sameName(key, name)) delete state.candidates[key];
    if (urls.length > 1) state.candidates[name] = { urls, index: 0 };
    tryingSince.set(name, now());
    save();
  };

  // -------------------------------------------------------------------------------------------
  // Last seen

  const markSeen = (name: string) => {
    state.lastSeen[name.toLowerCase()] = now();
    save();
  };

  const seenOf = (name: string): { lastSeen: string } | Record<string, never> => {
    const at = state.lastSeen[name.toLowerCase()];
    return at === undefined ? {} : { lastSeen: new Date(at).toISOString() };
  };

  const refreshSeen = () => {
    for (const peer of deps.peers.list()) {
      if (peer.state !== 'connected') continue;
      const at = state.lastSeen[peer.name.toLowerCase()];
      if (at === undefined || now() - at >= LAST_SEEN_REFRESH_MS) markSeen(peer.name);
    }
  };

  const moveSeen = (from: string, to: string) => {
    const at = state.lastSeen[from.toLowerCase()];
    delete state.lastSeen[from.toLowerCase()];
    if (at !== undefined) state.lastSeen[to.toLowerCase()] = at;
  };

  // -------------------------------------------------------------------------------------------
  // Views

  const linkContact = (link: PeerLinkEntry): Contact => {
    const status = statusOf(link.name, 'outbound');
    const error = linkError(link.name, status?.lastError);
    return {
      name: link.name,
      state: status?.state === 'connected' ? 'connected' : 'disconnected',
      address: addressOfUrl(link.url),
      ...seenOf(link.name),
      ...(error ? { error } : {}),
      ...(status?.keyInClear ? { keyInClear: true } : {}),
    };
  };

  // @req FR-MSG-008 AC-14, FR-MSG-008 AC-16, FR-MSG-008 AC-21
  const linkError = (name: string, lastError: string | undefined): string | undefined => {
    if (lastError === 'PEER_TLS_FINGERPRINT_MISMATCH') return 'TLS_FINGERPRINT_CHANGED';
    if (lastError === 'LAN_ADDRESS_DENIED') return 'LAN_ADDRESS_DENIED';
    // A timeout stays PC off with its last-seen time: it is how a PC that is off mostly fails.
    if (lastError === 'PEER_AUTH_FAILED') return findLink(name)?.kind === 'contact' ? 'PEER_AUTH_FAILED' : 'LINK_AUTH_FAILED';
    if (lastError === 'ECONNREFUSED') return 'CONNECTION_REFUSED';
    // @req SEC-MSG-003 AC-4
    if (lastError === 'PEER_KEY_PROOF_REQUIRED') return 'KEY_PROOF_REQUIRED';
    // @req SEC-MSG-003 AC-6
    if (lastError === 'PEER_KEY_NOT_SAVED') return 'PEER_KEY_NOT_SAVED';
    return lastError === 'PEER_NAME_IN_USE' && refusals.get(name.toLowerCase()) === 'none' ? 'PEER_HAS_MCP_LINK' : undefined;
  };

  // @req FR-MSG-008 AC-17
  const portNote = (name: string): { viaMcpPort: true } | Record<string, never> => {
    const hello = hellos.get(name);
    return hello?.listener === 'mcp' && hello.messengerKey ? { viaMcpPort: true } : {};
  };

  // @req SEC-MSG-003 AC-3
  const issuedKeyNote = (name: string): { keyInClear: true } | Record<string, never> => {
    // My own room link to that contact, or its connection to me.
    const inClear = findLink(name)?.kind === 'room' && statusOf(name, 'outbound')?.keyInClear
      || hellos.get(name)?.messengerKey && statusOf(name, 'inbound')?.keyInClear;
    return inClear ? { keyInClear: true } : {};
  };

  const contactsView = (): Contact[] => {
    const view: Contact[] = contactLinks().map(linkContact);
    const listed = (name: string) => view.some((contact) => sameName(contact.name, name));
    for (const node of deps.keys.contactNodes()) {
      if (listed(node)) continue;
      // FR-MSG-008 AC-8: a contact I also hold a room link to is reached over that link (an outbound peer).
      const connected = deps.peers.list().some((peer) => sameName(peer.name, node) && peer.state === 'connected');
      // FR-MSG-008 AC-14: a room link to that contact is a messenger link too.
      const error = linkError(node, statusOf(node, 'outbound')?.lastError);
      view.push({ name: node, state: connected ? 'connected' : 'disconnected', ...seenOf(node), ...(error ? { error } : {}), ...portNote(node), ...issuedKeyNote(node) });
    }
    for (const request of state.outgoing) {
      if (listed(request.name)) continue;
      view.push({ name: request.name, state: 'requested', address: request.address, ...(request.error ? { error: request.error } : {}) });
    }
    for (const request of pendingIncoming()) {
      if (!listed(request.fromNode)) view.push({ name: request.fromNode, state: 'pending-in' });
    }
    for (const request of state.participantRequests) {
      if (!listed(request.fromNode)) view.push({ name: request.fromNode, state: 'pending-in' });
    }
    // FR-MSG-008 AC-10: a contact request I sent waits for the other side to accept.
    for (const sent of state.participantRequestsSent) {
      if (!listed(sent.node)) view.push({ name: sent.node, state: 'requested', awaitingAcceptance: true });
    }
    return view;
  };

  const pendingIncoming = () => state.incoming.filter((request) => request.state === 'pending');

  const requestsView = (): ContactRequestView[] => [
    ...pendingIncoming().map((request) => ({
      id: request.id,
      fromNode: request.fromNode,
      ...(request.fromAddress ? { fromAddress: request.fromAddress } : {}),
      at: new Date(request.at).toISOString(),
    })),
    ...state.participantRequests.map((request): ContactRequestView => ({
      id: request.id,
      fromNode: request.fromNode,
      at: new Date(request.at).toISOString(),
      kind: 'offer',
      ...(isMcpLink(request.fromNode) ? { mcpLink: true } : {}),
    })),
  ];

  const connectInfo = () => {
    const { receiving, port, protocol } = deps.lan.status();
    // FR-MSG-008 AC-4, FR-MSG-009 AC-1: the certificate hash only means something over https.
    const scheme = protocol === 'https' ? 'wss' : 'ws';
    const urls = receiving ? lanAddresses().map((address) => `${scheme}://${address}:${port}/mcp/peer`) : [];
    return { urls, fp: protocol === 'https' ? deps.certificateFingerprint() : '' };
  };

  const isContact = (node: string) =>
    contactLinks().some((link) => sameName(link.name, node)) || deps.keys.allowedRooms(node) === 'all';

  // @req FR-MSG-020 AC-5
  const contactScope = () => {
    const nodes = [...deps.keys.contactNodes(), ...links().filter((link) => link.kind === 'contact').map((link) => link.name)];
    // A fixed MCP key may claim any name, a contact's too: while such a connection lasts, calls under that name are not the contact's.
    const unique = [...new Map(nodes.map((node) => [node.toLowerCase(), node])).values()];
    return unique.filter((node) => !connectedWithMcpKey(node));
  };

  /** FR-MSG-020 AC-5: a connected inbound connection of that name, in any case, came with the fixed MCP key. */
  const connectedWithMcpKey = (node: string) => deps.peers.list()
    .some((peer) => peer.direction === 'inbound' && peer.state === 'connected' && sameName(peer.name, node) && inboundCameWithMcpKey(peer) === true);

  /** The node name a contact key from me is bound to, pending (offered, not used yet) or active; undefined without one. */
  const contactKeyHolder = (node: string) => deps.keys.contactNodes().find((holder) => sameName(holder, node));
  const holdsContactKey = (node: string) => contactKeyHolder(node) !== undefined;

  /** The connected inbound connection of exactly that name: a fixed MCP key may claim any name, even one differing in case. */
  const connectedInbound = (node: string) =>
    deps.peers.list().find((peer) => peer.direction === 'inbound' && peer.name === node && peer.state === 'connected');

  /** A link without a messenger kind: one set up in the MCP settings with the fixed key. */
  const isMcpLink = (name: string) => {
    const link = findLink(name);
    return link !== undefined && link.kind === undefined;
  };

  // -------------------------------------------------------------------------------------------
  // Me, codes

  // @req FR-MSG-008 AC-1 AC-2, FR-MCP-020 AC-6
  const nodeNameRefusal = (name: string): ContactNameCode | 'NAME_HAS_CONTACTS' | null => {
    const code = checkContactName(name, { myName: '', taken: takenNames() });
    if (code) return code;
    // FR-MSG-008 AC-2 (review H4): contacts and room hosts bind the keys they gave me to my name; a new name would lock me out.
    // An MCP remote link (no messenger kind) uses the fixed MCP key, which is not bound to my name (FR-MCP-020 AC-6).
    const messengerLinks = links().filter((link) => link.kind !== undefined);
    return messengerLinks.length > 0 || deps.keys.contactNodes().length > 0 ? 'NAME_HAS_CONTACTS' : null;
  };

  const renameMe = async (name: string): Promise<NetResult> => {
    if (name === myName()) return { ok: true, name };
    const code = nodeNameRefusal(name);
    if (code) return { ok: false, code };
    const result = await deps.peerSettings.update({ nodeName: name });
    if (result.ok === false) return { ok: false, code: 'NAME_INVALID_CHAR', fieldErrors: result.fieldErrors };
    notify('me-renamed');
    return { ok: true, name };
  };

  /** A bgc1 code with my addresses; for `node`, its token is a re-pairing token bound to that node; `ttlMs` shortens its life. */
  const makeContactCode = (node?: string, ttlMs?: number): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' } => {
    const { urls, fp } = connectInfo();
    if (urls.length === 0) return { ok: false, code: 'LAN_OFF' };
    const { token, expiresAt } = deps.keys.issuePairingToken({ node, ttlMs });
    // SEC-MSG-003 AC-1: proof: 1 says this server never needs the token itself; an older one does not say so.
    return { ok: true as const, code: encodeMessengerCode('contact', { name: myName(), urls, fp, token, proof: 1 }), expiresAt };
  };

  const connectionCode: MessengerNet['connectionCode'] = () => makeContactCode();

  // @req FR-MSG-018 AC-4 AC-5
  const relayCode: MessengerNet['relayCode'] = () => makeContactCode(undefined, JOIN_CONTACT_TIMEOUT_MS);

  // @req FR-MSG-008 AC-17
  const reconnectCode: MessengerNet['reconnectCode'] = (name) => {
    const node = contactKeyHolder(name);
    return node === undefined ? { ok: false, code: 'CONTACT_NOT_FOUND' } : makeContactCode(node);
  };

  // @req FR-MSG-008 AC-10 AC-17
  const notePeerHello: MessengerNet['notePeerHello'] = (node, hello) => {
    hellos.set(node, { ...hello });
    // FND-811: the key issued for my request is in use now; a decline no longer takes it back.
    if (hello.contactKey === true) unusedRequestKeys.delete(node.toLowerCase());
    // FR-MSG-008 AC-10 (FND-612): a node that connects with a contact key, issued or paired, is my contact; a request to it is done.
    if (hello.contactKey === true && awaitsAcceptance(node)) {
      endAwaiting(node);
      notify('contact-added');
    }
  };

  // @req FR-MSG-008 AC-17
  const onPeerDisconnected: MessengerNet['onPeerDisconnected'] = ({ name, direction }) => {
    if (direction === 'inbound') hellos.delete(name);
  };

  /**
   * FR-MSG-008 AC-10, AC-11: whether that admitted inbound connection is an MCP remote link (it came with the fixed MCP key)
   * rather than a messenger link (a messenger key bound to the node); undefined when no hello was recorded for it.
   */
  const inboundCameWithMcpKey = (inbound: PeerStatus): boolean | undefined => {
    const hello = hellos.get(inbound.name);
    return hello === undefined ? undefined : !hello.messengerKey;
  };

  /** FR-MSG-008 AC-11: the connected inbound connection of that name came with the fixed MCP key, not a messenger key. */
  const inboundIsMcpLink = (name: string) => {
    const inbound = statusOf(name, 'inbound');
    if (inbound?.state !== 'connected') return false;
    // Without a recorded hello, the keys held for that node are the only evidence.
    return inboundCameWithMcpKey(inbound) ?? deps.keys.allowedRooms(name) === 'none';
  };

  const redeemContactCode = (payload: Record<string, unknown>, relayed = false) => serially(async (): Promise<NetResult> => {
    const name = payload.name;
    const urls = Array.isArray(payload.urls) ? payload.urls.filter((url): url is string => typeof url === 'string' && isAllowedPeerUrl(url)) : [];
    const token = payload.token;
    if (typeof name !== 'string' || !PEER_NAME_PATTERN.test(name) || urls.length === 0 || typeof token !== 'string' || token === '') {
      return { ok: false, code: 'CODE_INVALID' };
    }
    if (sameName(name, myName())) return { ok: false, code: 'NAME_IS_SELF' };
    // FR-MSG-008 AC-11: a messenger link connected inbound does not stop the dial (AC-12 settles the pair); an MCP remote link does.
    if (inboundIsMcpLink(name)) return { ok: false, code: 'PEER_HAS_MCP_LINK' };
    const reused = await reuseLinkOf(token);
    if (reused) return reused.saved.ok ? { ok: true, kind: 'contact', contact: linkContact(reused.link) } : reused.saved;
    const fingerprint = typeof payload.fp === 'string' ? normalizeFingerprint(payload.fp) : undefined;
    const codeAddresses = urls.map(addressOfUrl).filter((address): address is string => address !== undefined);
    if (roomLinkElsewhere(name, { addresses: codeAddresses, fp: fingerprint })) return { ok: false, code: 'NAME_TAKEN' };
    // FR-MSG-008 AC-8: an explicit kind, so a room link of the same name it replaces does not pass on 'room'.
    const link: PeerLinkEntry = {
      name,
      url: urls[0]!,
      accessKey: token,
      enabled: true,
      kind: 'contact',
      ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
      ...(payload.proof === 1 ? { requiresKeyProof: true } : {}),
    };
    const replaced = findLink(name);
    const saved = await saveLinks([...links().filter((entry) => !sameName(entry.name, name)), link]);
    if (!saved.ok) return saved;
    // FR-MSG-018 AC-7: a relayed code that does not connect is withdrawn; the room link it replaced then comes back.
    if (relayed && replaced?.kind === 'room') replacedRoomLinks.set(name.toLowerCase(), replaced);
    else replacedRoomLinks.delete(name.toLowerCase());
    state.outgoing = state.outgoing.filter((request) => !sameName(request.name, name));
    unmarkRemoved(name);
    setCandidates(name, urls);
    notify('contact-added');
    return { ok: true, kind: 'contact', contact: linkContact(link) };
  });

  const redeemCode = async (code: string, expectName?: string): Promise<NetResult> => {
    const decoded = decodeMessengerCode(code);
    if (!decoded) return { ok: false, code: 'CODE_INVALID' };
    // @req FR-MSG-018 AC-4
    // A participant passes on its own code only: one naming another node, or an invitation, is refused.
    if (expectName !== undefined && (decoded.kind !== 'contact' || typeof decoded.payload.name !== 'string' || !sameName(decoded.payload.name, expectName))) {
      return { ok: false, code: 'CODE_INVALID' };
    }
    if (decoded.kind === 'contact') return redeemContactCode(decoded.payload, expectName !== undefined);
    if (!redeemInvite) return { ok: false, code: 'INVITE_UNSUPPORTED' };
    return { ok: true, ...(await redeemInvite(decoded.payload)) } as NetResult;
  };

  // -------------------------------------------------------------------------------------------
  // Add by address (requester side)

  const addContactByAddress = async (input: { name: string; address: string }): Promise<NetResult> => {
    const code = checkContactName(input.name, { myName: myName(), taken: takenNames() });
    if (code) return { ok: false, code };
    const parsed = parseAddress(input.address);
    if (!parsed) return { ok: false, code: 'ADDRESS_INVALID' };
    const { address } = parsed;
    if (roomLinkElsewhere(input.name, { addresses: [address] })) return { ok: false, code: 'NAME_TAKEN' };
    // FR-MSG-008 AC-7: a written scheme is the only one tried; otherwise http first, then https.
    let scheme: LanProtocol = parsed.scheme ?? 'http';
    const fromNode = myName();
    const post = (fields: Record<string, unknown>) =>
      deps.http({ method: 'POST', url: `${scheme}://${address}${CONTACT_REQUEST_PATH}`, body: { fromNode, ...fields } });
    // @req SEC-MSG-003 AC-1: only public keys are exchanged, so the https try may repeat the http one.
    const exchange = startContactExchange();
    let answer = await post({ kx: exchange.publicKey });
    if (answer.status === 0 && parsed.scheme === undefined) {
      scheme = 'https';
      answer = await post({ kx: exchange.publicKey });
    }
    // @req SEC-MSG-003 AC-3: an older server asks for a secret; a new one marks its refusal with kx.
    const secret = answer.status === 400 && asRecord(answer.body).kx === undefined ? random() : undefined;
    if (secret !== undefined) answer = await post({ secret });
    if (answer.status === 0) return { ok: false, code: 'ADDRESS_UNREACHABLE' };
    const body = asRecord(answer.body);
    const exchangeKey = secret === undefined && typeof body.id === 'string' ? exchange.finish(body.kx, { id: body.id, fromNode }) : undefined;
    if (answer.status !== 200 || body.ok !== true || typeof body.id !== 'string' || (secret ?? exchangeKey) === undefined) {
      return { ok: false, code: refusalCode(body) };
    }
    state.outgoing.push({ id: body.id, name: input.name, address, ...(exchangeKey ? { exchangeKey } : { secret }), fp: answer.fingerprint, scheme, startedAt: now() });
    save();
    notify('request-sent');
    return { ok: true, contact: { name: input.name, state: 'requested', address } };
  };

  const dropOutgoing = (request: OutgoingRequest, reason: string) => {
    state.outgoing = state.outgoing.filter((entry) => entry !== request);
    save();
    notify(reason);
  };

  // @req SEC-MSG-003 AC-1
  /** How a poll shows it is mine: a proof in a header, or the secret in the address, the only place an older server reads it. */
  const pollOf = (request: OutgoingRequest, url: string): { url: string; headers?: Record<string, string> } => {
    if (request.exchangeKey === undefined) return { url: `${url}?secret=${encodeURIComponent(request.secret ?? '')}` };
    request.lastTurn = Math.max(now(), (request.lastTurn ?? 0) + 1);
    return { url, headers: { [CONTACT_PROOF_HEADER]: pollProof(request.exchangeKey, request.id, request.lastTurn) } };
  };

  const pollOutgoing = async (request: OutgoingRequest) => {
    if (now() - request.startedAt > CONTACT_REQUEST_TTL_MS) {
      dropOutgoing(request, 'request-expired');
      return;
    }
    if (request.error) return;
    const scheme = request.scheme ?? 'https';
    const url = `${scheme}://${request.address}${CONTACT_REQUEST_PATH}/${encodeURIComponent(request.id)}`;
    const answer = await deps.http({ method: 'GET', ...pollOf(request, url) });
    if (answer.status === 0) return;
    if (scheme === 'https' && answer.fingerprint !== request.fp) {
      request.error = 'TLS_FINGERPRINT_CHANGED';
      save();
      notify('request-failed');
      return;
    }
    const body = asRecord(answer.body);
    if (answer.status === 404) {
      dropOutgoing(request, 'request-gone');
      return;
    }
    if (body.state === 'declined') {
      dropOutgoing(request, 'request-declined');
      return;
    }
    if (body.state !== 'accepted') return;
    const key = request.exchangeKey === undefined ? body.key : openContactKey(request.exchangeKey, request.id, body.sealedKey);
    if (typeof key !== 'string') return;
    const saved = await serially(async () => {
      const fingerprint = scheme === 'https' ? normalizeFingerprint(request.fp) : undefined;
      // FR-MSG-008 AC-8 (P4): a link is named by the remote's own name, so its hello finds the link;
      // the typed name stays when that name is someone else's (H1) or a room link to another server.
      const remoteName = typeof body.name === 'string' && PEER_NAME_PATTERN.test(body.name) && !sameName(body.name, myName()) ? body.name : request.name;
      const takenByOthers = takenNames().filter((taken) => !sameName(taken, request.name));
      const remoteFree = !takenByOthers.some((taken) => sameName(taken, remoteName))
        && !roomLinkElsewhere(remoteName, { addresses: [request.address], fp: fingerprint });
      const name = remoteFree ? remoteName : request.name;
      const link: PeerLinkEntry = {
        name,
        url: `${scheme === 'https' ? 'wss' : 'ws'}://${request.address}/mcp/peer`,
        accessKey: key,
        enabled: true,
        kind: 'contact',
        ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
        ...(request.exchangeKey === undefined ? {} : { requiresKeyProof: true }),
      };
      const result = await saveLinks([...links().filter((entry) => !sameName(entry.name, name)), link]);
      if (result.ok) setCandidates(name, []);
      return result;
    });
    if (!saved.ok) {
      request.error = 'LINK_SAVE_FAILED';
      save();
      notify('request-failed');
      return;
    }
    dropOutgoing(request, 'contact-added');
  };

  /** A link that stays down past ADDRESS_ROTATE_AFTER_MS moves on to the next address of its code. */
  const rotateAddresses = () => serially(async () => {
    const next = links().map((link) => {
      const candidates = state.candidates[link.name];
      if (!candidates || candidates.urls.length < 2) return link;
      const since = tryingSince.get(link.name);
      if (since === undefined || statusOf(link.name, 'outbound')?.state === 'connected') {
        tryingSince.set(link.name, now());
        return link;
      }
      if (now() - since < ADDRESS_ROTATE_AFTER_MS) return link;
      candidates.index = (candidates.index + 1) % candidates.urls.length;
      tryingSince.set(link.name, now());
      // Without a key the link keeps the one it has when this is saved: it may be getting a new one now (SEC-MSG-003 AC-6).
      return { ...link, accessKey: '', url: candidates.urls[candidates.index]! };
    });
    if (next.every((link, index) => link === links()[index])) return;
    save();
    await saveLinks(next);
  });

  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      for (const request of [...state.outgoing]) await pollOutgoing(request);
      pruneIncoming();
      refreshSeen();
      await rotateAddresses();
    } finally {
      ticking = false;
    }
  };

  // -------------------------------------------------------------------------------------------
  // Address requests (receiving side)

  const pruneIncoming = () => {
    const kept = state.incoming.filter((request) => request.state === 'pending' || now() - request.at <= CONTACT_REQUEST_TTL_MS);
    const participants = state.participantRequests.filter((request) => now() - request.at <= CONTACT_REQUEST_TTL_MS);
    // FR-MSG-008 AC-10 (FND-611): a request I sent and nobody accepted ends with the receiver's card; no key was issued for it.
    const sent = state.participantRequestsSent.filter((request) => now() - request.at <= CONTACT_REQUEST_TTL_MS);
    if (sent.length < state.participantRequestsSent.length) notify('request-expired');
    if (kept.length === state.incoming.length && participants.length === state.participantRequests.length && sent.length === state.participantRequestsSent.length) return;
    state.incoming = kept;
    state.participantRequests = participants;
    state.participantRequestsSent = sent;
    save();
  };

  const receiveRequest = (call: ContactRequestCall) => {
    const body = asRecord(call.body);
    const fromNode = body.fromNode;
    // SEC-MSG-003 AC-3: kx tells the requester that this server knows the key exchange, so it does not try the old way.
    const invalid = { status: 400, body: { ok: false, code: 'INVALID_REQUEST', kx: true } };
    if (typeof fromNode !== 'string' || !PEER_NAME_PATTERN.test(fromNode) || sameName(fromNode, myName())) return invalid;
    const id = random();
    const exchange = joinContactExchange(body.kx, { id, fromNode });
    const secret = body.secret;
    const secretFits = typeof secret === 'string' && secret.length >= SECRET_MIN && secret.length <= SECRET_MAX;
    if (!exchange && !secretFits) return invalid;
    // Review H1/M2: a request never replaces a contact or a request that is already waiting.
    if (isContact(fromNode)) return { status: 409, body: { ok: false, code: 'NAME_TAKEN' } };
    const pending = pendingIncoming();
    if (pending.some((entry) => sameName(entry.fromNode, fromNode))) return { status: 409, body: { ok: false, code: 'REQUEST_PENDING' } };
    if (call.remoteAddress && pending.filter((entry) => entry.fromAddress === call.remoteAddress).length >= MAX_PENDING_PER_ADDRESS) {
      return { status: 429, body: { ok: false, code: 'TOO_MANY_REQUESTS' } };
    }
    const request: IncomingRequest = {
      id,
      fromNode,
      ...(call.remoteAddress ? { fromAddress: call.remoteAddress } : {}),
      ...(exchange ? { exchangeKey: exchange.root } : { secretHash: sha256(secret as string) }),
      state: 'pending',
      at: now(),
    };
    state.incoming.push(request);
    const waiting = pendingIncoming();
    if (waiting.length > MAX_PENDING_CONTACT_REQUESTS) {
      const dropped = new Set(waiting.slice(0, waiting.length - MAX_PENDING_CONTACT_REQUESTS));
      state.incoming = state.incoming.filter((entry) => !dropped.has(entry));
    }
    save();
    notify('request-received');
    return { status: 200, body: { ok: true, id: request.id, name: myName(), ...(exchange ? { kx: exchange.publicKey } : {}) } };
  };

  const answerPoll = (id: string, { proof, query: { secret } }: ContactRequestCall) => {
    const request = state.incoming.find((entry) => entry.id === id);
    const notFound = { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
    if (!request) return notFound;
    if (request.exchangeKey !== undefined) {
      const turn = pollTurn(request.exchangeKey, id, proof);
      if (turn === undefined) return notFound;
      // @req SEC-MSG-003 AC-2: a poll that was sent before is not answered again.
      if (turn <= (request.lastTurn ?? 0)) return { status: 409, body: { ok: false, code: 'STALE_POLL' } };
      request.lastTurn = turn;
    } else if (secret === undefined || !sameHash(request.secretHash ?? '', sha256(secret))) {
      return notFound;
    }
    if (request.state === 'declined') {
      state.incoming = state.incoming.filter((entry) => entry !== request);
      save();
      return { status: 200, body: { ok: true, state: 'declined', name: myName() } };
    }
    if (request.state === 'pending') return { status: 200, body: { ok: true, state: 'pending', name: myName() } };
    // Review M1: the key goes out once; the request is gone after that.
    state.incoming = state.incoming.filter((entry) => entry !== request);
    save();
    const key = deps.keys.issueContactKey(request.fromNode);
    notify('contact-added');
    const handed = request.exchangeKey === undefined ? { key } : { sealedKey: sealContactKey(request.exchangeKey, id, key) };
    return { status: 200, body: { ok: true, state: 'accepted', name: myName(), ...handed } };
  };

  const handleContactRequest = async (call: ContactRequestCall) => {
    if (call.method === 'POST' && call.path === CONTACT_REQUEST_PATH) return receiveRequest(call);
    const prefix = `${CONTACT_REQUEST_PATH}/`;
    const id = call.path.startsWith(prefix) ? decodedSegment(call.path.slice(prefix.length)) : undefined;
    if (call.method === 'GET' && id !== undefined) return answerPoll(id, call);
    return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
  };

  const decide = async (id: string, decision: 'accepted' | 'declined'): Promise<NetResult> => {
    const request = pendingIncoming().find((entry) => entry.id === id);
    if (!request) return { ok: false, code: 'REQUEST_NOT_FOUND' };
    request.state = decision;
    request.at = now();
    // FR-MSG-008 AC-10: a request I approved is my consent to that node.
    if (decision === 'accepted') giveConsent(request.fromNode);
    save();
    notify(decision === 'accepted' ? 'request-accepted' : 'request-declined');
    return { ok: true };
  };

  // -------------------------------------------------------------------------------------------
  // Removing, renaming, room links

  const removeContact = (name: string) => serially(async (): Promise<NetResult> => {
    const link = contactLinks().find((entry) => sameName(entry.name, name));
    const keyHolder = contactKeyHolder(name);
    const outgoing = state.outgoing.filter((request) => sameName(request.name, name));
    const incoming = state.incoming.filter((request) => sameName(request.fromNode, name));
    const participants = state.participantRequests.filter((request) => sameName(request.fromNode, name));
    const attempt = acceptAttempts.get(name.toLowerCase());
    if (!link && !keyHolder && outgoing.length === 0 && incoming.length === 0 && participants.length === 0 && !awaitsAcceptance(name) && !attempt) {
      return { ok: false, code: 'CONTACT_NOT_FOUND' };
    }
    if (link) {
      const saved = await saveLinks(links().filter((entry) => entry !== link));
      if (!saved.ok) return saved;
      setCandidates(link.name, []);
    }
    if (keyHolder) {
      deps.keys.revokeContact(keyHolder);
      deps.peers.dropPeer(keyHolder);
    }
    state.outgoing = state.outgoing.filter((request) => !outgoing.includes(request));
    state.incoming = state.incoming.filter((request) => !incoming.includes(request));
    state.participantRequests = state.participantRequests.filter((request) => !participants.includes(request));
    // FR-MSG-008 AC-10 (FND-811): an accept whose key call is out ends here; the key it gets is discarded (saveAcceptedLink).
    if (attempt) attempt.cancelled = true;
    // FR-MSG-008 AC-10 (FND-805): a removed card is a declined request; its sender stops waiting.
    for (const request of participants) sendDecline(request.fromNode);
    state.consents = state.consents.filter((node) => node !== name.toLowerCase());
    endAwaiting(name);
    delete state.lastSeen[name.toLowerCase()];
    // FR-MSG-018 AC-14: a person I removed is not offered again by the join contacts dialog.
    state.removed = [...state.removed.filter((removed) => !sameName(removed, name)), name];
    save();
    notify('contact-removed');
    return { ok: true };
  });

  const onPeerConnected: MessengerNet['onPeerConnected'] = ({ name, direction, remoteNode }) => {
    markSeen(name);
    refusals.delete(name.toLowerCase());
    if (direction !== 'outbound' || sameName(name, remoteNode) || !PEER_NAME_PATTERN.test(remoteNode)) return;
    void serially(async () => {
      const link = links().find((entry) => entry.name === name);
      if (!link || link.kind === 'room') return;
      // FR-MSG-008 AC-8 (H1): the remote's name never takes the name of another contact or request.
      if (sameName(remoteNode, myName()) || takenNames().some((taken) => sameName(taken, remoteNode))) return;
      // FR-MSG-008 AC-8: a room link to the same server merges into this messenger contact link (M1).
      const roomLink = links().find((entry) => sameName(entry.name, remoteNode));
      const merges = roomLink?.kind === 'room' && link.kind === 'contact'
        && reaches(roomLink, { addresses: serverAddresses(link), fp: link.tlsFingerprintSha256 });
      if (roomLink && !merges) return;
      const renamed = links()
        .filter((entry) => entry !== roomLink)
        .map((entry) => (entry === link ? { ...entry, name: remoteNode } : entry));
      const saved = await saveLinks(renamed);
      if (!saved.ok) return;
      const candidates = state.candidates[name];
      delete state.candidates[name];
      if (roomLink) delete state.candidates[roomLink.name];
      if (candidates) state.candidates[remoteNode] = candidates;
      moveSeen(name, remoteNode);
      save();
      notify('contact-renamed');
    });
  };

  // -------------------------------------------------------------------------------------------
  // One link per server pair (FR-MSG-008 AC-10, AC-12, AC-13)

  const hasConsent = (node: string) => state.consents.includes(node.toLowerCase());

  /** FR-MSG-008 AC-10: a contact request I sent is to `node`, whatever the letter case it is written in. */
  const sentTo = (sent: SentParticipantRequest, node: string) => sent.node.toLowerCase() === node.toLowerCase();

  const awaitsAcceptance = (node: string) => state.participantRequestsSent.some((sent) => sentTo(sent, node));

  /** Opens my request to `node` and returns its time. */
  const markAwaiting = (node: string): number => {
    const at = now();
    state.participantRequestsSent = [...state.participantRequestsSent.filter((sent) => !sentTo(sent, node)), { node, at }];
    save();
    return at;
  };

  const endAwaiting = (node: string) => {
    state.participantRequestsSent = state.participantRequestsSent.filter((sent) => !sentTo(sent, node));
    save();
  };

  // @req FR-MSG-008 AC-10
  // @req FR-MSG-018 AC-14
  const giveConsent = (node: string) => {
    unmarkRemoved(node);
    if (hasConsent(node)) return;
    state.consents.push(node.toLowerCase());
    save();
  };

  /** FR-MSG-018 AC-14: the user wants that person as a contact again. */
  const unmarkRemoved = (node: string) => {
    if (!state.removed.some((removed) => sameName(removed, node))) return;
    state.removed = state.removed.filter((removed) => !sameName(removed, node));
    save();
  };

  // @req FR-MSG-018 AC-7
  const linkFailure: MessengerNet['linkFailure'] = (node) => {
    const name = findLink(node)?.name ?? node;
    return linkError(name, statusOf(name, 'outbound')?.lastError);
  };

  // @req FR-MSG-018 AC-7
  const withdrawContactLink: MessengerNet['withdrawContactLink'] = (node) => serially(async (): Promise<NetResult> => {
    const link = links().find((entry) => entry.kind === 'contact' && sameName(entry.name, node));
    if (!link) return { ok: true };
    if (statusOf(link.name, 'outbound')?.state === 'connected') return { ok: false, code: 'CONTACT_CONNECTED' };
    const roomLink = replacedRoomLinks.get(link.name.toLowerCase());
    const saved = await saveLinks([...links().filter((entry) => entry !== link), ...(roomLink ? [roomLink] : [])]);
    if (!saved.ok) return saved;
    replacedRoomLinks.delete(link.name.toLowerCase());
    setCandidates(link.name, []);
    notify('contact-removed');
    return { ok: true };
  });

  /**
   * The link a contact request turns my link to its sender into: why that is refused, or what it keeps. With no link to the
   * sender and no address from it, the sender's receiving is off (FR-MSG-008 AC-16, FND-803): not my own LAN_OFF.
   */
  const conversionOf = (request: ParticipantRequest):
    | { ok: false; code: string; name?: string }
    | { ok: true; keep?: PeerLinkEntry; url: string } => {
    const link = findLink(request.fromNode);
    if (link && link.kind === undefined) return { ok: false, code: 'MCP_LINK_FIRST' };
    const url = link?.url ?? request.urls[0];
    return url === undefined ? { ok: false, code: 'PEER_RECEIVING_OFF', name: request.fromNode } : { ok: true, keep: link, url };
  };

  /** FR-MSG-008 AC-10 (FND-801): the sender has no such request any more; the card that answers it ends. */
  const dropParticipantRequest = (request: ParticipantRequest) => {
    if (!state.participantRequests.includes(request)) return;
    state.participantRequests = state.participantRequests.filter((entry) => entry !== request);
    save();
    notify('request-gone');
  };

  /**
   * FR-MSG-008 AC-10 (D-008): having accepted, asks the request's sender over the same connection for the contact key, then
   * turns my link to it into a contact link with that key: a messenger link keeps its address, an MCP remote link is never
   * touched (the user removes it first), and with no link the sender's company-network address is dialed. The key call runs
   * off the link chain (FND-802: up to the peer-call timeout); only the re-check and the save run inside `serially`. A sender
   * that answers REQUEST_GONE has no such request any more, and the card ends (FND-801).
   */
  // @req FR-MSG-008 AC-10
  const acceptParticipantRequest = async (request: ParticipantRequest): Promise<NetResult> => {
    const attempt = startAccept(request);
    // R-811: an accept of that node already out is the one that answers; a second one sends nothing.
    return attempt ? runAccept(attempt) : { ok: true, state: 'pending' };
  };

  /** FR-MSG-008 AC-10 (FND-811, R-811): records my accept of `request`; undefined while another accept of that node is out. */
  const startAccept = (request: ParticipantRequest): AcceptAttempt | undefined => {
    const node = request.fromNode.toLowerCase();
    if (acceptAttempts.has(node)) return undefined;
    const attempt: AcceptAttempt = { request, cancelled: false };
    acceptAttempts.set(node, attempt);
    return attempt;
  };

  const runAccept = async (attempt: AcceptAttempt): Promise<NetResult> => {
    try {
      return await fetchKeyAndSave(attempt);
    } finally {
      const node = attempt.request.fromNode.toLowerCase();
      if (acceptAttempts.get(node) === attempt) acceptAttempts.delete(node);
    }
  };

  const fetchKeyAndSave = async (attempt: AcceptAttempt): Promise<NetResult> => {
    const { request } = attempt;
    // FR-MSG-008 AC-20 (#281 FND-901): a removal or decline that came first ends the accept before anything else is checked.
    if (attempt.cancelled) return endCancelledAccept(request);
    const conversion = conversionOf(request);
    if (!conversion.ok) return conversion;
    const answer = await deps.peers.call({ peer: request.fromNode, tool: MESSENGER_CONTACT_KEY_TOOL, arguments: { name: myName() }, scopes: [] });
    if (answer.ok === false || typeof answer.key !== 'string' || answer.key === '') {
      const code = refusalCode(answer);
      if (code === 'REQUEST_GONE') await serially(async () => dropParticipantRequest(request));
      return attempt.cancelled ? acceptCancelled() : { ok: false, code };
    }
    return serially(() => saveAcceptedLink(attempt, answer.key as string));
  };

  /**
   * FR-MSG-008 AC-10: my link to the sender, checked again now, becomes a contact link with `key`. Runs inside `serially`.
   * An accept cancelled meanwhile (FND-811, FND-812) saves nothing: the key is discarded and the sender told it was declined.
   */
  const saveAcceptedLink = async (attempt: AcceptAttempt, key: string): Promise<NetResult> => {
    const { request } = attempt;
    if (attempt.cancelled) return endCancelledAccept(request);
    const conversion = conversionOf(request);
    if (!conversion.ok) return conversion;
    const { keep, url } = conversion;
    const fingerprint = keep ? keep.tlsFingerprintSha256 : normalizeFingerprint(request.fp);
    const next: PeerLinkEntry = {
      name: keep?.name ?? request.fromNode,
      url,
      accessKey: key,
      enabled: true,
      kind: 'contact',
      ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
      // SEC-MSG-003 AC-4: the same server, which has proved it can check a key without receiving it.
      ...(keep?.requiresKeyProof ? { requiresKeyProof: true } : {}),
    };
    const saved = await saveLinks([...links().filter((entry) => entry !== keep), next]);
    if (!saved.ok) return saved;
    if (!keep) setCandidates(next.name, request.urls);
    // FR-MSG-008 AC-20 (#281 FND-902): every card from that node ends, so declining an older one cannot revoke this key.
    state.participantRequests = state.participantRequests.filter((entry) => !sameName(entry.fromNode, request.fromNode));
    giveConsent(request.fromNode);
    save();
    notify('contact-added');
    return { ok: true };
  };

  /** FR-MSG-008 AC-10, AC-20: a cancelled accept saves nothing and tells the sender its request was declined. */
  const endCancelledAccept = (request: ParticipantRequest): NetResult => {
    sendDecline(request.fromNode);
    return acceptCancelled();
  };

  const acceptRequest: MessengerNet['acceptRequest'] = (id) => {
    const request = state.participantRequests.find((entry) => entry.id === id);
    return request ? acceptParticipantRequest(request) : decide(id, 'accepted');
  };

  const declineRequest: MessengerNet['declineRequest'] = async (id) => {
    const request = state.participantRequests.find((entry) => entry.id === id);
    if (!request) return decide(id, 'declined');
    state.participantRequests = state.participantRequests.filter((entry) => entry !== request);
    // FR-MSG-008 AC-10 (FND-812): an accept of this card whose key call is out ends here.
    const attempt = acceptAttempts.get(request.fromNode.toLowerCase());
    if (attempt) attempt.cancelled = true;
    save();
    notify('request-declined');
    sendDecline(request.fromNode);
    return { ok: true };
  };

  /**
   * FR-MSG-008 AC-10 (D-008): tells the sender its request was declined, so it stops waiting (and takes back a key it issued
   * that is still unused, FND-811). Best effort: the request is gone here either way, so the answer is not awaited (FND-205);
   * a silent sender would hold the caller for the whole peer-call timeout.
   */
  const sendDecline = (node: string) => {
    void deps.peers.call({ peer: node, tool: MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, arguments: { state: 'declined' }, scopes: [] })
      .catch(() => undefined);
  };

  // @req FR-MSG-008 AC-10
  const addParticipantContact: MessengerNet['addParticipantContact'] = async (node) => {
    if (!PEER_NAME_PATTERN.test(node) || sameName(node, myName())) return { ok: false, code: 'INVALID_INPUT' };
    giveConsent(node);
    const waiting = state.participantRequests.find((request) => sameName(request.fromNode, node));
    if (waiting && !isMcpLink(node)) {
      const accepted = await acceptParticipantRequest(waiting);
      return accepted.ok ? { ok: true, via: 'offer' } : accepted;
    }
    // Only over a connection authenticated with a messenger key bound to that name.
    const inbound = connectedInbound(node);
    if (isContact(node) || !inbound) return { ok: true, via: 'none' };
    // FR-MSG-008 AC-10 (FND-302): its connection came with the fixed MCP key (review K2: no request over it); that MCP remote
    // link to this PC must go first.
    const viaMcpKey = inboundCameWithMcpKey(inbound);
    if (viaMcpKey === true) return { ok: false, code: 'PEER_HAS_MCP_LINK' };
    // Without a recorded hello nothing shows how it authenticated: no request over it.
    if (viaMcpKey !== false) return { ok: true, via: 'none' };
    // FR-MSG-008 AC-10: one request at a time; the one already sent waits for its answer.
    if (awaitsAcceptance(inbound.name)) return { ok: true, via: 'peer', state: 'pending' };
    return sendContactRequest(inbound.name);
  };

  /**
   * FR-MSG-008 AC-10 (D-008): asks `node` over its connection to be my contact. A refused or lost request leaves nothing behind.
   * The request is open before the call leaves (FND-702): a receiver that already consented answers 'accepted' and asks for
   * the key at once, and that key request may be read before this call returns. It carries my request time so the receiver's
   * card expires when this request does (FND-703).
   */
  const sendContactRequest = async (node: string): Promise<NetResult> => {
    const { urls, fp } = connectInfo();
    const at = markAwaiting(node);
    const answer = await deps.peers.call({ peer: node, tool: MESSENGER_CONTACT_REQUEST_TOOL, arguments: { name: myName(), urls, fp, at }, scopes: [] });
    if (answer.ok === false) {
      endAwaiting(node);
      return { ok: false, code: refusalCode(answer) };
    }
    notify('request-sent');
    return { ok: true, via: 'peer', ...(typeof answer.state === 'string' ? { state: answer.state } : {}) };
  };

  /** FR-MSG-008 AC-10: the call came over that node's own connection here, authenticated with a messenger key bound to it. */
  const overItsMessengerConnection = (node: string) => {
    const inbound = connectedInbound(node);
    return inbound !== undefined && inboundCameWithMcpKey(inbound) === false;
  };

  // @req FR-MSG-008 AC-10
  const receiveContactRequestAnswer: MessengerNet['receiveContactRequestAnswer'] = async (fromNode, args) => {
    // A fixed MCP key may claim any name, so only the receiver's own messenger-key connection counts.
    if (!overItsMessengerConnection(fromNode) || args.state !== 'declined') return { ok: false, code: 'INVALID_REQUEST' };
    if (awaitsAcceptance(fromNode)) {
      endAwaiting(fromNode);
      notify('request-declined');
      return { ok: true };
    }
    return revokeUnusedRequestKey(fromNode) ? { ok: true } : { ok: false, code: 'INVALID_REQUEST' };
  };

  /**
   * FR-MSG-008 AC-10 (FND-811, FND-812): the receiver cancelled its accept after I issued the key for my request. That key,
   * still unused and still the node's contact key, is the one issued key a decline takes back. A used key, a key from a code
   * or re-pairing, stays (FND-611).
   */
  const revokeUnusedRequestKey = (node: string): boolean => {
    const key = unusedRequestKeys.get(node.toLowerCase());
    if (key === undefined) return false;
    unusedRequestKeys.delete(node.toLowerCase());
    const bound = deps.keys.bound(key);
    if (bound?.kind !== 'contact' || !sameName(bound.node, node)) return false;
    deps.keys.revokeContact(bound.node);
    issuedKeys.delete(node.toLowerCase());
    notify('request-declined');
    return true;
  };

  /**
   * FR-MSG-008 AC-10 (D-008): the receiver accepted my request and asks for its contact key, over its own messenger-key
   * connection. Issuing it ends the request (FND-611): from then on it is an ordinary contact key. Only an open request I sent
   * earns a key (FND-602: consent alone issues nothing); a node that already holds a contact key here may ask again when its
   * answer was lost (FND-601): within this run it gets the same key, after a restart a fresh one replacing the unused key, as
   * the key is kept in memory only.
   */
  // @req FR-MSG-008 AC-10
  const receiveContactKeyRequest: MessengerNet['receiveContactKeyRequest'] = async (fromNode) => {
    if (!overItsMessengerConnection(fromNode)) return { ok: false, code: 'INVALID_REQUEST' };
    // FND-801: the caller is that node, but my request ended without a key (withdrawn, declined, expired, its call failed).
    if (!(awaitsAcceptance(fromNode) || holdsContactKey(fromNode))) return { ok: false, code: 'REQUEST_GONE' };
    const issued = issuedKeys.get(fromNode.toLowerCase());
    const bound = issued === undefined ? null : deps.keys.bound(issued);
    const key = issued !== undefined && bound?.kind === 'contact' && sameName(bound.node, fromNode) ? issued : deps.keys.issueContactKey(fromNode);
    issuedKeys.set(fromNode.toLowerCase(), key);
    // FND-811: the key for my request (asked again while unused, the same one) until the node connects with it.
    if (awaitsAcceptance(fromNode) || unusedRequestKeys.has(fromNode.toLowerCase())) unusedRequestKeys.set(fromNode.toLowerCase(), key);
    if (awaitsAcceptance(fromNode)) {
      endAwaiting(fromNode);
      notify('contact-added');
    }
    return { ok: true, key };
  };

  // @req FR-MSG-008 AC-10
  const receiveContactRequest: MessengerNet['receiveContactRequest'] = (fromNode, args) => serially(async (): Promise<NetResult> => {
    // Only over my own link to the sender: a caller that dialed me (a shared fixed key) could claim any name.
    const overMyLink = deps.peers.list().some((peer) => peer.direction === 'outbound' && peer.name === fromNode && peer.state === 'connected');
    if (!overMyLink || typeof args.name !== 'string' || !sameName(args.name, fromNode)) return { ok: false, code: 'INVALID_REQUEST' };
    const urls = Array.isArray(args.urls) ? args.urls.filter((url): url is string => typeof url === 'string' && isAllowedPeerUrl(url)) : [];
    // FR-MSG-008 AC-10 (FND-703): the card expires with the sender's request; a time ahead of my clock reads as the arrival.
    const arrival = now();
    const at = typeof args.at === 'number' && Number.isFinite(args.at) ? Math.min(args.at, arrival) : arrival;
    const request: ParticipantRequest = { id: random(), fromNode, urls, fp: typeof args.fp === 'string' ? args.fp : '', at };
    if (hasConsent(fromNode) && !isMcpLink(fromNode)) {
      // FR-MSG-008 AC-10 (FND-501): converting restarts my link to the sender, the one this answer goes back over. The key is
      // asked for after this chain step ends and a turn later, so the answer leaves first; the key call itself runs off the
      // chain (FND-802). A failure leaves a card, except when the sender no longer has the request (FND-801) or the accept
      // was cancelled (FND-811). The accept is recorded now, so a removal before it starts cancels it too.
      const attempt = startAccept(request);
      // R-811: an accept of that node is already out; it fetches the key.
      if (!attempt) return { ok: true, state: 'accepted' };
      const holdUnlessCancelled = () => serially(async () => { if (!attempt.cancelled) holdParticipantRequest(request); });
      const background = linkChain
        .then(() => new Promise<void>((resolve) => setImmediate(resolve)))
        .then(() => runAccept(attempt))
        .then(async (accepted) => {
          if (!accepted.ok && accepted.code !== 'REQUEST_GONE') await holdUnlessCancelled();
        })
        // FND-813: a throwing save (settings store) keeps the request as a card instead of escaping as an unhandled rejection.
        .catch(async (error: unknown) => {
          console.warn('[Messenger] automatic contact accept failed; the request waits as a card:', error instanceof Error ? error.message : String(error));
          await holdUnlessCancelled();
        })
        .finally(() => { backgroundAccepts.delete(background); });
      backgroundAccepts.add(background);
      return { ok: true, state: 'accepted' };
    }
    holdParticipantRequest(request);
    return { ok: true, state: 'pending' };
  });

  /** FR-MSG-008 AC-10: the request waits as a contact request card until the user accepts or declines it. */
  const holdParticipantRequest = (request: ParticipantRequest) => {
    state.participantRequests = [...state.participantRequests.filter((entry) => !sameName(entry.fromNode, request.fromNode)), request];
    save();
    notify('request-received');
  };

  // @req FR-MSG-008 AC-12 AC-13
  const yieldsTo = (link: PeerLinkEntry, refusingKind: PeerRefusal['refusingKind']): boolean => {
    if (link.kind !== 'contact' && link.kind !== 'room') return false;
    if (refusingKind !== 'contact' && refusingKind !== 'room') return false;
    if (!holdsContactKey(link.name)) return false;
    if (link.kind !== refusingKind) return link.kind === 'room';
    return myName().toLowerCase() > link.name.toLowerCase();
  };

  // @req FR-MSG-008 AC-12 AC-14
  const onPeerRefused: MessengerNet['onPeerRefused'] = ({ code, name, refusingKind }) => {
    if (code !== 'PEER_NAME_IN_USE') {
      refusals.delete(name.toLowerCase());
      return;
    }
    refusals.set(name.toLowerCase(), refusingKind);
    void serially(async () => {
      const link = links().find((entry) => entry.name === name);
      if (!link || !yieldsTo(link, refusingKind)) return;
      const saved = await saveLinks(links().filter((entry) => entry !== link));
      if (!saved.ok) return;
      setCandidates(link.name, []);
      refusals.delete(name.toLowerCase());
      notify('link-yielded');
    });
  };

  const ensureRoomLink: MessengerNet['ensureRoomLink'] = (input) => serially(async () => {
    if (isContact(input.hostNode)) return { ok: true };
    const urls = input.urls.filter(isAllowedPeerUrl);
    if (!PEER_NAME_PATTERN.test(input.hostNode) || urls.length === 0 || input.token === '') return { ok: false, code: 'ROOM_LINK_INVALID' };
    const reused = await reuseLinkOf(input.token);
    if (reused) return reused.saved;
    const fingerprint = normalizeFingerprint(input.fp);
    // @req SEC-MSG-003 AC-4: a new ticket for the same PC does not reopen the old hello.
    const proved = findLink(input.hostNode)?.requiresKeyProof;
    const link: PeerLinkEntry = {
      name: input.hostNode,
      url: urls[0]!,
      accessKey: input.token,
      enabled: true,
      kind: 'room',
      ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
      ...(proved ? { requiresKeyProof: true } : {}),
    };
    const saved = await saveLinks([...links().filter((entry) => !sameName(entry.name, input.hostNode)), link]);
    if (saved.ok) setCandidates(input.hostNode, urls);
    return saved;
  });

  const dropRoomLink: MessengerNet['dropRoomLink'] = (hostNode) => serially(async () => {
    const link = links().find((entry) => entry.kind === 'room' && sameName(entry.name, hostNode));
    if (!link) return { ok: true };
    const saved = await saveLinks(links().filter((entry) => entry !== link));
    if (saved.ok) setCandidates(link.name, []);
    return saved;
  });

  // -------------------------------------------------------------------------------------------
  // LAN receiving (FR-MSG-014)

  const lan = async () => ({ ok: true as const, ...deps.lan.status() });

  const setLan: MessengerNet['setLan'] = async (input) => {
    // FR-MSG-014 AC-3: only https needs the server certificate.
    const protocol = input.protocol ?? deps.lan.status().protocol;
    if (input.receiving && protocol === 'https' && deps.certificateFingerprint() === '') {
      return { ok: false, code: 'LAN_TLS_UNAVAILABLE', reason: 'NO_SERVER_CERTIFICATE' };
    }
    const result = await deps.lan.set(input);
    if (result.ok) notify('lan-changed');
    return result;
  };

  return {
    contactsView,
    requestsView,
    connectInfo,
    ensureRoomLink,
    dropRoomLink,
    isContact,
    contactScope,
    renameMe,
    nodeNameRefusal,
    connectionCode,
    relayCode,
    consentsTo: hasConsent,
    removedContacts: () => [...state.removed],
    linkFailure,
    withdrawContactLink,
    redeemCode,
    addContactByAddress,
    removeContact,
    acceptRequest,
    declineRequest,
    addParticipantContact,
    receiveContactRequest,
    receiveContactRequestAnswer,
    receiveContactKeyRequest,
    onPeerRefused,
    notePeerHello,
    onPeerDisconnected,
    reconnectCode,
    lan,
    setLan,
    handleContactRequest,
    onPeerConnected,
    tick,
    start: () => {
      if (timer) return;
      timer = setInterval(() => { void tick(); }, CONTACT_POLL_MS);
      timer.unref?.();
    },
    stop: () => {
      if (timer) clearInterval(timer);
      timer = undefined;
    },
    setInviteRedeemer: (redeem) => { redeemInvite = redeem; },
    whenIdle: async () => {
      await Promise.all(backgroundAccepts);
      await linkChain;
      await saving;
    },
  };
}

/**
 * 'host', 'host:port', 'http://host:port' or 'https://host:port' to 'host:port' (the LAN port when
 * left out) and the scheme that was written, if any (FR-MSG-008 AC-7).
 */
function parseAddress(text: string): { address: string; scheme?: LanProtocol } | null {
  const trimmed = text.trim();
  const written = /^(https?):\/\//iu.exec(trimmed)?.[1]?.toLowerCase() as LanProtocol | undefined;
  if (trimmed.includes('://') && written === undefined) return null;
  const candidate = written ? trimmed : `http://${trimmed}`;
  if (!URL.canParse(candidate)) return null;
  const url = new URL(candidate);
  if (url.hostname === '' || (url.pathname !== '/' && url.pathname !== '') || url.search !== '' || url.username !== '') return null;
  // An explicit default port (80/443) is dropped by URL; the LAN port is what a bare address means.
  return { address: `${url.hostname}:${url.port || DEFAULT_LAN_PORT}`, ...(written ? { scheme: written } : {}) };
}

/** A path segment decoded, or undefined when its escapes are malformed. */
function decodedSegment(segment: string): string | undefined {
  if (segment === '' || /%(?![0-9A-Fa-f]{2})/u.test(segment)) return undefined;
  const bytes = Buffer.from(segment.replace(/%([0-9A-Fa-f]{2})/gu, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16))), 'latin1');
  const text = bytes.toString('utf8');
  return Buffer.from(text, 'utf8').equals(bytes) ? text : undefined;
}

function addressOfUrl(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined;
  const parsed = new URL(url);
  return `${parsed.hostname}:${parsed.port || DEFAULT_LAN_PORT}`;
}

function hostOf(address: string): string {
  return address.slice(0, address.lastIndexOf(':'));
}

function sameName(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a, 'hex');
  const right = Buffer.from(b, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function parseRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function loadContactsFile(dataPath: string): ContactsFile {
  const empty: ContactsFile = { outgoing: [], incoming: [], candidates: {}, lastSeen: {}, participantRequests: [], consents: [], participantRequestsSent: [], removed: [] };
  if (!fs.existsSync(dataPath)) return empty;
  const parsed = parseRecord(fs.readFileSync(dataPath, 'utf8'));
  if (!parsed) {
    console.warn('[Messenger] contacts.json is not valid JSON; starting empty');
    return empty;
  }
  return {
    outgoing: Array.isArray(parsed.outgoing) ? parsed.outgoing as OutgoingRequest[] : [],
    incoming: Array.isArray(parsed.incoming) ? parsed.incoming as IncomingRequest[] : [],
    candidates: asRecord(parsed.candidates) as Record<string, Candidates>,
    lastSeen: Object.fromEntries(Object.entries(asRecord(parsed.lastSeen)).filter((entry): entry is [string, number] => typeof entry[1] === 'number')),
    participantRequests: Array.isArray(parsed.participantRequests) ? parsed.participantRequests as ParticipantRequest[] : [],
    consents: Array.isArray(parsed.consents) ? parsed.consents.filter((node): node is string => typeof node === 'string') : [],
    participantRequestsSent: Array.isArray(parsed.participantRequestsSent)
      ? parsed.participantRequestsSent.filter((sent): sent is SentParticipantRequest => typeof asRecord(sent).node === 'string' && typeof asRecord(sent).at === 'number')
      : [],
    removed: Array.isArray(parsed.removed) ? parsed.removed.filter((node): node is string => typeof node === 'string') : [],
  };
}
