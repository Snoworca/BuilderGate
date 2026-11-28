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
//   renameMe(name) · connectionCode() · redeemCode(code) · addContactByAddress({ name, address })
//   removeContact(name) · acceptRequest(id) · declineRequest(id) · lan() · setLan({ receiving, port?, protocol?, allowList? })
//   handleContactRequest(call)                          POST/GET /mcp/contact-request on the LAN listener
//   onPeerConnected(info)                               renames a link to the name the remote calls itself
//   onPeerRefused(info)                                 a dial refused PEER_NAME_IN_USE: yield my link when the rule says so
//   addParticipantContact(node) · receiveContactOffer(fromNode, args)   a contact key over an existing connection
//   receiveContactOfferAnswer(fromNode, args)           the receiver declined my offer: take back the key I issued
//   notePeerHello(node, hello) · reconnectCode(name)    how an admitted inbound connection authenticated; contacts whose messenger key came in on the MCP port
//   onPeerDisconnected(info)                            an inbound connection ended: forget how it authenticated
//   tick()                                              one poll step (address requests, address rotation)
//   start() / stop()                                    tick every 5 s
//   whenIdle()                                          resolves when queued link changes are saved
//   setInviteRedeemer(fn)                               the rooms side handles bgi1 codes (else INVITE_UNSUPPORTED)
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import { isAllowedPeerUrl, normalizeFingerprint, PEER_NAME_PATTERN, type PeerLinkEntry, type PeerLinkSettings } from '../peer/peerLinkSettings.js';
import type { PeerRefusal, PeerStatus } from '../peer/peerLinkManager.js';
import type { MessengerKeys } from './keys.js';
import type { LanProtocol, LanSetInput, LanSetResult, LanStatus } from './lanListener.js';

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
  /** I offered it a contact key over its connection and it has not accepted yet (FR-MSG-008 AC-10). */
  awaitingAcceptance?: true;
}

export interface ContactRequestView {
  id: string;
  fromNode: string;
  fromAddress?: string;
  at: string;
  /** A contact key offered over an existing connection (FR-MSG-008 AC-10); absent for an address request. */
  kind?: 'offer';
  /** My MCP remote link to that node must be removed before the offer can be accepted. */
  mcpLink?: true;
}

/** FR-MSG-008 AC-10: the peer tool that offers a contact key over a connection that already exists. */
export const MESSENGER_CONTACT_OFFER_TOOL = 'buildergate.messenger.peer.contactOffer';
/** FR-MSG-008 AC-10 (D-008): the receiver's answer to a waiting offer, over its link to the sender. */
export const MESSENGER_CONTACT_OFFER_ANSWER_TOOL = 'buildergate.messenger.peer.contactOfferAnswer';

/** How an admitted inbound hello authenticated: through which listener, with a messenger key bound to that node, and whether that key is a contact key. */
export interface PeerHello {
  listener: 'mcp' | 'lan';
  messengerKey: boolean;
  contactKey?: boolean;
}

export type NetResult = { ok: boolean; code?: string } & Record<string, unknown>;

/** One HTTPS request to another server's MCP listener. status 0 means it could not be reached. */
export type ContactHttp = (request: { method: 'GET' | 'POST'; url: string; body?: unknown }) => Promise<{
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
  renameMe(name: string): Promise<NetResult>;
  /** LAN_OFF when receiving is off: a code without addresses could not be used. */
  connectionCode(): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' };
  redeemCode(code: string): Promise<NetResult>;
  addContactByAddress(input: { name: string; address: string }): Promise<NetResult>;
  removeContact(name: string): Promise<NetResult>;
  /** removeMcpLink: an offer that meets my MCP remote link removes that link first (FR-MSG-008 AC-10). */
  acceptRequest(id: string, options?: { removeMcpLink?: boolean }): Promise<NetResult>;
  declineRequest(id: string): Promise<NetResult>;
  /** A room participant added as a contact: records my consent, and offers a key over its inbound connection. */
  addParticipantContact(node: string): Promise<NetResult>;
  /** The MESSENGER_CONTACT_OFFER_TOOL call of `fromNode`, which arrived over my link to it. */
  receiveContactOffer(fromNode: string, args: Record<string, unknown>): Promise<NetResult>;
  /** The MESSENGER_CONTACT_OFFER_ANSWER_TOOL call of `fromNode`, which arrived over its connection to me. */
  receiveContactOfferAnswer(fromNode: string, args: Record<string, unknown>): Promise<NetResult>;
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

export const DEFAULT_MESSENGER_CONTACTS_PATH = './data/messenger/contacts.json';
export const CONTACT_POLL_MS = 5_000;
export const CONTACT_REQUEST_TTL_MS = 24 * 3_600_000;
/**
 * FR-MSG-008 AC-10 (D-008, FND-402): how long a contact key I offered waits for the receiver to connect with it before I
 * take it back: the lifetime of the receiver's offer card, so neither side holds the pair after the card is gone.
 * Declared limit: a receiver that accepts near the end of that lifetime and connects only after it finds the key taken back.
 */
export const SENT_OFFER_TAKE_BACK_MS = CONTACT_REQUEST_TTL_MS;
/** FR-MSG-008 AC-10 (FND-403): peer-call outcomes after the offer may have been sent, where the receiver may have stored it. */
const OFFER_OUTCOME_UNKNOWN_CODES: ReadonlySet<string> = new Set(['PEER_CALL_TIMEOUT', 'PEER_DISCONNECTED']);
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
  secret: string;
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
  secretHash: string;
  state: 'pending' | 'accepted' | 'declined';
  at: number;
}

/** FR-MSG-008 AC-10: a contact key offered over an existing connection, waiting for my approval. */
interface ContactOffer {
  id: string;
  fromNode: string;
  key: string;
  urls: string[];
  fp: string;
  at: number;
}

/** FR-MSG-008 AC-10: a contact key I offered over a connection; taken back when declined or unanswered past SENT_OFFER_TAKE_BACK_MS. */
interface SentOffer {
  /** Lower-cased. */
  node: string;
  at: number;
  /** FR-MSG-008 AC-10 (FND-410): the call ended without an answer, so the receiver never acknowledged the offer. */
  unconfirmed?: true;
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
  offers: ContactOffer[];
  /** Lower-cased nodes I agreed to have as contacts (FR-MSG-008 AC-10). */
  consents: string[];
  /** Nodes I offered a contact key that have not accepted it yet (FR-MSG-008 AC-10). */
  offersSent: SentOffer[];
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
  /** Lower-cased link name -> the kind of the link that last refused it PEER_NAME_IN_USE (FR-MSG-008 AC-14). */
  const refusals = new Map<string, PeerRefusal['refusingKind']>();
  /** Node (exact name, as the peer link names its connection) -> how its admitted inbound connection authenticated (FR-MSG-008 AC-10, AC-11, AC-17). */
  const hellos = new Map<string, PeerHello>();
  /** Lower-cased node -> the key of an offer whose call ended without an answer, resent as is (FR-MSG-008 AC-10, FND-410). */
  const unconfirmedOfferKeys = new Map<string, string>();
  let saving: Promise<void> = Promise.resolve();
  let linkChain: Promise<unknown> = Promise.resolve();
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
    };
  };

  // @req FR-MSG-008 AC-14
  const linkError = (name: string, lastError: string | undefined): string | undefined => {
    if (lastError === 'PEER_TLS_FINGERPRINT_MISMATCH') return 'TLS_FINGERPRINT_CHANGED';
    return lastError === 'PEER_NAME_IN_USE' && refusals.get(name.toLowerCase()) === 'none' ? 'PEER_HAS_MCP_LINK' : undefined;
  };

  // @req FR-MSG-008 AC-17
  const portNote = (name: string): { viaMcpPort: true } | Record<string, never> => {
    const hello = hellos.get(name);
    return hello?.listener === 'mcp' && hello.messengerKey ? { viaMcpPort: true } : {};
  };

  const contactsView = (): Contact[] => {
    const view: Contact[] = contactLinks().map(linkContact);
    const listed = (name: string) => view.some((contact) => sameName(contact.name, name));
    for (const node of deps.keys.contactNodes()) {
      if (listed(node)) continue;
      if (awaitsAcceptance(node)) {
        view.push({ name: node, state: 'requested', awaitingAcceptance: true });
        continue;
      }
      // FR-MSG-008 AC-8: a contact I also hold a room link to is reached over that link (an outbound peer).
      const connected = deps.peers.list().some((peer) => sameName(peer.name, node) && peer.state === 'connected');
      // FR-MSG-008 AC-14: a room link to that contact is a messenger link too.
      const error = linkError(node, statusOf(node, 'outbound')?.lastError);
      view.push({ name: node, state: connected ? 'connected' : 'disconnected', ...seenOf(node), ...(error ? { error } : {}), ...portNote(node) });
    }
    for (const request of state.outgoing) {
      if (listed(request.name)) continue;
      view.push({ name: request.name, state: 'requested', address: request.address, ...(request.error ? { error: request.error } : {}) });
    }
    for (const request of pendingIncoming()) {
      if (!listed(request.fromNode)) view.push({ name: request.fromNode, state: 'pending-in' });
    }
    for (const offer of state.offers) {
      if (!listed(offer.fromNode)) view.push({ name: offer.fromNode, state: 'pending-in' });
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
    ...state.offers.map((offer): ContactRequestView => ({
      id: offer.id,
      fromNode: offer.fromNode,
      at: new Date(offer.at).toISOString(),
      kind: 'offer',
      ...(isMcpLink(offer.fromNode) ? { mcpLink: true } : {}),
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

  const renameMe = async (name: string): Promise<NetResult> => {
    if (name === myName()) return { ok: true, name };
    const code = checkContactName(name, { myName: '', taken: takenNames() });
    if (code) return { ok: false, code };
    // FR-MSG-008 AC-2 (review H4): contacts and room hosts bind the keys they gave me to my name; a new name would lock me out.
    if (links().length > 0 || deps.keys.contactNodes().length > 0) return { ok: false, code: 'NAME_HAS_CONTACTS' };
    const result = await deps.peerSettings.update({ nodeName: name });
    if (result.ok === false) return { ok: false, code: 'NAME_INVALID_CHAR', fieldErrors: result.fieldErrors };
    notify('me-renamed');
    return { ok: true, name };
  };

  /** A bgc1 code with my addresses; for `node`, its token is a re-pairing token bound to that node. */
  const makeContactCode = (node?: string): { ok: true; code: string; expiresAt: string } | { ok: false; code: 'LAN_OFF' } => {
    const { urls, fp } = connectInfo();
    if (urls.length === 0) return { ok: false, code: 'LAN_OFF' };
    const { token, expiresAt } = deps.keys.issuePairingToken(node === undefined ? undefined : { node });
    return { ok: true as const, code: encodeMessengerCode('contact', { name: myName(), urls, fp, token }), expiresAt };
  };

  const connectionCode: MessengerNet['connectionCode'] = () => makeContactCode();

  // @req FR-MSG-008 AC-17
  const reconnectCode: MessengerNet['reconnectCode'] = (name) => {
    const node = contactKeyHolder(name);
    return node === undefined ? { ok: false, code: 'CONTACT_NOT_FOUND' } : makeContactCode(node);
  };

  // @req FR-MSG-008 AC-10 AC-17
  const notePeerHello: MessengerNet['notePeerHello'] = (node, hello) => {
    hellos.set(node, { ...hello });
    // FR-MSG-008 AC-10: the receiver uses the contact key I offered, so it accepted.
    if (hello.contactKey === true && awaitsAcceptance(node)) {
      endAwaiting(node);
      notify('contact-added');
    }
  };

  // @req FR-MSG-008 AC-17
  const onPeerDisconnected: MessengerNet['onPeerDisconnected'] = ({ name, direction }) => {
    if (direction === 'inbound') hellos.delete(name);
  };

  /** FR-MSG-008 AC-11: the connected inbound connection of that name came with the fixed MCP key, not a messenger key. */
  const inboundIsMcpLink = (name: string) => {
    const inbound = statusOf(name, 'inbound');
    if (inbound?.state !== 'connected') return false;
    const hello = hellos.get(inbound.name);
    // Without a recorded hello, the keys held for that node are the only evidence.
    return hello ? !hello.messengerKey : deps.keys.allowedRooms(name) === 'none';
  };

  const redeemContactCode = (payload: Record<string, unknown>) => serially(async (): Promise<NetResult> => {
    const name = payload.name;
    const urls = Array.isArray(payload.urls) ? payload.urls.filter((url): url is string => typeof url === 'string' && isAllowedPeerUrl(url)) : [];
    const token = payload.token;
    if (typeof name !== 'string' || !PEER_NAME_PATTERN.test(name) || urls.length === 0 || typeof token !== 'string' || token === '') {
      return { ok: false, code: 'CODE_INVALID' };
    }
    if (sameName(name, myName())) return { ok: false, code: 'NAME_IS_SELF' };
    // FR-MSG-008 AC-11: a messenger link connected inbound does not stop the dial (AC-12 settles the pair); an MCP remote link does.
    if (inboundIsMcpLink(name)) return { ok: false, code: 'PEER_HAS_MCP_LINK' };
    const fingerprint = typeof payload.fp === 'string' ? normalizeFingerprint(payload.fp) : undefined;
    const codeAddresses = urls.map(addressOfUrl).filter((address): address is string => address !== undefined);
    if (roomLinkElsewhere(name, { addresses: codeAddresses, fp: fingerprint })) return { ok: false, code: 'NAME_TAKEN' };
    // FR-MSG-008 AC-4, AC-10 (FND-311): my sender's offer is waiting, so the code is my consent to it. Its key is the one the
    // sender holds for me; an open token would not fit a name the sender gave a key to (review H1).
    const waiting = state.offers.find((offer) => sameName(offer.fromNode, name));
    if (waiting) {
      const converted = await convertLink(waiting, false);
      const link = findLink(waiting.fromNode);
      return converted.ok && link ? { ok: true, kind: 'contact', contact: linkContact(link) } : converted;
    }
    // FR-MSG-008 AC-8: an explicit kind, so a room link of the same name it replaces does not pass on 'room'.
    const link: PeerLinkEntry = { name, url: urls[0]!, accessKey: token, enabled: true, kind: 'contact', ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}) };
    const saved = await saveLinks([...links().filter((entry) => !sameName(entry.name, name)), link]);
    if (!saved.ok) return saved;
    state.outgoing = state.outgoing.filter((request) => !sameName(request.name, name));
    setCandidates(name, urls);
    notify('contact-added');
    return { ok: true, kind: 'contact', contact: linkContact(link) };
  });

  const redeemCode = async (code: string): Promise<NetResult> => {
    const decoded = decodeMessengerCode(code);
    if (!decoded) return { ok: false, code: 'CODE_INVALID' };
    if (decoded.kind === 'contact') return redeemContactCode(decoded.payload);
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
    let secret = random();
    // FR-MSG-008 AC-7: a written scheme is the only one tried; otherwise http first, then https.
    let scheme: LanProtocol = parsed.scheme ?? 'http';
    let answer = await deps.http({ method: 'POST', url: `${scheme}://${address}${CONTACT_REQUEST_PATH}`, body: { fromNode: myName(), secret } });
    if (answer.status === 0 && parsed.scheme === undefined) {
      // The http try sent its secret in the clear; the https one gets its own.
      scheme = 'https';
      secret = random();
      answer = await deps.http({ method: 'POST', url: `${scheme}://${address}${CONTACT_REQUEST_PATH}`, body: { fromNode: myName(), secret } });
    }
    if (answer.status === 0) return { ok: false, code: 'ADDRESS_UNREACHABLE' };
    const body = asRecord(answer.body);
    if (answer.status !== 200 || body.ok !== true || typeof body.id !== 'string') {
      return { ok: false, code: typeof body.code === 'string' ? body.code : 'REQUEST_REFUSED' };
    }
    state.outgoing.push({ id: body.id, name: input.name, address, secret, fp: answer.fingerprint, scheme, startedAt: now() });
    save();
    notify('request-sent');
    return { ok: true, contact: { name: input.name, state: 'requested', address } };
  };

  const dropOutgoing = (request: OutgoingRequest, reason: string) => {
    state.outgoing = state.outgoing.filter((entry) => entry !== request);
    save();
    notify(reason);
  };

  const pollOutgoing = async (request: OutgoingRequest) => {
    if (now() - request.startedAt > CONTACT_REQUEST_TTL_MS) {
      dropOutgoing(request, 'request-expired');
      return;
    }
    if (request.error) return;
    const scheme = request.scheme ?? 'https';
    const answer = await deps.http({
      method: 'GET',
      url: `${scheme}://${request.address}${CONTACT_REQUEST_PATH}/${encodeURIComponent(request.id)}?secret=${encodeURIComponent(request.secret)}`,
    });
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
    if (body.state !== 'accepted' || typeof body.key !== 'string') return;
    const key = body.key;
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
      return { ...link, url: candidates.urls[candidates.index]! };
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
    const offers = state.offers.filter((offer) => now() - offer.at <= CONTACT_REQUEST_TTL_MS);
    // FR-MSG-008 AC-10 (D-008): the receiver dropped an unanswered offer by now, or its decline was lost.
    const unanswered = state.offersSent.filter((sent) => now() - sent.at > SENT_OFFER_TAKE_BACK_MS);
    for (const sent of unanswered) takeBackOffer(sent.node);
    if (unanswered.length > 0) notify('request-expired');
    if (kept.length === state.incoming.length && offers.length === state.offers.length) return;
    state.incoming = kept;
    state.offers = offers;
    save();
  };

  const receiveRequest = (call: ContactRequestCall) => {
    const body = asRecord(call.body);
    const fromNode = body.fromNode;
    const secret = body.secret;
    if (typeof fromNode !== 'string' || !PEER_NAME_PATTERN.test(fromNode) || sameName(fromNode, myName())
      || typeof secret !== 'string' || secret.length < SECRET_MIN || secret.length > SECRET_MAX) {
      return { status: 400, body: { ok: false, code: 'INVALID_REQUEST' } };
    }
    // Review H1/M2: a request never replaces a contact or a request that is already waiting.
    if (isContact(fromNode)) return { status: 409, body: { ok: false, code: 'NAME_TAKEN' } };
    const pending = pendingIncoming();
    // FR-MSG-008 AC-10 (FND-211, FND-410): accepting would replace the contact key I offered that node and it acknowledged.
    if (holdsAcknowledgedKey(fromNode) || pending.some((entry) => sameName(entry.fromNode, fromNode))) {
      return { status: 409, body: { ok: false, code: 'REQUEST_PENDING' } };
    }
    if (call.remoteAddress && pending.filter((entry) => entry.fromAddress === call.remoteAddress).length >= MAX_PENDING_PER_ADDRESS) {
      return { status: 429, body: { ok: false, code: 'TOO_MANY_REQUESTS' } };
    }
    const request: IncomingRequest = {
      id: random(),
      fromNode,
      ...(call.remoteAddress ? { fromAddress: call.remoteAddress } : {}),
      secretHash: sha256(secret),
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
    return { status: 200, body: { ok: true, id: request.id, name: myName() } };
  };

  const answerPoll = (id: string, secret: string | undefined) => {
    const request = state.incoming.find((entry) => entry.id === id);
    if (!request || secret === undefined || !sameHash(request.secretHash, sha256(secret))) {
      return { status: 404, body: { ok: false, code: 'NOT_FOUND' } };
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
    // FR-MSG-008 AC-10 (FND-410): this key replaces an unacknowledged offer's, which must not take it back later.
    endAwaiting(request.fromNode);
    notify('contact-added');
    return { status: 200, body: { ok: true, state: 'accepted', name: myName(), key } };
  };

  const handleContactRequest = async (call: ContactRequestCall) => {
    if (call.method === 'POST' && call.path === CONTACT_REQUEST_PATH) return receiveRequest(call);
    const prefix = `${CONTACT_REQUEST_PATH}/`;
    const id = call.path.startsWith(prefix) ? decodedSegment(call.path.slice(prefix.length)) : undefined;
    if (call.method === 'GET' && id !== undefined) return answerPoll(id, call.query.secret);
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
    const offers = state.offers.filter((offer) => sameName(offer.fromNode, name));
    if (!link && !keyHolder && outgoing.length === 0 && incoming.length === 0 && offers.length === 0) return { ok: false, code: 'CONTACT_NOT_FOUND' };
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
    state.offers = state.offers.filter((offer) => !offers.includes(offer));
    state.consents = state.consents.filter((node) => node !== name.toLowerCase());
    endAwaiting(name);
    delete state.lastSeen[name.toLowerCase()];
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

  /** FR-MSG-008 AC-10 (CC-502): a sent offer is to `node`, whatever the letter case it is written in. */
  const sentTo = (sent: SentOffer, node: string) => sent.node === node.toLowerCase();

  const awaitsAcceptance = (node: string) => state.offersSent.some((sent) => sentTo(sent, node));

  const markAwaiting = (node: string, unconfirmed = false) => {
    const sent: SentOffer = { node: node.toLowerCase(), at: now(), ...(unconfirmed ? { unconfirmed: true as const } : {}) };
    state.offersSent = [...state.offersSent.filter((entry) => !sentTo(entry, node)), sent];
    save();
  };

  const endAwaiting = (node: string) => {
    state.offersSent = state.offersSent.filter((sent) => !sentTo(sent, node));
    unconfirmedOfferKeys.delete(node.toLowerCase());
    save();
  };

  /** FR-MSG-008 AC-10 (FND-410): the contact key I gave that node is one it acknowledged receiving, or one it already uses. */
  const holdsAcknowledgedKey = (node: string) =>
    holdsContactKey(node) && !state.offersSent.some((sent) => sentTo(sent, node) && sent.unconfirmed === true);

  /** FR-MSG-008 AC-10 (D-008): the offer to `node` is over without acceptance; the key I issued for it goes too. */
  const takeBackOffer = (node: string) => {
    const holder = contactKeyHolder(node);
    if (holder !== undefined) deps.keys.revokeContact(holder);
    endAwaiting(node);
  };

  // @req FR-MSG-008 AC-10
  const giveConsent = (node: string) => {
    if (hasConsent(node)) return;
    state.consents.push(node.toLowerCase());
    save();
  };

  /** FR-MSG-008 AC-10 (FND-501): the contact link an offer turns my link to its sender into, or why convertLink refuses it. */
  const conversionOf = (offer: ContactOffer, removeMcpLink: boolean):
    | { ok: false; code: string }
    | { ok: true; link?: PeerLinkEntry; keep?: PeerLinkEntry; next: PeerLinkEntry } => {
    const link = findLink(offer.fromNode);
    if (link && link.kind === undefined && !removeMcpLink) return { ok: false, code: 'MCP_LINK_FIRST' };
    const keep = link !== undefined && link.kind !== undefined ? link : undefined;
    const url = keep?.url ?? offer.urls[0];
    if (url === undefined) return { ok: false, code: 'LAN_OFF' };
    const fingerprint = keep ? keep.tlsFingerprintSha256 : normalizeFingerprint(offer.fp);
    const next: PeerLinkEntry = {
      name: keep?.name ?? offer.fromNode,
      url,
      accessKey: offer.key,
      enabled: true,
      kind: 'contact',
      ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
    };
    return { ok: true, link, keep, next };
  };

  /**
   * Turns my link to the offer's sender into a contact link with the offered key: a messenger link
   * keeps its address, an MCP remote link only goes when the user asked (removeMcpLink), and with no
   * link the sender's company-network address is dialed. Runs inside `serially`.
   */
  // @req FR-MSG-008 AC-10
  const convertLink = async (offer: ContactOffer, removeMcpLink: boolean): Promise<NetResult> => {
    const conversion = conversionOf(offer, removeMcpLink);
    if (!conversion.ok) return { ok: false, code: conversion.code };
    const { link, keep, next } = conversion;
    const saved = await saveLinks([...links().filter((entry) => entry !== link), next]);
    if (!saved.ok) return saved;
    if (!keep) setCandidates(next.name, offer.urls);
    state.offers = state.offers.filter((entry) => entry !== offer);
    giveConsent(offer.fromNode);
    save();
    notify('contact-added');
    return { ok: true };
  };

  const acceptRequest: MessengerNet['acceptRequest'] = (id, options = {}) => {
    const offer = state.offers.find((entry) => entry.id === id);
    return offer ? serially(() => convertLink(offer, options.removeMcpLink === true)) : decide(id, 'accepted');
  };

  const declineRequest: MessengerNet['declineRequest'] = async (id) => {
    const offer = state.offers.find((entry) => entry.id === id);
    if (!offer) return decide(id, 'declined');
    state.offers = state.offers.filter((entry) => entry !== offer);
    save();
    notify('request-declined');
    // FR-MSG-008 AC-10 (D-008): the sender takes back the key it issued. Best effort: the offer is gone here either way,
    // so the answer is not awaited (FND-205); a silent sender would hold the decline for the whole peer-call timeout.
    void deps.peers.call({ peer: offer.fromNode, tool: MESSENGER_CONTACT_OFFER_ANSWER_TOOL, arguments: { state: 'declined' }, scopes: [] })
      .catch(() => undefined);
    return { ok: true };
  };

  // @req FR-MSG-008 AC-10
  const addParticipantContact: MessengerNet['addParticipantContact'] = async (node) => {
    if (!PEER_NAME_PATTERN.test(node) || sameName(node, myName())) return { ok: false, code: 'INVALID_INPUT' };
    giveConsent(node);
    const waiting = state.offers.find((offer) => sameName(offer.fromNode, node));
    if (waiting && !isMcpLink(node)) {
      const converted = await serially(() => convertLink(waiting, false));
      return converted.ok ? { ok: true, via: 'offer' } : converted;
    }
    // Only over a connection authenticated with a messenger key bound to that name.
    const inbound = connectedInbound(node);
    if (isContact(node) || !inbound) return { ok: true, via: 'none' };
    // FR-MSG-008 AC-10 (FND-302): its connection came with the fixed MCP key (review K2: no offer over it); that MCP remote link
    // to this PC must go first.
    if (hellos.get(node)?.messengerKey === false) return { ok: false, code: 'PEER_HAS_MCP_LINK' };
    if (hellos.get(node)?.messengerKey !== true) return { ok: true, via: 'none' };
    // FR-MSG-008 AC-10 (FND-211): a key the receiver acknowledged stays the one it holds; no second offer replaces it.
    if (holdsAcknowledgedKey(inbound.name)) return { ok: true, via: 'peer', ...(awaitsAcceptance(inbound.name) ? { state: 'pending' } : {}) };
    return offerContactKey(inbound.name);
  };

  /** FR-MSG-008 AC-10 (D-008): sends `node` a contact key over its connection; a refused offer takes the key back. */
  const offerContactKey = async (node: string): Promise<NetResult> => {
    // FR-MSG-008 AC-10 (FND-202): no contact scope before the receiver consents by connecting with the key. An offer
    // whose call ended without an answer goes again with its key (FND-410): the receiver may hold a copy.
    const key = unconfirmedOfferKeys.get(node.toLowerCase()) ?? deps.keys.issueContactKey(node, { pending: true });
    const { urls, fp } = connectInfo();
    const answer = await deps.peers.call({ peer: node, tool: MESSENGER_CONTACT_OFFER_TOOL, arguments: { name: myName(), key, urls, fp }, scopes: [] });
    if (answer.ok === false) {
      // FR-MSG-008 AC-10 (FND-403): the call may have reached the receiver, which may hold the offer; the key waits for
      // its acceptance, a decline or the take-back. Only the receiver's own refusal takes it back at once.
      // A call that never left (sent: false, FND-410) reached no one, so it is taken back like a refusal.
      if (OFFER_OUTCOME_UNKNOWN_CODES.has(String(answer.code)) && answer.sent !== false) {
        unconfirmedOfferKeys.set(node.toLowerCase(), key);
        markAwaiting(node, true);
      } else {
        deps.keys.revokeContact(node);
        endAwaiting(node);
      }
      return { ok: false, code: typeof answer.code === 'string' ? answer.code : 'REQUEST_REFUSED' };
    }
    if (answer.state === 'pending') markAwaiting(node);
    else endAwaiting(node);
    notify('contact-added');
    return { ok: true, via: 'peer', ...(typeof answer.state === 'string' ? { state: answer.state } : {}) };
  };

  // @req FR-MSG-008 AC-10
  const receiveContactOfferAnswer: MessengerNet['receiveContactOfferAnswer'] = async (fromNode, args) => {
    // Only over the receiver's own connection, authenticated with a messenger key bound to it: a fixed MCP key may claim any name.
    if (!connectedInbound(fromNode) || hellos.get(fromNode)?.messengerKey !== true || !awaitsAcceptance(fromNode) || args.state !== 'declined') {
      return { ok: false, code: 'INVALID_REQUEST' };
    }
    takeBackOffer(fromNode);
    notify('request-declined');
    return { ok: true };
  };

  // @req FR-MSG-008 AC-10
  const receiveContactOffer: MessengerNet['receiveContactOffer'] = (fromNode, args) => serially(async (): Promise<NetResult> => {
    const key = args.key;
    // Only over my own link to the sender: a caller that dialed me (a shared fixed key) could claim any name.
    const overMyLink = deps.peers.list().some((peer) => peer.direction === 'outbound' && peer.name === fromNode && peer.state === 'connected');
    if (!overMyLink || typeof args.name !== 'string' || !sameName(args.name, fromNode) || typeof key !== 'string' || key === '') {
      return { ok: false, code: 'INVALID_REQUEST' };
    }
    const urls = Array.isArray(args.urls) ? args.urls.filter((url): url is string => typeof url === 'string' && isAllowedPeerUrl(url)) : [];
    const offer: ContactOffer = { id: random(), fromNode, key, urls, fp: typeof args.fp === 'string' ? args.fp : '', at: now() };
    if (hasConsent(fromNode) && !isMcpLink(fromNode)) {
      const conversion = conversionOf(offer, false);
      if (!conversion.ok) return { ok: false, code: conversion.code };
      // FR-MSG-008 AC-10 (FND-501): converting restarts my link to the sender, the one this answer goes back over. The
      // conversion runs next on the chain a turn later, so the answer leaves first; a failed one leaves the offer as a card.
      void serially(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
        const converted = await convertLink(offer, false);
        if (!converted.ok) holdOffer(offer);
      });
      return { ok: true, state: 'converted' };
    }
    holdOffer(offer);
    return { ok: true, state: 'pending' };
  });

  /** FR-MSG-008 AC-10: the offer waits as a contact request card until the user accepts or declines it. */
  const holdOffer = (offer: ContactOffer) => {
    state.offers = [...state.offers.filter((entry) => !sameName(entry.fromNode, offer.fromNode)), offer];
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
    const fingerprint = normalizeFingerprint(input.fp);
    const link: PeerLinkEntry = {
      name: input.hostNode,
      url: urls[0]!,
      accessKey: input.token,
      enabled: true,
      kind: 'room',
      ...(fingerprint ? { tlsFingerprintSha256: fingerprint } : {}),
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
    renameMe,
    connectionCode,
    redeemCode,
    addContactByAddress,
    removeContact,
    acceptRequest,
    declineRequest,
    addParticipantContact,
    receiveContactOffer,
    receiveContactOfferAnswer,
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
  const empty: ContactsFile = { outgoing: [], incoming: [], candidates: {}, lastSeen: {}, offers: [], consents: [], offersSent: [] };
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
    offers: Array.isArray(parsed.offers) ? parsed.offers as ContactOffer[] : [],
    consents: Array.isArray(parsed.consents) ? parsed.consents.filter((node): node is string => typeof node === 'string') : [],
    offersSent: Array.isArray(parsed.offersSent)
      ? parsed.offersSent.filter((sent): sent is SentOffer => typeof asRecord(sent).node === 'string' && typeof asRecord(sent).at === 'number')
      : [],
  };
}
