// FR-MCP-016..FR-MCP-019 (#233): the MCP peer link. One WebSocket, opened by the dialer, carries
// requests both ways. This module holds the protocol -- handshake, heartbeat, timeout, reconnect,
// the per-link message queue with sequence numbers, results as acknowledgements, and duplicate
// suppression -- over a transport-neutral socket, so it runs on a fake clock in tests.
// The WebSocket transport is peerWsTransport.ts.
import { randomUUID } from 'node:crypto';
import {
  isMcpQueuedTool,
  MCP_MESSAGE_SEND_TOOL,
  MCP_TERMINAL_INPUT_TOOL,
  PEER_QUEUED_TOOL_REFUSED,
  type McpQueuedTool,
} from '../McpPeerTools.js';
import {
  answerPeerChallenge,
  createPeerChallenge,
  openSecrets,
  readHelloProof,
  sealSecrets,
  type LinkCipher,
  type PeerChallenge,
  type PeerFacts,
  type PeerHelloProof,
} from './peerKeyExchange.js';
import {
  effectivePeerTimeoutMs,
  PEER_NAME_PATTERN,
  type PeerLinkEntry,
  type PeerLinkKind,
  type PeerLinkSettings,
} from './peerLinkSettings.js';

export interface PeerClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const systemPeerClock: PeerClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as NodeJS.Timeout),
};

export interface PeerSocket {
  send(text: string): void;
  close(): void;
  /** SEC-MSG-004 AC-2/AC-3: the hello was accepted, so the limits of a connection without one no longer apply. */
  authenticated?(): void;
}

export interface PeerDialHandlers {
  /** FR-MCP-024 AC-3: the certificate of an unpinned link, reported before onOpen. */
  onCertificate?(fingerprint: string): void;
  /** `challenge`: what the acceptor wants the key proved against; none from a server before SEC-MSG-003. */
  onOpen(challenge?: string): void;
  onText(text: string): void;
  onClose(reason?: string): void;
}

export interface PeerAcceptHandlers {
  onText(text: string): void;
  onClose(reason?: string): void;
}

/** Who a request that arrived over a link runs as (FR-MCP-019 AC-5). */
export interface PeerActor {
  type: 'mcp-peer';
  peer: string;
  scopes: string[];
  /** The most this link allows, whatever the caller asked for (FR-MSG-009 AC-2 judges room-only links by it). */
  linkScopes: string[];
}

export type PeerResult = Record<string, unknown>;

/** `offersNewKey`: the hello earned the key that follows the one it proved (SEC-MSG-003 AC-6). */
export type PeerHelloResult = { ok: true; scopes: string[]; offersNewKey?: true } | { ok: false; code: string };

export interface PeerLinkManagerDeps {
  clock?: PeerClock;
  random?: () => number;
  createEpoch?: () => string;
  dial: (link: PeerLinkEntry, handlers: PeerDialHandlers) => PeerSocket;
  /**
   * FR-MCP-016 AC-4: checks the key a dialer sent in hello. `node` is the name the hello carries,
   * so a messenger key can be bound to the node that first used it (FR-MSG-008/009).
   */
  authenticate: (key: string, request: unknown, node: string) => Promise<PeerHelloResult>;
  /** SEC-MSG-003 AC-1: the same check of a dialer that proves its key instead of sending it. Left out, no challenge is given. */
  authenticateProof?: (proof: PeerHelloProof, request: unknown, node: string) => Promise<PeerHelloResult>;
  /** SEC-MSG-003 AC-4: a dialed link proved this key for the first time; the caller saves that its key is never sent again. */
  onKeyProven?: (accessKey: string) => void;
  /**
   * SEC-MSG-003 AC-6: the dialed `link` agreed on `newKey` to follow its key; the caller saves it on the link and applies the
   * settings. Resolves true only when it is on disk: the remote then forgets the key before it.
   */
  onKeyReplaced?: (link: PeerLinkEntry, newKey: string) => Promise<boolean>;
  /** SEC-MSG-003 AC-6: the dialer of this hello saved the key it was offered. */
  onNewKeyKept?: (hello: PeerHelloProof) => void;
  /** A link came up. `remoteNode` is the name the remote calls itself (its hello or welcome). */
  onConnected?: (info: { name: string; direction: 'outbound' | 'inbound'; remoteNode: string }) => void;
  /** A dial of this server was refused with bye before the link came up. */
  onRefused?: (info: PeerRefusal) => void;
  /** A link that came up (onConnected) went down. */
  onDisconnected?: (info: { name: string; direction: 'outbound' | 'inbound' }) => void;
  /** Runs an MCP tool for a request that arrived over a link. */
  callTool: (tool: string, args: Record<string, unknown>, actor: PeerActor) => Promise<PeerResult>;
  /** FR-MCP-024 AC-3: an unpinned link met its certificate at `url`; the caller saves it on the link. */
  onFingerprintLearned?: (name: string, url: string, fingerprint: string) => void;
  audit?: (event: Record<string, unknown>) => void;
}

/**
 * The kind of the link that refused a hello with PEER_NAME_IN_USE: a messenger link (contact,
 * room) or a link without a messenger kind (none). A bye without it, from a server not yet
 * upgraded, and every other refusal read as unknown.
 */
export type PeerRefusingKind = 'contact' | 'room' | 'none' | 'unknown';

export interface PeerRefusal {
  code: string;
  /** The name of this server's link whose dial was refused. */
  name: string;
  refusingKind: PeerRefusingKind;
}

export type PeerLinkState = 'connecting' | 'connected' | 'disconnected';
export type PeerMessageStatus = 'queued' | 'sent' | 'delivered' | 'failed' | 'expired' | 'unknown';

export interface PeerStatus {
  name: string;
  direction: 'outbound' | 'inbound';
  state: PeerLinkState;
  queued: number;
  lastError?: string;
  connectedAt?: string;
  /** @req SEC-MSG-003 AC-3: the key of this connection crossed the network in plain text (an older server, without TLS). */
  keyInClear?: true;
}

export interface PeerMessageView {
  messageId: string;
  peer: string;
  seq: number;
  status: PeerMessageStatus;
  result?: PeerResult;
}

export interface PeerLinkManager {
  start(): void;
  stop(): void;
  applySettings(settings: PeerLinkSettings): void;
  /** SEC-MSG-003: what a new connection must prove its key against; undefined when proofs are not checked here. */
  createChallenge(): PeerChallenge | undefined;
  /** `challenge`: the one the transport gave the dialer; without it only a hello with the key is taken. */
  accept(socket: PeerSocket, request: unknown, challenge?: PeerChallenge): PeerAcceptHandlers;
  hasPeer(name: string): boolean;
  /** FR-MCP-022: this server's name. */
  nodeName(): string;
  /** tool: the queued tool to run on the remote (FR-MCP-023 AC-5); message.send when left out. */
  sendMessage(input: { peer: string; tool?: McpQueuedTool; args: Record<string, unknown>; scopes: string[]; hasKeys: boolean }): Promise<PeerResult>;
  call(input: { peer: string; tool: string; arguments: Record<string, unknown>; scopes: string[] }): Promise<PeerResult>;
  list(): PeerStatus[];
  messageStatus(messageId: string): PeerMessageView | undefined;
  /**
   * Closes every link a remote opened through the MCP listener; they must authenticate again (MCP key
   * rotated, MCP settings saved). Links that came in over the messenger LAN listener stay (FR-MCP-016 AC-9).
   */
  dropInbound(): void;
  /** Closes the link a remote named `name` opened here (its key was revoked). Outbound links follow the settings. */
  dropPeer(name: string): void;
}

/** FR-MCP-019 AC-2: how long a send waits for its result before answering "queued". */
export const PEER_SEND_WAIT_MS = 3_000;
/** FR-MCP-019 AC-4. */
export const PEER_CALL_TIMEOUT_MS = 30_000;
/** FR-MCP-016 AC-4. */
export const PEER_HELLO_WAIT_MS = 10_000;
/** FR-MCP-017 AC-1: the shortest heartbeat interval either side will use. */
export const PEER_MIN_HEARTBEAT_MS = 1_000;
/** FR-MCP-017 AC-3. */
export const PEER_BACKOFF_MIN_MS = 1_000;
export const PEER_BACKOFF_MAX_MS = 30_000;
const PEER_BACKOFF_JITTER = 0.2;
/** FR-MCP-018 AC-7. */
const PEER_MESSAGE_HISTORY = 500;
/** FR-MCP-018 AC-4: results remembered per sender epoch, and sender epochs remembered. */
const INBOX_RESULTS = 64;
const INBOX_EPOCHS = 64;
const PROTOCOL_VERSION = 1;
const PEER_TOOL_PREFIX = 'buildergate.peer.';

type Frame = Record<string, unknown> & { t: string };

interface Connection {
  socket: PeerSocket;
  role: 'dialer' | 'acceptor';
  ready: boolean;
  closed: boolean;
  peer?: Peer;
  /** FR-MCP-019 AC-5: scopes a request arriving on this connection may use at most. */
  linkScopes: () => string[];
  heartbeatMs: number;
  heartbeatTimer?: unknown;
  watchTimer?: unknown;
  request: unknown;
  helloSeen?: boolean;
  /** Acceptor: what the hello must prove its key against. */
  challenge?: PeerChallenge;
  /** Dialer: checks the welcome that answers a hello with a proof. */
  confirm?: NonNullable<ReturnType<typeof answerPeerChallenge>>['confirm'];
  /** Both sides proved the key: seals the keys sent inside calls. */
  cipher?: LinkCipher;
  /** Acceptor: the hello that was offered a new key, until the dialer says it saved it. */
  offered?: PeerHelloProof;
  /** Dialer: done when the new key was saved and confirmed, or could not be saved. */
  keepingKey?: Promise<void>;
  keyInClear?: boolean;
}

interface OutboxEntry {
  messageId: string;
  peer: string;
  seq: number;
  tool: McpQueuedTool;
  args: Record<string, unknown>;
  scopes: string[];
  bytes: number;
  status: PeerMessageStatus;
  sentOn?: Connection;
  result?: PeerResult;
  expiryTimer?: unknown;
  waiters: Array<() => void>;
}

interface PendingCall {
  resolve: (result: PeerResult) => void;
  timer: unknown;
}

interface Peer {
  name: string;
  /**
   * FR-MCP-018 AC-1: the sender epoch of this peer's queue. A new Peer (a link turned off and on,
   * removed and added) gets a new one, so its sequence restarting at 1 is not taken as a duplicate.
   */
  epoch: string;
  direction: 'outbound' | 'inbound';
  link?: PeerLinkEntry;
  /** FR-MCP-024 AC-3: a certificate remembered in memory and not yet saved with the settings. */
  unsavedFingerprint?: string;
  /** SEC-MSG-003 AC-6: the key agreed on to follow the link's, used once the settings carry it. */
  newKey?: string;
  conn?: Connection;
  dialing?: Connection;
  state: PeerLinkState;
  lastError?: string;
  connectedAt?: number;
  outbox: OutboxEntry[];
  nextSeq: number;
  backoffMs: number;
  waitLongest: boolean;
  retryTimer?: unknown;
  calls: Map<string, PendingCall>;
  /** Runs incoming messages one at a time (FR-MCP-018 AC-3). */
  runChain: Promise<unknown>;
}

interface InboxBox {
  last: number;
  results: Map<number, Promise<PeerResult>>;
}

export function createPeerLinkManager(deps: PeerLinkManagerDeps, initial: PeerLinkSettings): PeerLinkManager {
  const clock = deps.clock ?? systemPeerClock;
  const random = deps.random ?? Math.random;
  const createEpoch = deps.createEpoch ?? randomUUID;
  const peers = new Map<string, Peer>();
  const messages = new Map<string, OutboxEntry>();
  const finished: string[] = [];
  const inbox = new Map<string, InboxBox>();
  let settings = initial;
  let started = false;

  const audit = (event: Record<string, unknown>) => deps.audit?.({ at: new Date(clock.now()).toISOString(), ...event });

  // -------------------------------------------------------------------------------------------
  // Peers

  const newPeer = (name: string, direction: Peer['direction'], link?: PeerLinkEntry): Peer => ({
    name,
    epoch: createEpoch(),
    direction,
    link,
    state: 'disconnected',
    outbox: [],
    nextSeq: 1,
    backoffMs: PEER_BACKOFF_MIN_MS,
    waitLongest: false,
    calls: new Map(),
    runChain: Promise.resolve(),
  });

  const syncLinks = () => {
    const wanted = new Map(settings.links.filter((link) => link.enabled).map((link) => [link.name, link]));
    for (const peer of [...peers.values()]) {
      if (peer.direction !== 'outbound') continue;
      const link = withKeyProven(peer, withUnsavedFingerprint(peer, wanted.get(peer.name)));
      if (!link) {
        removePeer(peer);
      } else if (peer.newKey === link.accessKey && sameLink({ ...peer.link!, accessKey: link.accessKey }, link)) {
        // @req SEC-MSG-003 AC-6: both sides know it already, so the connection stays.
        peer.link = link;
      } else if (!sameLink(peer.link!, link)) {
        peer.link = link;
        peer.unsavedFingerprint = undefined;
        restartOutbound(peer);
      }
    }
    for (const link of wanted.values()) {
      if (peers.get(link.name)?.direction === 'outbound') continue;
      const inbound = peers.get(link.name);
      if (inbound) dropConnection(inbound.conn);
      const peer = newPeer(link.name, 'outbound', link);
      if (inbound) {
        peer.outbox = inbound.outbox;
        peer.nextSeq = inbound.nextSeq;
      }
      peers.set(link.name, peer);
      if (started) dial(peer);
    }
  };

  /**
   * FR-MCP-024 AC-3 (review M3): a save made before the learned fingerprint reached the file carries
   * none, yet it is the same link -- keep the fingerprint rather than restart. Once a save carries
   * it, it is no longer pending, and a later save without it means "trust the new certificate".
   */
  const withUnsavedFingerprint = (peer: Peer, link: PeerLinkEntry | undefined): PeerLinkEntry | undefined => {
    const pending = peer.unsavedFingerprint;
    if (!link || pending === undefined) return link;
    if (link.tlsFingerprintSha256 === pending) {
      peer.unsavedFingerprint = undefined;
      return link;
    }
    return link.tlsFingerprintSha256 === undefined && link.url === peer.link?.url ? { ...link, tlsFingerprintSha256: pending } : link;
  };

  /** @req SEC-MSG-003 AC-4: a save made before the proof reached the file does not bring back sending the key. */
  const withKeyProven = (peer: Peer, link: PeerLinkEntry | undefined): PeerLinkEntry | undefined =>
    (link && peer.link?.requiresKeyProof && link.accessKey === peer.link.accessKey ? { ...link, requiresKeyProof: true } : link);

  const removePeer = (peer: Peer) => {
    peers.delete(peer.name);
    cancelRetry(peer);
    dropConnection(peer.dialing);
    dropConnection(peer.conn);
    for (const entry of [...peer.outbox]) finish(peer, entry, entry.sentOn || entry.status === 'sent' ? 'unknown' : 'expired');
  };

  const restartOutbound = (peer: Peer) => {
    cancelRetry(peer);
    dropConnection(peer.dialing);
    dropConnection(peer.conn);
    peer.backoffMs = PEER_BACKOFF_MIN_MS;
    if (started) dial(peer);
  };

  const cancelRetry = (peer: Peer) => {
    if (peer.retryTimer !== undefined) clock.clearTimeout(peer.retryTimer);
    peer.retryTimer = undefined;
  };

  /** Closes a connection and forgets it; its own close event then has nothing to undo. */
  const dropConnection = (conn: Connection | undefined) => {
    if (!conn) return;
    detach(conn);
    conn.socket.close();
  };

  // -------------------------------------------------------------------------------------------
  // Connections

  const send = (conn: Connection, frame: Record<string, unknown>) => {
    if (!conn.closed) conn.socket.send(JSON.stringify(frame));
  };

  /** What this server says about itself in hello and welcome. */
  const ownFacts = (epoch: string): PeerFacts => ({ node: settings.nodeName, epoch, heartbeatMs: settings.heartbeatMs });

  /** @req SEC-MSG-003 AC-1: sends a call or its result with the keys in `field` sealed when both sides can. */
  const sendCallFrame = (conn: Connection, frame: Frame & { id: string }, field: 'arguments' | 'result') => {
    if (!conn.cipher) return send(conn, frame);
    const { payload, sealed } = sealSecrets(conn.cipher, frame[field], sealContext(frame));
    send(conn, { ...frame, [field]: payload, ...(sealed ? { sealed } : {}) });
  };

  /** Puts sealed keys back into `field`; false when the frame carries some that cannot be read. */
  const openCallFrame = (conn: Connection, frame: Frame, field: 'arguments' | 'result'): boolean =>
    frame.sealed === undefined || (conn.cipher !== undefined && openSecrets(conn.cipher, frame[field], frame.sealed, sealContext(frame)));

  // @req SEC-MSG-003 AC-1 AC-4 AC-6
  /** Dialer: reads the proof in the answer to its hello, and takes what the answer brings; false when it proves nothing. */
  const takeAnswer = (conn: Connection, frame: Frame): boolean => {
    const peer = conn.peer!;
    const { node, epoch, heartbeatMs } = frame;
    if (typeof node !== 'string' || typeof epoch !== 'string' || typeof heartbeatMs !== 'number') return false;
    const answer = conn.confirm!({ node, epoch, heartbeatMs }, frame.proof, frame.newKey === true);
    if (!answer) return false;
    conn.cipher = answer.cipher;
    // Remembered here first, so a save that fails does not matter while this server runs.
    if (!peer.link!.requiresKeyProof) {
      peer.link = { ...peer.link!, requiresKeyProof: true };
      deps.onKeyProven?.(peer.link.accessKey);
    }
    if (answer.newKey !== undefined) conn.keepingKey = keepNewKey(conn, peer.link!, answer.newKey);
    return true;
  };

  /** Unlike the above, a new key is used only once it is saved: after a restart this server must not come with the old one. */
  const keepNewKey = async (conn: Connection, link: PeerLinkEntry, newKey: string): Promise<void> => {
    if (!deps.onKeyReplaced) return;
    const peer = conn.peer!;
    peer.newKey = newKey;
    if (await deps.onKeyReplaced(link, newKey)) return send(conn, { t: 'key-saved', sealed: conn.cipher!.seal('', KEY_SAVED_CONTEXT) });
    // The old key may be a token that ends soon, and the remote takes the new one also after this connection.
    clock.setTimeout(() => {
      if (started && peers.get(peer.name) === peer && peer.newKey === newKey && peer.link?.accessKey === link.accessKey) void keepNewKey(conn, link, newKey);
    }, KEY_SAVE_RETRY_MS);
  };

  /** Acceptor: the dialer saved the key it was offered; false for a frame that is not from it. */
  const receiveKeySaved = (conn: Connection, frame: Frame): boolean => {
    if (!conn.offered || conn.cipher?.open(frame.sealed, KEY_SAVED_CONTEXT) === undefined) return false;
    deps.onNewKeyKept?.(conn.offered);
    conn.offered = undefined;
    return true;
  };

  /** Gives up a dial for a reason that will not change by itself. */
  const refuseAcceptor = (conn: Connection, code: string) => {
    conn.peer!.lastError = code;
    conn.peer!.waitLongest = true;
    closeAndRetry(conn);
  };

  /** Closes a connection that broke; a dialer then tries again (FR-MCP-017 AC-3). */
  const closeAndRetry = (conn: Connection) => {
    const peer = conn.peer;
    const current = peer !== undefined && (peer.conn === conn || peer.dialing === conn);
    dropConnection(conn);
    if (peer && current && peer.direction === 'outbound' && peers.get(peer.name) === peer) scheduleRetry(peer);
  };

  const bye = (conn: Connection, code: string, detail: Record<string, unknown> = {}) => {
    send(conn, { t: 'bye', code, ...detail });
    closeAndRetry(conn);
  };

  const watch = (conn: Connection, ms: number) => {
    if (conn.watchTimer !== undefined) clock.clearTimeout(conn.watchTimer);
    conn.watchTimer = clock.setTimeout(() => {
      if (conn.closed) return;
      audit({ event: 'peer.timeout', peer: conn.peer?.name, role: conn.role });
      if (conn.peer) conn.peer.lastError = 'PEER_TIMEOUT';
      closeAndRetry(conn);
    }, ms);
  };

  const beat = (conn: Connection) => {
    conn.heartbeatTimer = clock.setTimeout(() => {
      if (conn.closed) return;
      send(conn, { t: 'hb' });
      beat(conn);
    }, conn.heartbeatMs);
  };

  /** Stops a connection's timers and unlinks it from its peer; the socket is left to the caller. */
  const detach = (conn: Connection) => {
    if (conn.closed) return;
    conn.closed = true;
    if (conn.heartbeatTimer !== undefined) clock.clearTimeout(conn.heartbeatTimer);
    if (conn.watchTimer !== undefined) clock.clearTimeout(conn.watchTimer);
    const peer = conn.peer;
    if (!peer) return;
    if (peer.dialing === conn) peer.dialing = undefined;
    if (peer.conn !== conn) return;
    peer.conn = undefined;
    peer.state = 'disconnected';
    peer.connectedAt = undefined;
    for (const entry of peer.outbox) entry.sentOn = undefined;
    for (const [id, pending] of peer.calls) {
      clock.clearTimeout(pending.timer);
      pending.resolve({ ok: false, code: 'PEER_DISCONNECTED', peer: peer.name });
      peer.calls.delete(id);
    }
    audit({ event: 'peer.disconnected', peer: peer.name, direction: peer.direction });
    deps.onDisconnected?.({ name: peer.name, direction: peer.direction });
    forgetIfIdle(peer);
  };

  /** An inbound peer that is gone and has nothing queued is forgotten, so "name/..." is local again. */
  const forgetIfIdle = (peer: Peer) => {
    if (peer.direction === 'inbound' && !peer.conn && peer.outbox.length === 0 && peers.get(peer.name) === peer) {
      peers.delete(peer.name);
    }
  };

  /** The transport reports the socket closed. A connection this side already dropped is detached and stays put. */
  const onClosed = (conn: Connection) => {
    if (!conn.closed) closeAndRetry(conn);
  };

  const becomeReady = (conn: Connection, peer: Peer, remoteHeartbeatMs: number, remoteNode: string) => {
    conn.ready = true;
    conn.peer = peer;
    conn.heartbeatMs = Math.max(PEER_MIN_HEARTBEAT_MS, Math.min(settings.heartbeatMs, remoteHeartbeatMs));
    if (peer.dialing === conn) peer.dialing = undefined;
    peer.conn = conn;
    peer.state = 'connected';
    peer.connectedAt = clock.now();
    peer.lastError = undefined;
    peer.backoffMs = PEER_BACKOFF_MIN_MS;
    peer.waitLongest = false;
    watch(conn, effectivePeerTimeoutMs(settings));
    beat(conn);
    audit({ event: 'peer.connected', peer: peer.name, direction: peer.direction });
    flush(peer);
    deps.onConnected?.({ name: peer.name, direction: peer.direction, remoteNode });
  };

  const dial = (peer: Peer) => {
    const link = peer.link!;
    if (!link.accessKey) {
      // FR-MCP-020 AC-2: a key that could not be read here (another machine) is asked for again.
      peer.state = 'disconnected';
      peer.lastError = 'PEER_KEY_MISSING';
      return;
    }
    const conn: Connection = {
      socket: { send: () => {}, close: () => {} },
      role: 'dialer',
      ready: false,
      closed: false,
      peer,
      linkScopes: () => dialedLinkScopes(link.kind, settings.inboundScopes),
      heartbeatMs: settings.heartbeatMs,
      request: undefined,
    };
    peer.dialing = conn;
    peer.state = 'connecting';
    const handlers: PeerDialHandlers = {
      onCertificate: (fingerprint) => {
        if (conn.closed || peer.link?.tlsFingerprintSha256 !== undefined) return;
        // Remembered here first, so the save that follows is not a change of the link (no reconnect).
        peer.link = { ...peer.link!, tlsFingerprintSha256: fingerprint };
        peer.unsavedFingerprint = fingerprint;
        audit({ event: 'peer.certificate.remembered', peer: peer.name });
        deps.onFingerprintLearned?.(peer.name, link.url, fingerprint);
      },
      // @req SEC-MSG-003 AC-1 AC-3 AC-4
      onOpen: (challenge) => {
        if (conn.closed) return;
        if (challenge === undefined && peer.link!.requiresKeyProof) return refuseAcceptor(conn, 'PEER_KEY_PROOF_REQUIRED');
        const facts = ownFacts(peer.epoch);
        const answer = challenge === undefined ? undefined : answerPeerChallenge(challenge, link.accessKey, facts);
        if (challenge !== undefined && !answer) return refuseAcceptor(conn, 'PEER_PROTOCOL_ERROR');
        conn.confirm = answer?.confirm;
        conn.keyInClear = !answer && new URL(link.url).protocol === 'ws:';
        send(conn, { t: 'hello', v: PROTOCOL_VERSION, ...facts, ...(answer ? answer.fields : { key: link.accessKey }) });
        watch(conn, effectivePeerTimeoutMs(settings));
      },
      onText: (text) => receive(conn, text),
      onClose: (reason) => {
        if (!conn.closed && !conn.ready && reason) {
          peer.lastError = reason;
          // FR-MCP-017 AC-4: a certificate that is not the pinned one will not change by itself.
          peer.waitLongest = reason === 'PEER_TLS_FINGERPRINT_MISMATCH';
        }
        onClosed(conn);
      },
    };
    const socket = tryDial(link, handlers);
    if (typeof socket === 'string') {
      peer.lastError = socket;
      closeAndRetry(conn);
      return;
    }
    conn.socket = socket;
  };

  const tryDial = (link: PeerLinkEntry, handlers: PeerDialHandlers): PeerSocket | string => {
    try {
      return deps.dial(link, handlers);
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };

  const scheduleRetry = (peer: Peer) => {
    if (!started || peer.retryTimer !== undefined) return;
    peer.state = 'disconnected';
    const base = peer.waitLongest ? PEER_BACKOFF_MAX_MS : peer.backoffMs;
    const delay = Math.round(base * (1 + (random() * 2 - 1) * PEER_BACKOFF_JITTER));
    peer.backoffMs = Math.min(peer.backoffMs * 2, PEER_BACKOFF_MAX_MS);
    peer.retryTimer = clock.setTimeout(() => {
      peer.retryTimer = undefined;
      if (peers.get(peer.name) === peer && started) dial(peer);
    }, delay);
  };

  const accept = (socket: PeerSocket, request: unknown, challenge?: PeerChallenge): PeerAcceptHandlers => {
    const conn: Connection = {
      socket,
      role: 'acceptor',
      ready: false,
      closed: false,
      linkScopes: () => [],
      heartbeatMs: settings.heartbeatMs,
      request,
      challenge,
    };
    watch(conn, PEER_HELLO_WAIT_MS);
    return {
      onText: (text) => receive(conn, text),
      onClose: () => onClosed(conn),
    };
  };

  const handleHello = async (conn: Connection, frame: Frame) => {
    const node = frame.node;
    if (frame.v !== PROTOCOL_VERSION || typeof node !== 'string' || !PEER_NAME_PATTERN.test(node)
      || typeof frame.epoch !== 'string' || !isPositiveInt(frame.heartbeatMs)) {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    // @req SEC-MSG-003 AC-1 AC-2: the proof counts for this connection's challenge only.
    const proven = conn.challenge && readHelloProof(conn.challenge, frame, { node, epoch: frame.epoch, heartbeatMs: frame.heartbeatMs as number });
    const key = frame.key;
    if (!proven && typeof key !== 'string') {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    // @req FR-MCP-016 AC-10
    // A hello under my own name is myself (or a twin): refuse it before the key check, so a
    // one-time pairing token is not spent and I never become my own contact.
    if (node.toLowerCase() === settings.nodeName.toLowerCase()) {
      audit({ event: 'peer.self_hello', node });
      bye(conn, 'PEER_NAME_IS_SELF');
      return;
    }
    // Stop the hello wait while the key is checked; the check has no time limit of its own.
    if (conn.watchTimer !== undefined) clock.clearTimeout(conn.watchTimer);
    const auth = await (proven ? deps.authenticateProof!(proven.proof, conn.request, node) : deps.authenticate(key as string, conn.request, node));
    if (conn.closed) return;
    if (!auth.ok) {
      audit({ event: 'peer.auth_failed', node, code: auth.code });
      bye(conn, auth.code);
      return;
    }
    conn.socket.authenticated?.();
    // The first proof of a key may earn a new one (SEC-MSG-003 AC-6). A refusal below brings it too: by the time the reason
    // for it is gone, a token may have run out.
    const offersNewKey = auth.offersNewKey === true;
    const answerAs = (epoch: string) => {
      const facts = ownFacts(epoch);
      const answer = proven?.welcome(facts, offersNewKey);
      return { cipher: answer?.cipher, fields: { ...facts, ...(answer ? { proof: answer.proof } : {}), ...(offersNewKey ? { newKey: true } : {}) } };
    };
    // FR-MSG-008 AC-9: names compare without case, as the messenger compares them.
    const outbound = [...peers.values()].find((candidate) => candidate.direction === 'outbound' && candidate.name.toLowerCase() === node.toLowerCase());
    if (outbound) {
      // @req FR-MSG-008 AC-15
      const kind = outbound.link?.kind ?? 'none';
      if (!offersNewKey) return bye(conn, 'PEER_NAME_IN_USE', { kind });
      const { cipher, fields } = answerAs(outbound.epoch);
      conn.cipher = cipher;
      conn.offered = proven!.proof;
      send(conn, { t: 'bye', code: 'PEER_NAME_IN_USE', kind, ...fields });
      // Stays open for the dialer's key-saved: it may drop this link for good and never use the key, which must end the token.
      watch(conn, PEER_HELLO_WAIT_MS);
      return;
    }
    const existing = peers.get(node);
    const peer = existing ?? newPeer(node, 'inbound');
    if (peer.conn) dropConnection(peer.conn);
    peers.set(node, peer);
    const scopes = [...auth.scopes];
    conn.linkScopes = () => scopes;
    const { cipher, fields } = answerAs(peer.epoch);
    conn.cipher = cipher;
    if (offersNewKey) conn.offered = proven!.proof;
    conn.keyInClear = !proven && isRecord(conn.request) && conn.request.encrypted === false;
    send(conn, { t: 'welcome', v: PROTOCOL_VERSION, ...fields });
    becomeReady(conn, peer, frame.heartbeatMs as number, node);
  };

  const receive = (conn: Connection, text: string) => {
    if (conn.closed) return;
    const frame = parseFrame(text);
    if (!frame) {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    if (!conn.ready) {
      receiveBeforeReady(conn, frame);
      return;
    }
    watch(conn, effectivePeerTimeoutMs(settings));
    const peer = conn.peer!;
    switch (frame.t) {
      case 'hb':
        return;
      case 'bye':
        peer.lastError = typeof frame.code === 'string' ? frame.code : 'PEER_CLOSED';
        closeAndRetry(conn);
        return;
      case 'msg':
        receiveMessage(conn, peer, frame);
        return;
      case 'msg-result':
        receiveMessageResult(peer, frame);
        return;
      case 'call':
        void receiveCall(conn, peer, frame);
        return;
      case 'call-result':
        receiveCallResult(conn, peer, frame);
        return;
      case 'key-saved':
        if (!receiveKeySaved(conn, frame)) bye(conn, 'PEER_PROTOCOL_ERROR');
        return;
      default:
        bye(conn, 'PEER_PROTOCOL_ERROR');
    }
  };

  const receiveBeforeReady = (conn: Connection, frame: Frame) => {
    if (conn.role === 'acceptor') {
      if (conn.offered) {
        receiveKeySaved(conn, frame);
        closeAndRetry(conn);
        return;
      }
      if (frame.t !== 'hello' || conn.helloSeen) {
        bye(conn, 'PEER_PROTOCOL_ERROR');
        return;
      }
      conn.helloSeen = true;
      void handleHello(conn, frame);
      return;
    }
    const peer = conn.peer!;
    if (frame.t === 'bye') {
      const code = typeof frame.code === 'string' ? frame.code : 'PEER_CLOSED';
      peer.lastError = code;
      // @req FR-MCP-017 AC-4 AC-6
      peer.waitLongest = code === 'PEER_AUTH_FAILED' || code === 'PEER_NAME_IN_USE' || code === 'PEER_NAME_IS_SELF';
      if (conn.confirm && frame.newKey === true && takeAnswer(conn, frame)) void conn.keepingKey?.then(() => onClosed(conn));
      else closeAndRetry(conn);
      deps.onRefused?.({ code, name: peer.name, refusingKind: refusingKindOf(code, frame.kind) });
      return;
    }
    if (frame.t !== 'welcome' || !isPositiveInt(frame.heartbeatMs)) {
      peer.lastError = 'PEER_PROTOCOL_ERROR';
      closeAndRetry(conn);
      return;
    }
    const remoteNode = typeof frame.node === 'string' ? frame.node : peer.name;
    // @req SEC-MSG-003 AC-1: a server that cannot prove it knows the key gets nothing over this link.
    if (conn.confirm && !takeAnswer(conn, frame)) return refuseAcceptor(conn, 'PEER_AUTH_FAILED');
    becomeReady(conn, peer, frame.heartbeatMs as number, remoteNode);
  };

  // -------------------------------------------------------------------------------------------
  // Messages out (FR-MCP-018)

  const flush = (peer: Peer) => {
    const conn = peer.conn;
    if (!conn) return;
    for (const entry of peer.outbox) {
      if (entry.sentOn === conn) continue;
      entry.sentOn = conn;
      entry.status = 'sent';
      send(conn, {
        t: 'msg', epoch: peer.epoch, seq: entry.seq, args: entry.args, scopes: entry.scopes,
        ...(entry.tool === MCP_MESSAGE_SEND_TOOL ? {} : { tool: entry.tool }),
      });
    }
  };

  const finish = (peer: Peer, entry: OutboxEntry, status: PeerMessageStatus, result?: PeerResult) => {
    const index = peer.outbox.indexOf(entry);
    if (index >= 0) peer.outbox.splice(index, 1);
    if (entry.expiryTimer !== undefined) clock.clearTimeout(entry.expiryTimer);
    entry.status = status;
    entry.result = result;
    entry.sentOn = undefined;
    finished.push(entry.messageId);
    while (finished.length > PEER_MESSAGE_HISTORY) messages.delete(finished.shift()!);
    for (const waiter of entry.waiters.splice(0)) waiter();
    forgetIfIdle(peer);
  };

  const view = (entry: OutboxEntry): PeerResult => {
    const base = { messageId: entry.messageId, peer: entry.peer, seq: entry.seq };
    switch (entry.status) {
      case 'delivered':
        return { ok: true, status: 'delivered', ...base, result: entry.result };
      case 'failed':
        return { ok: false, status: 'failed', code: asString(entry.result?.code) ?? 'PEER_REMOTE_FAILED', ...base, result: entry.result };
      case 'expired':
        return { ok: false, status: 'expired', code: 'PEER_MESSAGE_EXPIRED', ...base };
      case 'unknown':
        return { ok: false, status: 'unknown', code: 'PEER_MESSAGE_UNKNOWN', ...base };
      default:
        return { ok: true, status: 'queued', ...base };
    }
  };

  const sendMessage: PeerLinkManager['sendMessage'] = async (input) => {
    const peer = peers.get(input.peer);
    if (!peer) return { ok: false, code: 'PEER_NOT_FOUND', peer: input.peer };
    const bytes = Buffer.byteLength(JSON.stringify(input.args));
    const queuedBytes = peer.outbox.reduce((sum, entry) => sum + entry.bytes, 0);
    if (peer.outbox.length >= settings.maxQueuedMessages || queuedBytes + bytes > settings.maxQueuedBytes) {
      return { ok: false, code: 'PEER_QUEUE_FULL', peer: peer.name, queued: peer.outbox.length };
    }
    const entry: OutboxEntry = {
      messageId: randomUUID(),
      peer: peer.name,
      seq: peer.nextSeq++,
      tool: input.tool ?? MCP_MESSAGE_SEND_TOOL,
      args: input.args,
      scopes: [...input.scopes],
      bytes,
      status: 'queued',
      waiters: [],
    };
    const ttl = input.hasKeys ? Math.min(settings.keyQueueTtlMs, settings.queueTtlMs) : settings.queueTtlMs;
    entry.expiryTimer = clock.setTimeout(() => {
      const owner = peers.get(entry.peer);
      if (owner && owner.outbox.includes(entry)) finish(owner, entry, entry.status === 'sent' ? 'unknown' : 'expired');
    }, ttl);
    messages.set(entry.messageId, entry);
    peer.outbox.push(entry);
    flush(peer);
    if (!peer.conn) return view(entry);
    return new Promise<PeerResult>((resolve) => {
      const timer = clock.setTimeout(() => {
        entry.waiters = entry.waiters.filter((waiter) => waiter !== done);
        resolve(view(entry));
      }, PEER_SEND_WAIT_MS);
      const done = () => {
        clock.clearTimeout(timer);
        resolve(view(entry));
      };
      entry.waiters.push(done);
    });
  };

  const receiveMessageResult = (peer: Peer, frame: Frame) => {
    if (frame.epoch !== peer.epoch || !isPositiveInt(frame.seq)) return;
    const entry = peer.outbox.find((candidate) => candidate.seq === frame.seq);
    if (!entry) return;
    const result = asRecord(frame.result);
    finish(peer, entry, result.ok === false ? 'failed' : 'delivered', result);
  };

  // -------------------------------------------------------------------------------------------
  // Messages in (FR-MCP-018 AC-3/AC-4)

  const receiveMessage = (conn: Connection, peer: Peer, frame: Frame) => {
    if (typeof frame.epoch !== 'string' || !isPositiveInt(frame.seq) || !isRecord(frame.args)) {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    const seq = frame.seq as number;
    const box = inboxFor(peer.name, frame.epoch);
    const reply = (result: PeerResult) => {
      const current = peer.conn;
      if (current) send(current, { t: 'msg-result', epoch: frame.epoch, seq, result });
    };
    if (seq <= box.last) {
      const prior = box.results.get(seq);
      if (prior) void prior.then(reply);
      else reply({ ok: true, status: 'duplicate' });
      return;
    }
    box.last = seq;
    const actor: PeerActor = { type: 'mcp-peer', peer: peer.name, scopes: intersect(conn.linkScopes(), frame.scopes), linkScopes: conn.linkScopes() };
    // FR-MCP-011 AC-8: message.send tags the text from the peerSender it carries. FR-MCP-023 AC-5: a
    // frame may name terminal.input; nothing else runs from the queue.
    const args = frame.args as Record<string, unknown>;
    const tool = queuedToolOf(frame.tool, args);
    const run = tool
      ? peer.runChain.then(() => runTool(tool, args, actor))
      : Promise.resolve<PeerResult>({ ok: false, code: 'PEER_UNKNOWN_TOOL', tool: asString(frame.tool) });
    peer.runChain = run;
    box.results.set(seq, run);
    while (box.results.size > INBOX_RESULTS) box.results.delete(box.results.keys().next().value!);
    void run.then(reply);
  };

  /**
   * The queued tool a msg frame runs. A frame with no tool comes from a server older than
   * FR-MCP-023: its keys-only messages now belong to terminal.input. An unknown tool runs nothing.
   */
  const queuedToolOf = (tool: unknown, args: Record<string, unknown>): McpQueuedTool | undefined => {
    if (tool === undefined) return args.keys !== undefined && args.prompt === undefined ? MCP_TERMINAL_INPUT_TOOL : MCP_MESSAGE_SEND_TOOL;
    return isMcpQueuedTool(tool) ? tool : undefined;
  };

  const inboxFor = (peerName: string, senderEpoch: string): InboxBox => {
    const key = `${peerName}\u0000${senderEpoch}`;
    let box = inbox.get(key);
    if (!box) {
      box = { last: 0, results: new Map() };
      inbox.set(key, box);
      while (inbox.size > INBOX_EPOCHS) inbox.delete(inbox.keys().next().value!);
    }
    return box;
  };

  const runTool = async (tool: string, args: Record<string, unknown>, actor: PeerActor): Promise<PeerResult> => {
    audit({ event: 'peer.request', peer: actor.peer, tool });
    try {
      return asRecord(await deps.callTool(tool, args, actor));
    } catch (error) {
      return { ok: false, code: 'PEER_REMOTE_ERROR', message: error instanceof Error ? error.message : String(error) };
    }
  };

  // -------------------------------------------------------------------------------------------
  // Calls (FR-MCP-019 AC-4/AC-6)

  const call: PeerLinkManager['call'] = async (input) => {
    const peer = peers.get(input.peer);
    if (!peer) return { ok: false, code: 'PEER_NOT_FOUND', peer: input.peer };
    const conn = peer.conn;
    if (!conn) return { ok: false, code: 'PEER_DISCONNECTED', peer: peer.name };
    const id = randomUUID();
    return new Promise<PeerResult>((resolve) => {
      const timer = clock.setTimeout(() => {
        peer.calls.delete(id);
        resolve({ ok: false, code: 'PEER_CALL_TIMEOUT', peer: peer.name });
      }, PEER_CALL_TIMEOUT_MS);
      peer.calls.set(id, { resolve, timer });
      sendCallFrame(conn, { t: 'call', id, tool: input.tool, arguments: input.arguments, scopes: input.scopes }, 'arguments');
    });
  };

  const receiveCall = async (conn: Connection, peer: Peer, frame: Frame) => {
    if (typeof frame.id !== 'string' || typeof frame.tool !== 'string' || !openCallFrame(conn, frame, 'arguments')) {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    const result = frame.tool.startsWith(PEER_TOOL_PREFIX)
      ? { ok: false, code: 'PEER_RELAY_REFUSED', message: 'buildergate.peer.* cannot be called over a link' }
      // FR-MCP-011 AC-8: the queued tools arrive only as msg frames.
      : isMcpQueuedTool(frame.tool) ? { ...PEER_QUEUED_TOOL_REFUSED }
      : await runTool(frame.tool, asRecord(frame.arguments), {
        type: 'mcp-peer',
        peer: peer.name,
        scopes: intersect(conn.linkScopes(), frame.scopes),
        linkScopes: conn.linkScopes(),
      });
    const current = peer.conn;
    if (current) sendCallFrame(current, { t: 'call-result', id: frame.id, result }, 'result');
  };

  const receiveCallResult = (conn: Connection, peer: Peer, frame: Frame) => {
    const pending = typeof frame.id === 'string' ? peer.calls.get(frame.id) : undefined;
    if (!pending) return;
    if (!openCallFrame(conn, frame, 'result')) {
      bye(conn, 'PEER_PROTOCOL_ERROR');
      return;
    }
    peer.calls.delete(frame.id as string);
    clock.clearTimeout(pending.timer);
    pending.resolve(asRecord(frame.result));
  };

  // -------------------------------------------------------------------------------------------

  syncLinks();

  return {
    start: () => {
      if (started) return;
      started = true;
      for (const peer of peers.values()) if (peer.direction === 'outbound' && !peer.conn && !peer.dialing) dial(peer);
    },
    stop: () => {
      started = false;
      for (const peer of peers.values()) {
        cancelRetry(peer);
        dropConnection(peer.dialing);
        dropConnection(peer.conn);
      }
    },
    applySettings: (next) => {
      const renamed = next.nodeName !== settings.nodeName;
      settings = next;
      syncLinks();
      if (renamed) for (const peer of peers.values()) if (peer.direction === 'outbound') restartOutbound(peer);
    },
    createChallenge: () => (deps.authenticateProof ? createPeerChallenge() : undefined),
    accept,
    hasPeer: (name) => peers.has(name),
    nodeName: () => settings.nodeName,
    dropInbound: () => {
      for (const peer of [...peers.values()]) {
        if (peer.direction === 'inbound' && !cameThroughLanListener(peer.conn)) dropConnection(peer.conn);
      }
    },
    dropPeer: (name) => {
      const peer = peers.get(name);
      if (peer?.direction === 'inbound') dropConnection(peer.conn);
    },
    sendMessage,
    call,
    list: () => [...peers.values()].map((peer) => ({
      name: peer.name,
      direction: peer.direction,
      state: peer.state,
      queued: peer.outbox.length,
      ...(peer.lastError ? { lastError: peer.lastError } : {}),
      ...(peer.connectedAt !== undefined ? { connectedAt: new Date(peer.connectedAt).toISOString() } : {}),
      ...(peer.conn?.keyInClear ? { keyInClear: true as const } : {}),
    })),
    messageStatus: (messageId) => {
      const entry = messages.get(messageId);
      if (!entry) return undefined;
      return {
        messageId: entry.messageId,
        peer: entry.peer,
        seq: entry.seq,
        status: entry.status,
        ...(entry.result ? { result: entry.result } : {}),
      };
    },
  };
}

/**
 * The messenger LAN listener tags the upgrade request it hands to accept() with via: 'lan'
 * (lanListener.ts); requests from the MCP listener carry no tag.
 */
// @req FR-MCP-016 AC-9
export function acceptedThroughLanListener(request: unknown): request is Record<string, unknown> & { via: 'lan' } {
  return isRecord(request) && request.via === 'lan';
}

// @req FR-MCP-016 AC-9
function cameThroughLanListener(conn: Connection | undefined): boolean {
  return conn !== undefined && acceptedThroughLanListener(conn.request);
}

// @req FR-MSG-008 AC-15
function refusingKindOf(code: string, kind: unknown): PeerRefusingKind {
  if (code !== 'PEER_NAME_IN_USE') return 'unknown';
  return kind === 'contact' || kind === 'room' || kind === 'none' ? kind : 'unknown';
}

function sameLink(a: PeerLinkEntry, b: PeerLinkEntry): boolean {
  return a.url === b.url && a.accessKey === b.accessKey && a.tlsFingerprintSha256 === b.tlsFingerprintSha256;
}

/**
 * @req FR-MSG-009 AC-2 IR-MSG-001 AC-1: what the other side of a link this server dialed may reach. Over a room link the room
 * host reaches room tools only; over a messenger contact link it holds mcp:room besides the inbound scopes, as the side that
 * accepted the link gives it (CONTACT_SCOPES), so the room calls that check mcp:room answer in both directions.
 */
function dialedLinkScopes(kind: PeerLinkKind | undefined, inboundScopes: string[]): string[] {
  if (kind === 'room') return [ROOM_SCOPE];
  return kind === 'contact' ? [...inboundScopes, ROOM_SCOPE] : inboundScopes;
}

const ROOM_SCOPE = 'mcp:room';
/** What the seal of a key-saved frame is for. */
const KEY_SAVED_CONTEXT = 'key-saved';
const KEY_SAVE_RETRY_MS = 30_000;

/** FR-MCP-019 AC-5: the caller's scopes only narrow the link's. */
function intersect(linkScopes: string[], callerScopes: unknown): string[] {
  const caller = new Set(Array.isArray(callerScopes) ? callerScopes.filter((scope) => typeof scope === 'string') : []);
  return linkScopes.filter((scope) => caller.has(scope));
}

/** Binds sealed keys to their call and to its direction. */
const sealContext = (frame: Frame): string => `${frame.t}:${String(frame.id)}`;

function parseFrame(text: string): Frame | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return isRecord(value) && typeof value.t === 'string' ? value as Frame : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function isPositiveInt(value: unknown): boolean {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}
