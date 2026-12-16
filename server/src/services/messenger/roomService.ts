// FR-MSG-001..007, 009..012, 015 (server): the messenger rooms. The storage PC (host) numbers and
// keeps the log; member servers keep a copy, an outbox for messages the host has not numbered yet,
// and paste into their own sessions only (contract §2–§6, §10). This module knows nothing about
// WebSocket, Express or MCP: it talks to the world through the ports in RoomServiceDeps.
import { createHash, randomBytes } from 'node:crypto';
import { addOfflineReport, OFFLINE_WINDOW_MS } from './offlineReports.js';
import { BACKLOG_AGE_MS, ccBundle, ccOf, entranceNotice, displayMember, hasInvalidNameChars, isForSession, keptAsCc, numberedSinceJoin, planDelivery, senderLabel, stripControls, type PasteJob } from './delivery.js';
import { resolveMentions, resolveTargets, type MentionRoster } from './mentions.js';
import { resumeRoom, sequenceMessage } from './sequencing.js';
import { rebuildRoomFromLog, rebuiltRoomName } from './roomRebuild.js';
import type { INPUT_GATEWAY_DENIAL_CODES } from '../SessionInputGateway.js';
import type { AnswerLetter, Approval, DirectoryEntry, Invite, JoinedRoomOptions, PendingInvite, ReceiptEntry, RoomMeta, RoomRecord, RoomStore, Ticket } from './roomStore.js';
import {
  MESSENGER_SETTINGS_DEFAULTS, applyMessengerSettingsPatch, messengerSettingsView, messengerStorageDirs, withStorageDirectory,
  type MessengerSettings, type MessengerStorageDirs, type StorageKind,
} from './messengerSettings.js';
import path from 'node:path';
import type { BlobFs } from './blobFs.js';
import { BLOB_ID, type BlobOpenResult, type BlobReferences, type BlobStore } from './blobStore.js';
import { ATTACHMENTS_MAX, PEER_FILE_BYTES_MAX, SNIFF_BYTES, parseAttachments, sniffImageType, type Attachment } from './attachments.js';
import { createRoomFiles, type RoomFileFetched, type RoomFileState, type RoomFiles } from './roomFiles.js';
import { agentReadableFile, downloadDirectory, downloadName, saveAgentFile, type AgentFileHost } from './agentFiles.js';
import { createFileFetcher, FILE_CHUNK_BYTES, FILE_PEER_TOOLS, type FileFetchCode, type FileFetcher, type FileFetchResult } from './fileFetch.js';
import type { FileGrants } from './fileGrant.js';
import { ROOM_FILE_PATH, type FileHttpGet } from './fileHttp.js';
import {
  bytesToMove, checkChosenDirectory, checkMoveTarget, createMoveSlot, moveStorage, planMove, readStoreMarker, resolveStorage, writeStoreMarker,
  type MoveTarget, type StorageResolution, type TargetCheck,
} from './storageMove.js';
import {
  DEFAULT_HOLD_LIMIT, JOIN_CONTACT_TIMEOUT_MS, ROOM_NAME_MAX, roomVisibility, sameNode, sessionMemberId,
  type ContactLetter, type JoinCard, type JoinContactPerson,
  type DirectoryRequest, type JoinMode, type Room, type RoomMessage, type RoomSession, type RoomVisibility, type SenderKind, type SessionAgent, type SystemEvent,
} from './types.js';

type Rec = Record<string, unknown>;
type Fail = { ok: false; code: string; [key: string]: unknown };

// @req FR-MSG-035 AC-3 FR-MSG-039 AC-2
/** What openRoomFile answers for a room file that is here; whoever opened it releases it. */
export type OpenedRoomFile = Extract<BlobOpenResult, { ok: true }> & { attachment: Attachment };

export interface RoomTransport {
  nodeName(): string;
  isConnected(node: string): boolean;
  call(node: string, tool: string, args: Rec): Promise<Rec>;
}

export interface LocalSession {
  sessionKey: string;
  name: string;
  /** The AI agent detected in the session now, or null. Room messages are pasted only where there is one. */
  agent: SessionAgent | null;
}

/** What this server pasted a message into, and why not elsewhere (FR-MSG-002 AC-4). */
interface PasteOutcome {
  pasted: string[];
  skipped: Record<string, string>;
}

export interface RoomNetPort {
  connectInfo(): { urls: string[]; fp: string };
  /** Answers { ok: false, code: 'ROOM_LINK_INVALID', ... } when the ticket cannot make a link. */
  ensureRoomLink(input: { hostNode: string; urls: string[]; fp: string; token: string }): Promise<Rec> | Rec | void;
  dropRoomLink(hostNode: string): void;
  isContact(node: string): boolean;
  /**
   * FR-MSG-020 AC-5: the contact scope of the public-room directory — nodes holding a contact key this server issued, and
   * the remote ends of this server's contact-kind links. Room-key links and MCP remote links (no messenger kind) are not in it,
   * nor a name whose current connection here came with the fixed MCP key. Read at each call.
   * Each name appears once, compared without case.
   */
  contactScope(): string[];
  /** FR-MSG-018 (FR-MSG-008 AC-10): my consent to that node; over a connection that already exists it also asks it ('peer', 'offer'). */
  addParticipantContact(node: string): Promise<Rec> | Rec;
  /** FR-MSG-018: I agreed to have that node as a contact before (an Add click or an acceptance). */
  consentsTo(node: string): boolean;
  /** FR-MSG-018 AC-14: contacts the user removed. */
  removedContacts(): string[];
  /** FR-MSG-018 AC-4, AC-5: a single-use connection code good for JOIN_CONTACT_TIMEOUT_MS; LAN_OFF without receiving. */
  relayCode(): { ok: true; code: string } | { ok: false; code: string };
  /** `expectName`: only a contact code naming that node is redeemed (AC-4: a participant passes on its own code). */
  redeemCode(code: string, expectName?: string): Promise<Rec> | Rec;
  /** FR-MSG-018 AC-7: why the link to that node fails, when known. */
  linkFailure(node: string): string | undefined;
  /** FR-MSG-018 AC-7: takes back a contact link to that node that never connected. */
  withdrawContactLink(node: string): Promise<Rec> | Rec;
}

export interface RoomKeysPort {
  issueRoomTicket(input: { roomId: string; invitee: string }): { token: string; expiresAt: string };
  revokeRoomKey(input: { roomId: string; node: string }): void;
  allowedRooms(node: string): string[] | 'all' | 'none';
}

export interface RoomServiceDeps {
  store: RoomStore;
  transport: RoomTransport;
  sessions: { list(): LocalSession[] };
  /** true when written; false for a write error; { ok:false, code } for a refusal (AGENT_NOT_READY, PASTE_MULTILINE_UNSUPPORTED, an input gateway code). */
  paster: { paste(sessionKey: string, text: string, submit: boolean): Promise<boolean | { ok: false; code: string }> };
  notify: (change: { roomId?: string; reason: string; move?: MoveEvent }) => void;
  /** FR-MSG-015: posts `text` to the webhook at `url`. */
  webhook?: (url: string, text: string) => Promise<void> | void;
  net?: RoomNetPort;
  keys?: RoomKeysPort;
  now?: () => Date;
  /** Seed for ids; random by default. */
  randomId?: () => string;
  sleep?: (ms: number) => Promise<void>;
  log?: (event: Rec) => void;
  /** @req FR-MSG-029 FR-MSG-030: the file store, its disk and what the start found; absent in tests that need no files. */
  storage?: RoomStoragePort;
  /** @req SEC-MSG-002 AC-2: the file grants this server issues (keys.json fileGrantKey). */
  grants: FileGrants;
  /** @req IR-MSG-001 AC-4 SEC-MSG-002 AC-7: the getter for another server's https file address, pinned to its fingerprint. */
  httpGet: FileHttpGet;
  /** @req FR-MSG-037 AC-2 FR-MSG-038 AC-4: the session folders agents send from and save into; absent where no agent has files. */
  agentFiles?: AgentFileHost;
}

export interface RoomStoragePort {
  fs: BlobFs;
  /** data/messenger, where settings.json and the state files stay. */
  dataDir: string;
  files: BlobStore;
  /** @req FR-MSG-030 AC-15: what resolveStorage answered at start. */
  status: StorageResolution;
}

/** @req FR-MSG-030 AC-12: a running move as the settings view and messenger:changed carry it. */
interface MoveView {
  kind: StorageKind;
  state: 'checking' | 'copying';
  copiedBytes: number;
  totalBytes: number;
}

/** @req FR-MSG-030 AC-12: a move as messenger:changed carries it, from its start to its end. */
export interface MoveEvent {
  kind: StorageKind;
  state: 'copying' | 'done' | 'failed';
  copiedBytes: number;
  totalBytes: number;
  error?: string;
}

/** @req FR-MSG-030 AC-8 AC-9: how the last move ended; the card shows the old path, whose copy was left there. */
type LastMove =
  | { kind: StorageKind; state: 'done'; from: string; to: string }
  | { kind: StorageKind; state: 'failed'; from: string; to: string; error: string; step: string };

/** A move updates the view at most this often between its first and last byte. */
const MOVE_PROGRESS_EVERY_MS = 250;

export const ROOM_PEER = {
  invite: 'buildergate.room.peer.invite',
  join: 'buildergate.room.peer.join',
  decline: 'buildergate.room.peer.decline',
  sync: 'buildergate.room.peer.sync',
  post: 'buildergate.room.peer.post',
  deliver: 'buildergate.room.peer.deliver',
  member: 'buildergate.room.peer.member',
  ticket: 'buildergate.room.peer.ticket',
  forwardInvite: 'buildergate.room.peer.forward-invite',
  adopt: 'buildergate.room.peer.adopt',
  hosted: 'buildergate.room.peer.hosted',
  receipt: 'buildergate.room.peer.receipt',
  approval: 'buildergate.room.peer.approval',
  hostOfflineReport: 'buildergate.room.peer.hostOfflineReport',
  directory: 'buildergate.room.peer.directory',
  /** FR-MSG-018: a join contacts letter (ask, answer, code) for the storage PC to pass on. */
  contact: 'buildergate.room.peer.contact',
  /** IR-MSG-001 AC-1 AC-2: a one-time file grant, and a piece of a file, for a member server. */
  fileGrant: FILE_PEER_TOOLS.grant,
  fileChunk: FILE_PEER_TOOLS.chunk,
} as const;

export const SYNC_INTERVAL_MS = 5_000;
/** @req FR-MSG-024 AC-4 AC-5 FR-MSG-011 AC-5: how long a member PC's send waits for the keeping PC to number the message. */
export const HOST_ANSWER_WAIT_MS = 1_000;
const SYNC_PAGE = 500;
/** @req FR-MSG-032 AC-8: peer frames stay under 1 MiB, so pages and batches are cut at this much encoded JSON as well. */
const PAGE_BYTES = 700 * 1024;
const NO_REFERENCES: BlobReferences = Object.freeze({ ready: () => false, isReferenced: () => false });
const JOIN_HISTORY = 200;
const PASTED_KEEP = 2_000;
const RECEIPTS_KEEP = 1_000;
const MOVE_SUGGEST_MS = 3_600_000;
const HOLD_LIMIT_MAX = 1_000;
const TEXT_MAX = 20_000;
const JOIN_WAIT_MS = 10_000;
const JOIN_WAIT_STEP_MS = 250;
/** FR-MSG-020: the most public rooms one storage PC can have listed here. */
const DIRECTORY_PER_HOST_MAX = 200;
const OFFLINE_CODES = new Set(['PEER_DISCONNECTED', 'PEER_NOT_FOUND', 'PEER_CALL_TIMEOUT']);
/** @req FR-MSG-036 AC-2: the keeping PC tries the copy again for messages this recent. */
const COPY_RETRY_MS = 7 * 24 * 3_600_000;
/** @req FR-MSG-036 AC-2: after a failed copy the next try of that file waits this long, doubling per failure up to the cap. */
const COPY_WAIT_FIRST_MS = 5_000;
const COPY_WAIT_MAX_MS = 10 * 60_000;
const BASE32 = 'abcdefghijklmnopqrstuvwxyz234567';

export interface RoomSummary {
  id: string;
  name: string;
  hostNode: string;
  isHost: boolean;
  hostOnline: boolean;
  lastAt: string;
  lastText: string;
  lastFrom: string;
  lastSeq: number;
  unread: number;
  /** H-4: unread messages that name me or one of my sessions. */
  mention: number;
  held: boolean;
  invitedPending: string[];
  /** M-2: people this server invited while the host was away (보내는 중). */
  invitesWaitingHost: string[];
  /** FR-MSG-020 AC-1. */
  visibility: RoomVisibility;
  /** FR-MSG-020 AC-14: joined from the directory, the person-only notice not closed yet. */
  joinNotice?: true;
  /** FR-MSG-036 AC-10: files of an adopted room this PC is still pulling; absent at zero. */
  filesPending?: number;
}

/** FR-MSG-020 AC-6: what a storage PC announces for a public room it holds — no names, no activity time. */
interface DirectoryAnnouncement {
  roomId: string;
  name: string;
  hostNode: string;
  people: number;
  joinMode: JoinMode;
}

/** FR-MSG-020 AC-15, AC-16: an announcement as received here, with this server's request state the storage PC added. */
type ReceivedAnnouncement = DirectoryAnnouncement & { request?: DirectoryRequest };

/** FR-MSG-020: a not-joined public room as the window lists it. */
export interface DirectoryView {
  roomId: string;
  name: string;
  hostNode: string;
  people: number;
  joinMode: JoinMode;
  hostOnline: boolean;
  announcedAt: string;
  isNew: boolean;
  request?: DirectoryRequest;
}

export type SendResult = {
  ok: true;
  messageId: string;
  seq: number | null;
  held: boolean;
  status: 'sequenced' | 'waiting-host';
  /** @req FR-MSG-024 AC-2: the planned count — every target session; what each really got is in the receipts. */
  delivery: { pasted: 0; waiting: number };
};

/** @req FR-MSG-024 AC-7: the id the web client gives a message it shows before the server has it. */
const CLIENT_MSG_ID = /^cm_[A-Za-z0-9]{8,40}$/u;

/**
 * @req FR-MSG-024 AC-10 AC-11: at most one write runs and at most one more waits; the waiting one reads the state when
 * it starts, so it carries every change made before. No lock: `queued` is swapped by reference.
 */
function coalescedWriter(write: () => Promise<void>, onError: (error: unknown) => void): () => Promise<void> {
  let tail: Promise<void> = Promise.resolve();
  let queued: Promise<void> | null = null;
  return () => {
    if (queued !== null) return queued;
    const run = tail.then(() => {
      queued = null;
      return write();
    }).catch(onError);
    queued = run;
    tail = run;
    return run;
  };
}

/**
 * Runs `work` once the work chained last under `key` has settled, with that work's value (undefined if it threw). Keys never
 * wait for each other; the stored chain never rejects.
 */
function chainAfter<T>(chains: Map<string, Promise<unknown>>, key: string, work: (previous: unknown) => Promise<T>): Promise<T> {
  const next = (chains.get(key) ?? Promise.resolve()).then(work);
  chains.set(key, next.catch(() => undefined));
  return next;
}

/** @req FR-MSG-030 AC-14: a new store id, for a moved directory or one chosen again without a marker. */
function newStoreId(): string {
  return `st_${randomBytes(8).toString('hex')}`;
}

function fail(code: string, extra: Rec = {}): Fail {
  return { ok: false, code, ...extra };
}

/** @req FR-MSG-030 AC-3: a settings patch that names a directory; it must name only that one key. Null for any other patch. */
function directoryChange(patch: unknown): { ok: true; kind: StorageKind; key: string; value: string } | Fail | null {
  const record = asRecord(patch);
  const key = ['filesDir', 'logsDir'].find((name) => Object.prototype.hasOwnProperty.call(record, name));
  if (key === undefined) return null;
  const value = record[key];
  if (Object.keys(record).length !== 1) return fail('VALIDATION_ERROR', { fieldErrors: { [key]: 'a directory is changed alone' } });
  if (typeof value !== 'string' || value.trim() === '') return fail('VALIDATION_ERROR', { reason: 'NOT_ABSOLUTE', fieldErrors: { [key]: 'NOT_ABSOLUTE' } });
  return { ok: true, kind: key === 'filesDir' ? 'files' : 'logs', key, value: value.trim() };
}

function asRecord(value: unknown): Rec {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Rec : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function base32(bytes: Uint8Array, length: number): string {
  let out = '';
  for (let i = 0; out.length < length; i += 1) out += BASE32[bytes[i % bytes.length]! % 32];
  return out;
}

function quoteName(name: string): string {
  return /^[^\s"@:]+$/u.test(name) ? name : `"${name}"`;
}

export class RoomService {
  private readonly records = new Map<string, RoomRecord>();
  private readonly logs = new Map<string, RoomMessage[]>();
  private readonly outboxes = new Map<string, RoomMessage[]>();
  /** FR-MSG-002 AC-4: receipts by room, then sequence number. */
  private readonly receipts = new Map<string, Map<number, ReceiptEntry>>();
  /** Session ids this server pasted each message into, by clientMsgId (settles when the pastes do). */
  private readonly localPastes = new Map<string, Promise<PasteOutcome>>();
  private invites: Invite[] = [];
  private approvals: Approval[] = [];
  /** FR-MSG-020 AC-19: public rooms contacts' storage PCs announced here, joined or not. */
  private directory: DirectoryEntry[] = [];
  /** @req FR-MSG-026 AC-3: replaced by reference, never changed in place. */
  private settings: MessengerSettings = MESSENGER_SETTINGS_DEFAULTS;
  /** @req FR-MSG-026 AC-3: settings patches, one after another; each starts from what the previous one left. */
  private readonly settingsPatches = new Map<string, Promise<unknown>>();
  private readonly chains = new Map<string, Promise<unknown>>();
  /** @req FR-MSG-024 AC-13 FR-MSG-025 AC-3: each room's last post to its keeping PC; the room's next post starts after it settles. */
  private readonly postChains = new Map<string, Promise<unknown>>();
  /** FR-MSG-004 AC-3/AC-6: pastes waiting per session (new, or refused for a moment and kept for a retry), in order. */
  private readonly pasteQueues = new Map<string, QueuedPaste[]>();
  private readonly draining = new Set<string>();
  /** FR-MSG-004 AC-6: sessions whose queue head was refused for a moment; tick() or the next paste retries them. */
  private readonly parked = new Set<string>();
  /** @req FR-MSG-040 AC-5: "<roomId>\n<sessionKey>" of the cc bundles queued and not settled yet. */
  private readonly ccFlushing = new Set<string>();
  /** FR-MSG-004 AC-10: pastes still to settle, by clientMsgId — not planned again, not summarized. */
  private readonly inFlight = new Map<string, number>();
  /** FR-MSG-004 AC-6: rooms loaded at start; their next delivery plans again what never settled (the retry queue is not stored). */
  private readonly replanAfterStart = new Set<string>();
  private readonly background = new Set<Promise<unknown>>();
  /** FR-MSG-018 AC-8: ids of join contacts letters received from each room's storage PC, acknowledged with the next sync. */
  private readonly mailAcks = new Map<string, string[]>();
  /** FR-MSG-001 AC-7: refused session removals already logged (`roomId|sessionId`). */
  private readonly removalFailLogged = new Set<string>();
  /** The full-state save persist() started last; start() awaits it. */
  private saving: Promise<unknown> = Promise.resolve();
  /** Directory writes, one after another (updateDirectory). */
  private directoryWrites: Promise<unknown> = Promise.resolve();
  private readonly saveState = coalescedWriter(
    () => this.deps.store.saveState(JSON.parse(JSON.stringify(this.stateSnapshot()))),
    (error) => this.log({ event: 'messenger.save.failed', message: error instanceof Error ? error.message : String(error) }),
  );
  /** @req FR-MSG-024 AC-11: one receipts writer per room, outside the room's serial chain. */
  private readonly receiptWriters = new Map<string, () => Promise<void>>();
  /** @req FR-MSG-024 AC-12: rooms whose periodic sync is running; a later run skips them. */
  private readonly syncing = new Set<string>();
  /** @req FR-MSG-010 AC-5: join answers of one room are taken one after another, by room id. */
  private readonly entering = new Map<string, Promise<unknown>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  /** @req FR-MSG-030 AC-16: why the store could not be used at start; null when it is in use. */
  private storageProblem: { reason: string; path: string } | null = null;
  /** @req FR-MSG-030 AC-11: the one running move, checked and set in one synchronous step. */
  private readonly moves = createMoveSlot<MoveView>();
  private lastMove: LastMove | null = null;
  private lastProgressAt = 0;
  /** A retry of a missing store that is running; a second one waits for it. */
  private retrying: Promise<Rec> | null = null;

  /** @req FR-MSG-035 AC-1: the room file index; null without a file store. */
  private readonly roomFiles: RoomFiles | null;
  /** @req FR-MSG-036 AC-4: one running fetch per id; null without a file store. */
  private readonly fetcher: FileFetcher | null;
  private readonly grants: FileGrants;
  /** @req FR-MSG-036 AC-10: per adopted room, the ids still being pulled. */
  private readonly filesPending = new Map<string, Set<string>>();
  /** @req FR-MSG-036 AC-2: per file id, how long the last failed copy waits and when the next try may start. Memory only. */
  private readonly copyWaits = new Map<string, { waitMs: number; nextAt: number }>();
  /** @req FR-MSG-036 AC-2: per file id, the copy now running, so a tick does not start a second one beside it. Memory only. */
  private readonly copying = new Map<string, Promise<void>>();

  constructor(private readonly deps: RoomServiceDeps) {
    this.grants = deps.grants;
    const files = deps.storage?.files;
    this.fetcher = files ? createFileFetcher({
      files,
      call: (node, tool, args) => deps.transport.call(node, tool, args),
      isConnected: (node) => deps.transport.isConnected(node),
      httpGet: deps.httpGet,
      maxFileBytes: () => this.settings.maxFileBytes,
    }) : null;
    // @req FR-MSG-036 AC-5: the fetcher port of the room files is fetchFile, asked in the D-083 order.
    this.roomFiles = files ? createRoomFiles({
      blobStore: files,
      maxFileBytes: () => this.settings.maxFileBytes,
      fetcher: { fetch: (roomId, id) => this.fetchOnDemand(roomId, id) },
    }) : null;
  }

  // ---------------------------------------------------------------------------------------------
  // Life cycle

  async start(): Promise<void> {
    const loaded = await this.deps.store.load();
    this.settings = loaded.settings;
    const status = this.deps.storage?.status;
    // @req FR-MSG-030 AC-16: no room is loaded, numbered or saved while the store is missing.
    if (status?.state === 'storage-unavailable') {
      this.storageProblem = { reason: status.reason, path: status.path };
      return;
    }
    await this.loadRooms(loaded);
  }

  private async loadRooms(loaded: Awaited<ReturnType<RoomStore['load']>>): Promise<void> {
    for (const record of loaded.rooms) {
      // @req FR-MSG-032 AC-2: a log line and an outbox line enter through the one attachment validator.
      const log = (await this.deps.store.readLog(record.room.id)).map(enteredMessage);
      const meta = loadedMeta(record.meta, log);
      this.records.set(record.room.id, { room: record.room, meta });
      this.replanAfterStart.add(record.room.id);
      this.logs.set(record.room.id, log);
      const outbox = (await this.deps.store.readOutbox(record.room.id)).map(enteredMessage);
      this.outboxes.set(record.room.id, outbox);
      this.roomFiles?.indexRoom(record.room.id, log, outbox);
      const stored = await this.deps.store.readReceipts(record.room.id);
      this.receipts.set(record.room.id, new Map(Object.entries(stored).map(([seq, entry]) => [Number(seq), entry])));
    }
    this.invites = loaded.invites;
    this.approvals = loaded.approvals;
    this.directory = await this.deps.store.readDirectory();
    await this.rebuildUnlistedRooms();
    // @req FR-MSG-035 AC-1 FR-MSG-028 AC-9: every log and outbox is indexed, so the file store may remove files now.
    this.roomFiles?.markReady();
  }

  /** FR-MSG-017 AC-4: rooms never leave rooms.json, so a log with no record means the file was lost. */
  private async rebuildUnlistedRooms(): Promise<void> {
    const self = this.self();
    const local = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session.name]));
    let rebuilt = 0;
    for (const roomId of await this.deps.store.listLogRooms()) {
      if (this.records.has(roomId)) continue;
      const log = (await this.deps.store.readLog(roomId)).map(enteredMessage);
      const stored = await this.deps.store.readReceipts(roomId);
      const record = rebuildRoomFromLog(roomId, log, self, {
        sessionName: (node, sessionKey) => (sameNode(node, self) ? local.get(sessionKey) : undefined),
        receipts: stored,
      });
      if (!record) continue;
      this.records.set(roomId, record);
      this.logs.set(roomId, log);
      const outbox = (await this.deps.store.readOutbox(roomId)).map(enteredMessage);
      this.outboxes.set(roomId, outbox);
      this.roomFiles?.indexRoom(roomId, log, outbox);
      this.receipts.set(roomId, new Map(Object.entries(stored).map(([seq, entry]) => [Number(seq), entry])));
      this.log({
        event: 'messenger.room.rebuilt', roomId, hostNode: record.room.hostNode, lastSeq: record.room.lastSeq,
        people: record.room.people.length, sessions: record.room.sessions.length, left: record.meta.left === true,
      });
      rebuilt += 1;
    }
    if (rebuilt > 0) {
      this.persist();
      await this.saving;
    }
  }

  /** FR-MSG-002 AC-3 (contract §3): sync every 5 s. */
  startLoop(intervalMs = SYNC_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => { void this.tick(); }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves when no background work (pushes, pastes, saves) is left. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.allSettled([...this.background]);
  }

  async tick(): Promise<void> {
    if (this.storageProblem) return;
    for (const record of this.records.values()) this.retryCopies(record);
    this.flushAgedCc();
    for (const sessionKey of [...this.parked]) this.startDrain(sessionKey);
    // @req FR-MSG-024 AC-12: rooms side by side, so one unreachable keeping PC delays no other room.
    await Promise.allSettled([...this.records.values()].map((record) => this.tickRoom(record)));
    await this.flushApprovals();
    for (const invite of this.invites.filter((candidate) => candidate.declined)) await this.flushDecline(invite);
    for (const invite of this.invites.filter((candidate) => candidate.accepting && !candidate.declined)) {
      if (this.deps.transport.isConnected(invite.room.hostNode)) await this.retryJoin(invite);
    }
  }

  /** @req FR-MSG-024 AC-12: one room's share of tick(); skipped while the room's previous run is still going. */
  private async tickRoom(record: RoomRecord): Promise<void> {
    const roomId = record.room.id;
    if (this.syncing.has(roomId)) return;
    this.syncing.add(roomId);
    try {
      if (record.meta.leavePending) await this.flushLeave(record);
      if (record.meta.left) return;
      await this.reconcileSessions(record);
      if (!this.isHost(record.room)) await this.syncRoom(roomId);
      if (record.meta.pendingInvites.length > 0) await this.flushInvites(roomId);
      this.pruneJoinCards(record);
      await this.flushContactOutbox(record);
      await this.settleJoinContacts(record);
      await this.answerWhenReceiving(record);
    } finally {
      this.syncing.delete(roomId);
    }
  }

  /** Contract §3: a link came up — sync the rooms it hosts, deliver what waited for it. */
  onLinkConnected(node: string): void {
    this.track((async () => {
      // FR-MSG-020 AC-4, AC-23: a contact link that comes up gets every public room held here, whatever made the link.
      await this.sendDirectorySnapshot(node);
      for (const record of [...this.records.values()]) {
        if (record.meta.leavePending && sameNode(record.room.hostNode, node)) await this.flushLeave(record);
        if (record.meta.left) continue;
        if (sameNode(record.room.hostNode, node) && !this.isHost(record.room)) await this.syncRoom(record.room.id);
        const waiting = record.meta.pendingInvites.some((pending) => sameNode(pending.needsTicket ? record.room.hostNode : pending.via ?? pending.invitee, node)
          || (pending.needsTicket && sameNode(pending.invitee, node)));
        if (waiting) await this.flushInvites(record.room.id);
        await this.flushContactOutbox(record);
        await this.settleJoinContacts(record);
      }
      await this.flushApprovals();
      for (const invite of this.invites.filter((candidate) => candidate.declined && sameNode(candidate.room.hostNode, node))) await this.flushDecline(invite);
      for (const invite of this.invites.filter((candidate) => candidate.accepting && sameNode(candidate.room.hostNode, node))) {
        await this.retryJoin(invite);
      }
    })());
  }

  // ---------------------------------------------------------------------------------------------
  // Views (contract §9)

  state() {
    const self = this.self();
    const rooms = this.visibleRecords().map((record) => this.summary(record))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt));
    const sessionRooms: Record<string, string[]> = {};
    for (const record of this.visibleRecords()) {
      for (const session of record.room.sessions) {
        if (!sameNode(session.node, self)) continue;
        (sessionRooms[session.sessionKey] ??= []).push(record.room.name);
      }
    }
    return {
      me: { name: self },
      hasWebhook: messengerSettingsView(this.settings).hasWebhook,
      rooms,
      invites: this.invites.filter((invite) => !invite.declined).map((invite) => ({
        id: invite.id, room: invite.room, invitedBy: invite.invitedBy, at: invite.at,
        ...(invite.message ? { message: invite.message } : {}),
        ...(invite.accepting ? { accepting: true } : {}),
        // FR-MSG-018 AC-1: an invitation lists the joined participants, so the dialog can ask before the join request.
        contactCandidates: this.contactCandidates(invite.room.people),
      })),
      joinCards: this.joinCardsView(),
      approvals: this.approvals.filter((approval) => {
        const record = this.records.get(approval.roomId);
        return record !== undefined && sameNode(record.room.createdBy, self) && (approval.remote === true || this.isHost(record.room));
      }).map(({ remote: _remote, notified: _notified, ...approval }) => ({ ...approval, roomName: this.records.get(approval.roomId)?.room.name ?? '' })),
      sessionRooms,
      directory: this.directoryView(),
      unread: {
        total: rooms.reduce((sum, room) => sum + room.unread, 0),
        mention: rooms.reduce((sum, room) => sum + room.mention, 0),
      },
    };
  }

  async getRoom(roomId: string, query: { before?: number; limit?: number }): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const limit = Math.min(Math.max(Math.trunc(query.limit ?? 50), 1), 200);
    const log = this.logOf(roomId);
    const before = query.before;
    const upTo = before === undefined ? log : log.filter((message) => (message.seq ?? 0) < before);
    const host = record.room.hostNode;
    return {
      ok: true,
      room: {
        ...record.room,
        // @req FR-MSG-040 AC-9: this PC's own "cc at once" choice, shown only here.
        sessions: this.sessionsWithAgents(record.room).map((session) => (sameNode(session.node, this.self())
          && (record.meta.ccImmediate ?? []).includes(session.sessionKey) ? { ...session, ccImmediate: true } : session)),
        isHost: this.isHost(record.room),
        invitedPending: invitedPending(record.room),
        ...(this.isHost(record.room) ? this.offlineSummary(record) : {}),
      },
      messages: this.withFileViews(roomId, this.withReceipts(roomId, upTo.slice(-limit))),
      host: {
        node: host,
        online: this.hostOnline(record.room),
        ...(record.meta.hostOfflineSince ? { offlineSince: record.meta.hostOfflineSince } : {}),
      },
      outbox: this.withFileViews(roomId, this.outboxOf(roomId)),
      joinContacts: this.joinContactsView(record),
    };
  }

  search(query: string): Rec {
    const q = query.trim().toLowerCase();
    if (!q) return { ok: true, rooms: [], messages: [] };
    const records = this.visibleRecords();
    const messages: Rec[] = [];
    for (const record of records) {
      for (const message of this.logOf(record.room.id)) {
        if (message.text.toLowerCase().includes(q)) {
          messages.push({ roomId: record.room.id, roomName: record.room.name, seq: message.seq, text: message.text });
        }
      }
    }
    return {
      ok: true,
      rooms: records.filter((record) => record.room.name.toLowerCase().includes(q)).map((record) => ({ id: record.room.id, name: record.room.name })),
      messages: messages.slice(-50),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // UI operations (contract §9)

  async createRoom(input: { name: unknown; sessions: unknown; people: unknown; message?: unknown; visibility?: unknown }): Promise<Rec> {
    // @req FR-MSG-030 AC-15 AC-16: no room is made, numbered or logged while the store is missing.
    const refused = this.storageRefusal();
    if (refused) return refused;
    const name = typeof input.name === 'string' ? input.name.trim() : '';
    if (name.length < 1 || name.length > ROOM_NAME_MAX) return fail('VALIDATION_ERROR', { fieldErrors: { name: `1 to ${ROOM_NAME_MAX} characters` } });
    if (hasInvalidNameChars(name)) return fail('NAME_INVALID_CHAR', { fieldErrors: { name: 'no control characters, ] or |' } });
    // @req FR-MSG-020 AC-1
    const visibility = input.visibility === undefined ? 'public' : parseVisibility(input.visibility);
    if (visibility === null) return fail('VALIDATION_ERROR', { fieldErrors: { visibility: 'public or hidden' } });
    const self = this.self();
    const choices = sessionChoices(input.sessions);
    const sessions = this.localSessions(choices.map((choice) => choice.sessionKey));
    if ('code' in sessions) return sessions;
    const enterOf = new Map(choices.map((choice) => [choice.sessionKey, choice.enter]));
    const people = [...new Set(strings(input.people).filter((node) => !sameNode(node, self)))];
    const now = this.nowIso();
    const room: Room = {
      id: this.newRoomId(), name, hostNode: self, createdBy: self, createdAt: now,
      settings: { invitePolicy: 'auto', holdLimit: DEFAULT_HOLD_LIMIT, visibility },
      people: [{ node: self, joinedAt: now, state: 'joined' }],
      sessions: sessions.map((session) => ({ ...this.sessionEntry(self, session), enter: enterOf.get(session.sessionKey) ?? true })),
      agentRun: 0, held: false, lastSeq: 0,
    };
    // FR-MSG-018 AC-13: the creator is never a newcomer; people who join later are asked on their own screens.
    const record: RoomRecord = { room, meta: { ...metaWithSettledLog([]), joinContacts: { asked: true } } };
    this.records.set(room.id, record);
    this.logs.set(room.id, []);
    this.outboxes.set(room.id, []);
    const message = asString(input.message)?.trim() || undefined;
    await this.serial(room.id, async () => {
      const added: RoomMessage[] = [];
      for (const node of people) {
        const result = this.hostAddInvitee(record, node, self, message);
        if (!result.ok) continue;
        added.push(...result.messages);
        record.meta.pendingInvites.push({ invitee: node, invitedBy: self, ...(message ? { message } : {}), ...this.ticketFor(record, node) });
      }
      await this.hostAppend(record, added);
    });
    this.track(this.flushInvites(room.id));
    return { ok: true, room: this.summary(record) };
  }

  // @req FR-MSG-024 AC-7 FR-MSG-032 AC-6 AC-7
  async postFromUi(roomId: string, text: unknown, options: { clientMsgId?: unknown; attachments?: unknown; cc?: unknown } = {}): Promise<SendResult | Fail> {
    const refused = this.storageRefusal();
    if (refused) return refused;
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const { clientMsgId } = options;
    if (clientMsgId !== undefined && (typeof clientMsgId !== 'string' || !CLIENT_MSG_ID.test(clientMsgId))) {
      return fail('VALIDATION_ERROR', { fieldErrors: { clientMsgId: 'cm_ and 8 to 40 letters or digits' } });
    }
    const files = await this.restAttachments(options.attachments);
    if (!files.ok) return files;
    return this.send(record, text, [], { kind: 'human' }, clientMsgId, files.attachments, strings(options.cc));
  }

  /**
   * @req FR-MSG-032 AC-2 AC-7: the REST entries name a stored file; size, mime and kind come from the store and its first bytes,
   * the name, the pixel size and the preview from the request, and the whole entry passes the one validator.
   */
  private async restAttachments(raw: unknown): Promise<{ ok: true; attachments: Attachment[] } | Fail> {
    if (raw === undefined) return { ok: true, attachments: [] };
    if (!Array.isArray(raw)) return fail('VALIDATION_ERROR', { fieldErrors: { attachments: 'a list of files' } });
    if (raw.length > ATTACHMENTS_MAX) return fail('TOO_MANY_FILES');
    const limitBytes = this.settings.maxFileBytes;
    const entries: Rec[] = [];
    for (const value of raw) {
      const entry = asRecord(value);
      const id = entry.id;
      if (typeof id !== 'string' || !BLOB_ID.test(id)) return fail('VALIDATION_ERROR', { fieldErrors: { attachments: 'file ids of 64 hex characters' } });
      const stored = await this.storedFile(id);
      if (!stored) return fail('FILE_NOT_FOUND', { fileId: id });
      if (stored.size > limitBytes) return fail('FILE_TOO_LARGE', { fileId: id, limitBytes });
      entries.push({ id, name: entry.name, width: entry.width, height: entry.height, thumb: entry.thumb, ...stored });
    }
    const parsed = parseAttachments(entries, { maxFileBytes: limitBytes });
    if (!parsed.ok) return fail(parsed.code);
    if (parsed.dropped > 0) return fail('VALIDATION_ERROR', { fieldErrors: { attachments: 'each file once, with a name of 1 to 255 characters' } });
    return { ok: true, attachments: parsed.attachments };
  }

  /** @req FR-MSG-032 AC-7 SEC-MSG-001 AC-3: a stored file's size, and its type from its first bytes only. */
  private async storedFile(id: string): Promise<{ size: number; mime: Attachment['mime']; kind: Attachment['kind'] } | null> {
    const opened = this.deps.storage?.files.open(id);
    if (!opened?.ok) return null;
    try {
      const parts: Buffer[] = [];
      for await (const chunk of opened.read({ start: 0, end: SNIFF_BYTES - 1 })) parts.push(Buffer.from(chunk as Uint8Array));
      return { size: opened.size, ...sniffImageType(Buffer.concat(parts)) };
    } finally {
      opened.release();
    }
  }

  /**
   * @req FR-MSG-031 AC-1 AC-2 AC-5 AC-6 FR-MSG-034 AC-6: one file into the store for a room this PC has joined; a declared length
   * above the limit is refused before any byte is read, and the store cuts a stream that passes it. The bytes are kept as sent.
   */
  async uploadFile(roomId: string, source: AsyncIterable<Uint8Array>, options: { declaredBytes?: number } = {}): Promise<Rec> {
    const refused = this.storageRefusal();
    if (refused) return refused;
    const files = this.deps.storage?.files;
    if (!files) return fail('STORAGE_UNAVAILABLE');
    if (!this.visible(roomId)) return fail('ROOM_NOT_FOUND');
    return this.storeFile(files, source, options.declaredBytes);
  }

  /** @req FR-MSG-031 AC-5 AC-6 FR-MSG-037 AC-3: the one way bytes enter the store, for the browser and for agents. */
  private async storeFile(files: BlobStore, source: AsyncIterable<Uint8Array>, declaredBytes?: number): Promise<Rec> {
    const limitBytes = this.settings.maxFileBytes;
    if (declaredBytes !== undefined && declaredBytes > limitBytes) return fail('FILE_TOO_LARGE', { limitBytes });
    const head: { bytes: Uint8Array } = { bytes: new Uint8Array(0) };
    const put = await files.put(keepingHead(source, head), { limitBytes });
    if (!put.ok) return put.code === 'FILE_TOO_LARGE' ? fail(put.code, { limitBytes }) : fail(put.code);
    return { ok: true, id: put.id, size: put.size, ...sniffImageType(head.bytes) };
  }

  /** @req FR-MSG-035 AC-1 AC-3: an id in the index of a joined room, with what ensureLocal answers for it. */
  async roomFile(roomId: string, fileId: string): Promise<Rec> {
    if (!this.visible(roomId)) return fail('ROOM_NOT_FOUND');
    if (!BLOB_ID.test(fileId)) return fail('VALIDATION_ERROR', { fieldErrors: { fileId: '64 hex characters' } });
    const attachment = this.roomFiles?.attachment(roomId, fileId);
    if (!this.roomFiles || !attachment) return fail('FILE_NOT_FOUND');
    // @req FR-MSG-035 AC-6 IR-MSG-001 AC-5 AC-6 AC-9: a failed fetch is refused with its own code, any other state by its refusal.
    const { state, refusal = FILE_STATE_REFUSALS[state as keyof typeof FILE_STATE_REFUSALS] } = await this.roomFiles.ensure(roomId, fileId);
    return { ok: true, attachment, state, ...(refusal ? { refusal } : {}) };
  }

  /**
   * @req FR-MSG-035 AC-3 AC-6 SEC-MSG-001 AC-3 AC-5: the bytes of a room file that is here, or why not (not on this PC, removed,
   * store unavailable). Its mime and kind come from the stored bytes, never from the index, which may hold a peer's claim.
   */
  async openRoomFile(roomId: string, fileId: string): Promise<Rec> {
    const found = await this.roomFile(roomId, fileId);
    if (found.ok !== true) return found;
    if (typeof found.refusal === 'string') return fail(found.refusal);
    const stored = await this.storedFile(fileId);
    if (!stored) return fail('FILE_NOT_ON_THIS_PC');
    const opened = this.deps.storage!.files.open(fileId);
    if (!opened.ok) return fail('FILE_NOT_ON_THIS_PC');
    const attachment = { ...(found.attachment as Attachment), mime: stored.mime, kind: stored.kind };
    return { ok: true, attachment, size: opened.size, read: opened.read, release: opened.release };
  }

  /** @req FR-MSG-028 AC-8 AC-9 FR-MSG-035 AC-1: the reference port the file store asks before it removes a file. */
  fileReferences(): BlobReferences {
    return this.roomFiles ?? NO_REFERENCES;
  }

  /**
   * @req FR-MSG-035 AC-7: the store removed these files; each room kept here that refers to one gets a files-removed line. An id
   * present again (a re-upload settled after the removal picked it) is skipped, here and once more inside the room's chain.
   */
  onFilesRemoved(ids: readonly string[]): void {
    const index = this.roomFiles;
    if (!index) return;
    const byRoom = new Map<string, string[]>();
    for (const id of ids) {
      for (const roomId of index.roomsReferring(id)) {
        const record = this.visible(roomId);
        if (record && this.isHost(record.room) && this.fileGone(roomId, id)) byRoom.set(roomId, [...(byRoom.get(roomId) ?? []), id]);
      }
    }
    for (const [roomId, candidates] of byRoom) this.recordFilesRemoved(roomId, candidates);
  }

  /** The file is not in this PC's store and its room has not recorded it removed. */
  private fileGone(roomId: string, id: string): boolean {
    return this.deps.storage?.files.entry(id) === undefined && !(this.roomFiles?.removedIn(roomId, id) ?? false);
  }

  /**
   * @req FR-MSG-035 AC-7 FR-MSG-036 AC-3 AC-11: the keeping PC appends one files-removed line for these ids, checked once more
   * inside the room's chain, so an id present again by then is skipped.
   */
  private recordFilesRemoved(roomId: string, candidates: readonly string[]): void {
    const record = this.records.get(roomId);
    if (!record) return;
    this.track(this.serial(roomId, async () => {
      const removed = candidates.filter((id) => this.fileGone(roomId, id));
      if (removed.length === 0 || !this.isHost(record.room)) return;
      const line = this.systemMessage(roomId, 'files-removed');
      await this.hostAppend(record, [{ ...line, system: { ...line.system!, files: removed } }]);
    }));
  }

  /**
   * @req FR-MSG-036 AC-5 IR-MSG-001 AC-8: the fetcher port of the room files. A member asks the keeping PC first and, on
   * FILE_NOT_HERE, the uploader; the keeping PC asks the uploader, and records the file removed when the uploader lost it.
   */
  private async fetchOnDemand(roomId: string, id: string): Promise<RoomFileFetched> {
    const record = this.visible(roomId);
    if (!record) return fetchedFile(UNAVAILABLE);
    const host = this.isHost(record.room);
    const got = await this.pullFile(record, id, [host ? undefined : record.room.hostNode, this.roomFiles?.uploader(roomId, id)]);
    if (failedWith(got, 'FILE_REMOVED') && host) this.recordFilesRemoved(roomId, [id]);
    return fetchedFile(got);
  }

  /**
   * @req IR-MSG-001 AC-8 AC-9 FR-MSG-036 AC-4: asks each holder in turn (this PC and repeats skipped) until one gives the file.
   * FILE_NOT_HERE and FILE_REMOVED mean no holder had it (removed: the uploader lost it); any other failure ends the turn with
   * its own code (an offline holder FILE_UNAVAILABLE, bytes that are not the file FILE_HASH_MISMATCH).
   */
  private async pullFile(record: RoomRecord, id: string, holders: ReadonlyArray<string | undefined>): Promise<FileFetchResult> {
    const roomId = record.room.id;
    const attachment = this.roomFiles?.attachment(roomId, id);
    if (!this.fetcher || !attachment) return UNAVAILABLE;
    const self = this.self();
    const asked: string[] = [];
    let removed = false;
    for (const from of holders) {
      if (!from || sameNode(from, self) || asked.some((node) => sameNode(node, from))) continue;
      asked.push(from);
      const got = await this.fetcher.fetchFile({ roomId, id, from, size: attachment.size });
      if (got.ok) {
        this.copyWaits.delete(id);
        return got;
      }
      if (got.code === 'FILE_REMOVED') removed = true;
      else if (got.code !== 'FILE_NOT_HERE') return got;
    }
    return { ok: false, code: removed ? 'FILE_REMOVED' : 'FILE_NOT_HERE' };
  }

  /** @req FR-MSG-036 AC-1 AC-3: the keeping PC copies each file of these messages from another node that it lacks, in the background. */
  private copyFiles(record: RoomRecord, messages: readonly RoomMessage[]): void {
    const self = this.self();
    const roomId = record.room.id;
    for (const message of messages) {
      if (message.from.kind === 'system' || sameNode(message.from.node, self)) continue;
      for (const { id } of message.attachments ?? []) {
        if (this.roomFiles?.localState(roomId, id) !== 'not-here') continue;
        if (this.copying.has(id) || (this.copyWaits.get(id)?.nextAt ?? 0) > this.now().getTime()) continue;
        const copy = this.pullFile(record, id, [message.from.node]).then((got) => {
          if (failedWith(got, 'FILE_REMOVED')) this.recordFilesRemoved(roomId, [id]);
          else if (!got.ok) this.waitBeforeNextCopy(id);
        }).finally(() => { this.copying.delete(id); });
        this.copying.set(id, copy);
        this.track(copy);
      }
    }
  }

  /** @req FR-MSG-036 AC-2: a failed copy of this file waits 5 s before its next try, twice as long after each further failure, at most 10 minutes. */
  private waitBeforeNextCopy(id: string): void {
    const previous = this.copyWaits.get(id);
    const waitMs = previous === undefined ? COPY_WAIT_FIRST_MS : Math.min(previous.waitMs * 2, COPY_WAIT_MAX_MS);
    this.copyWaits.set(id, { waitMs, nextAt: this.now().getTime() + waitMs });
  }

  /** @req FR-MSG-036 AC-2: on each tick the keeping PC tries the copy again for messages of the last 7 days from connected uploaders. */
  private retryCopies(record: RoomRecord): void {
    if (record.meta.left || !this.isHost(record.room)) return;
    const since = this.now().getTime() - COPY_RETRY_MS;
    const log = this.logOf(record.room.id);
    const recent: RoomMessage[] = [];
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const message = log[i]!;
      if (Date.parse(message.at) < since) break;
      if (message.attachments && this.deps.transport.isConnected(message.from.node)) recent.push(message);
    }
    this.copyFiles(record, recent);
  }

  /**
   * @req FR-MSG-036 AC-9 AC-10 AC-11: the new keeping PC pulls every file of the room's index it lacks, from the old keeping PC and
   * then from the uploader, one at a time; the summary counts what is left, and an id no PC has is recorded removed.
   */
  private pullAdopted(record: RoomRecord, oldHost: string): void {
    const index = this.roomFiles;
    const roomId = record.room.id;
    const missing = index ? index.ids(roomId).filter((id) => index.localState(roomId, id) === 'not-here') : [];
    if (!index || missing.length === 0) return;
    const pending = new Set(missing);
    this.filesPending.set(roomId, pending);
    this.track((async () => {
      const nowhere: string[] = [];
      try {
        for (const id of missing) {
          const got = await this.pullFile(record, id, [oldHost, index.uploader(roomId, id)]);
          if (failedWith(got, 'FILE_NOT_HERE') || failedWith(got, 'FILE_REMOVED')) nowhere.push(id);
          pending.delete(id);
          this.changed(roomId, 'room');
        }
      } finally {
        if (this.filesPending.get(roomId) === pending) this.filesPending.delete(roomId);
      }
      if (nowhere.length > 0) this.recordFilesRemoved(roomId, nowhere);
    })());
  }

  /** @req IR-MSG-001 AC-1 SEC-MSG-002 AC-1 AC-2: a one-time grant for a member node, with the https file addresses of the LAN listener. */
  async peerFileGrant(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId) ?? '';
    const id = asString(args.id) ?? '';
    const access = this.fileForPeer(from, roomId, id);
    if (!access.ok) return access;
    const info = this.deps.net?.connectInfo() ?? { urls: [], fp: '' };
    const { token } = this.grants.issue({ room: roomId, id, node: from });
    return { ok: true, urls: fileUrls(info.urls, roomId, id), fp: info.fp, token, size: access.size };
  }

  /** @req IR-MSG-001 AC-2 AC-4: at most 512 KiB of a file from an offset, as base64, with an eof mark; the path of an http listener. */
  async peerFileChunk(from: string, args: Rec): Promise<Rec> {
    const opened = await this.openFileForPeer(from, asString(args.roomId) ?? '', asString(args.id) ?? '');
    if (!opened.ok) return opened;
    try {
      const offset = args.offset;
      if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset >= opened.size) {
        return fail('VALIDATION_ERROR', { fieldErrors: { offset: 'a byte offset inside the file' } });
      }
      const parts: Buffer[] = [];
      for await (const chunk of opened.read({ start: offset, end: Math.min(offset + FILE_CHUNK_BYTES, opened.size) - 1 })) parts.push(Buffer.from(chunk as Uint8Array));
      const data = Buffer.concat(parts);
      return { ok: true, data: data.toString('base64'), eof: offset + data.length >= opened.size };
    } finally {
      opened.release();
    }
  }

  /** @req SEC-MSG-002 AC-1 AC-5: the bytes of a room file for a joined member node, for the HTTP file address and fileChunk. */
  async openFileForPeer(node: string, roomId: string, id: string): Promise<BlobOpenResult | Fail> {
    const access = this.fileForPeer(node, roomId, id);
    if (!access.ok) return access;
    const opened = this.deps.storage!.files.open(id);
    return opened.ok ? opened : fail('FILE_NOT_HERE');
  }

  /**
   * @req SEC-MSG-002 AC-1: a node that is not a joined member, an unknown id and a foreign room are answered alike. A member that
   * lacks the file answers FILE_NOT_HERE; the uploader that lost it, or a room that recorded it removed, FILE_REMOVED.
   */
  private fileForPeer(node: string, roomId: string, id: string): { ok: true; size: number } | Fail {
    const record = this.visible(roomId);
    const member = record !== undefined && (sameNode(record.room.hostNode, node)
      || record.room.people.some((person) => person.state === 'joined' && sameNode(person.node, node)));
    const files = this.deps.storage?.files;
    if (!member || !files || !this.roomFiles?.attachment(roomId, id)) return fail('FILE_NOT_FOUND');
    if (files.state() === 'unavailable') return fail('STORAGE_UNAVAILABLE');
    const entry = files.entry(id);
    if (entry) return { ok: true, size: entry.size };
    const uploadedHere = sameNode(this.roomFiles.uploader(roomId, id) ?? '', this.self());
    return fail(uploadedHere || this.roomFiles.removedIn(roomId, id) ? 'FILE_REMOVED' : 'FILE_NOT_HERE');
  }

  /** @req FR-MSG-031 AC-8: the sender removes a row the keeping PC refused; only a failed row can go this way. */
  discardFailed(roomId: string, clientMsgId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return Promise.resolve(fail('ROOM_NOT_FOUND'));
    return this.serial(roomId, async () => {
      const outbox = this.outboxOf(roomId);
      if (!outbox.some((message) => message.clientMsgId === clientMsgId && message.failed)) return fail('MESSAGE_NOT_FOUND');
      const kept = outbox.filter((message) => message.clientMsgId !== clientMsgId);
      this.outboxes.set(roomId, kept);
      await this.deps.store.writeOutbox(roomId, kept);
      this.changed(roomId, 'message');
      return { ok: true };
    });
  }

  /** @req FR-MSG-031 AC-8: rows the keeping PC refused stay in the outbox as failed, so no sync posts them again. */
  private markFailed(record: RoomRecord, refusals: ReadonlyArray<{ clientMsgId: string; code: string; limitBytes?: number }>): Promise<void> {
    const roomId = record.room.id;
    return this.serial(roomId, async () => {
      const reasons = new Map(refusals.map((refusal) => [refusal.clientMsgId, refusal]));
      let changed = false;
      const outbox = this.outboxOf(roomId).map((message) => {
        const refusal = reasons.get(message.clientMsgId);
        if (!refusal) return message;
        changed = true;
        return { ...message, failed: { code: refusal.code, ...(refusal.limitBytes !== undefined ? { limitBytes: refusal.limitBytes } : {}) } };
      });
      if (!changed) return;
      this.outboxes.set(roomId, outbox);
      await this.deps.store.writeOutbox(roomId, outbox);
      this.changed(roomId, 'message');
    });
  }

  /** @req FR-MSG-035 AC-2 AC-6 AC-9 AC-10: each file gets its address and its state, computed on read and never stored. */
  private withFileViews(roomId: string, messages: readonly RoomMessage[]): RoomMessage[] {
    return messages.map((message) => (message.attachments ? {
      ...message,
      attachments: message.attachments.map((file) => ({
        ...file,
        href: `/api/messenger/rooms/${roomId}/files/${file.id}`,
        state: this.roomFiles?.viewState(roomId, file.id) ?? 'unavailable',
      })),
    } : message));
  }

  async markRead(roomId: string, seq: unknown): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const value = typeof seq === 'number' && Number.isFinite(seq) ? Math.trunc(seq) : record.room.lastSeq;
    record.meta.readSeq = Math.max(record.meta.readSeq, Math.min(value, this.lastAppliedSeq(record)));
    this.changed(record.room.id, 'read');
    return { ok: true };
  }

  async invite(roomId: string, input: { sessions?: unknown; people?: unknown; message?: unknown }): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const self = this.self();
    const message = asString(input.message)?.trim() || undefined;
    const choices = sessionChoices(input.sessions);
    const sessions = this.localSessions(choices.map((choice) => choice.sessionKey));
    if ('code' in sessions) return sessions;
    const enterOf = new Map(choices.map((choice) => [choice.sessionKey, choice.enter]));
    const fresh = sessions.filter((session) => !record.room.sessions.some((existing) => existing.id === sessionMemberId(self, session.sessionKey)));
    if (fresh.length > 0) {
      const added = await this.memberOp(record, {
        op: 'add-sessions',
        sessions: fresh.map((s) => ({ sessionKey: s.sessionKey, name: s.name, agent: s.agent, enter: enterOf.get(s.sessionKey) ?? true })),
      });
      if (added.ok === false) return added;
    }
    const pending: string[] = [];
    let waitingHost = false;
    for (const node of [...new Set(strings(input.people))].filter((candidate) => !sameNode(candidate, self))) {
      if (this.isHost(record.room)) {
        const outcome = await this.serial(roomId, async () => {
          const result = this.hostAddInvitee(record, node, self, message);
          if (!result.ok) return result;
          if (result.approval) return { ok: true, approval: true };
          record.meta.pendingInvites.push({ invitee: node, invitedBy: self, ...(message ? { message } : {}), ...this.ticketFor(record, node) });
          await this.hostAppend(record, result.messages);
          return { ok: true };
        });
        if (outcome.ok === false) return outcome;
        if ((outcome as Rec).approval) pending.push(node);
        continue;
      }
      if (!this.deps.transport.isConnected(record.room.hostNode)) {
        record.meta.pendingInvites.push({ invitee: node, invitedBy: self, ...(message ? { message } : {}), needsTicket: true });
        waitingHost = true;
        this.changed(roomId, 'invite');
        continue;
      }
      const ticket = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.ticket, { roomId, invitee: node, ...(message ? { message } : {}) });
      if (ticket.code === 'APPROVAL_PENDING') {
        pending.push(node);
        continue;
      }
      if (ticket.ok !== true) return this.hostFailure(record, ticket);
      record.meta.pendingInvites.push({ invitee: node, invitedBy: self, ...(message ? { message } : {}), ticket: ticket.ticket as Ticket });
      this.persist();
    }
    this.track(this.flushInvites(roomId));
    return { ok: true, pending, ...(waitingHost ? { status: 'waiting-host' } : {}) };
  }

  /** FR-MSG-009 AC-6: a bgi1 code anyone can redeem once. */
  async inviteCode(roomId: string, message?: unknown): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const text = asString(message)?.trim() || undefined;
    let ticket: Ticket | undefined;
    if (this.isHost(record.room)) {
      const made = this.makeTicket(record, '');
      if ('code' in made) return made;
      ticket = made;
    } else {
      const result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.ticket, { roomId, invitee: '' });
      if (result.ok !== true) return this.hostFailure(record, result);
      ticket = result.ticket as Ticket;
    }
    const payload = { v: 1, ticket, invitedBy: this.self(), ...(text ? { message: text } : {}) };
    return { ok: true, code: `bgi1.${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}` };
  }

  /** Called by the code redeem route for a bgi1 code. */
  async redeemInvite(payload: unknown): Promise<Rec> {
    const record = asRecord(payload);
    const ticket = asRecord(record.ticket);
    const roomId = asString(ticket.roomId);
    const hostNode = asString(ticket.hostNode);
    const token = asString(ticket.token);
    if (!roomId || !hostNode || !token) return fail('CODE_INVALID');
    if (sameNode(hostNode, this.self())) return fail('NAME_IS_SELF');
    const existing = this.records.get(roomId);
    if (existing && !existing.meta.left) return fail('ALREADY_MEMBER');
    const invite: Invite = {
      id: `inv_${this.randomId()}`,
      room: { id: roomId, name: asString(ticket.roomName) ?? roomId, hostNode, people: [], sessions: [] },
      invitedBy: asString(record.invitedBy) ?? hostNode,
      ...(asString(record.message) ? { message: asString(record.message) } : {}),
      at: this.nowIso(),
      ticket: { roomId, roomName: asString(ticket.roomName) ?? roomId, hostNode, urls: strings(ticket.urls), fp: asString(ticket.fp) ?? '', token },
    };
    this.invites = [...this.invites.filter((candidate) => candidate.room.id !== roomId), invite];
    this.changed(undefined, 'invite');
    return { ok: true, kind: 'invite', invite: { id: invite.id, room: invite.room, invitedBy: invite.invitedBy, at: invite.at, ...(invite.message ? { message: invite.message } : {}) } };
  }

  async acceptInvite(inviteId: string, input: { sessions?: unknown; personOnly?: unknown; enter?: unknown; contacts?: unknown }): Promise<Rec> {
    // @req FR-MSG-030 AC-15 AC-16
    const refused = this.storageRefusal();
    if (refused) return refused;
    const invite = this.invites.find((candidate) => candidate.id === inviteId && !candidate.declined);
    if (!invite) return fail('INVITE_NOT_FOUND');
    const personOnly = input.personOnly === true;
    const enter = input.enter !== false;
    const sessionKeys = personOnly ? [] : strings(input.sessions);
    const sessions = this.localSessions(sessionKeys);
    if ('code' in sessions) return sessions;
    const host = invite.room.hostNode;
    if (invite.ticket && !this.deps.net?.isContact(host)) {
      const { urls, fp, token } = invite.ticket;
      const linked = asRecord(await this.deps.net?.ensureRoomLink({ hostNode: host, urls, fp, token }));
      if (linked.ok === false) return { ...linked, ok: false, code: asString(linked.code) ?? 'ROOM_LINK_INVALID' };
    }
    await this.waitFor(host);
    // @req FR-MSG-018 AC-1
    const contacts = input.contacts === 'add' || input.contacts === 'skip' ? input.contacts : undefined;
    return this.join(invite, { sessions: sessionKeys, personOnly, enter }, contacts ? { contacts } : {});
  }

  async declineInvite(inviteId: string): Promise<Rec> {
    const invite = this.invites.find((candidate) => candidate.id === inviteId && !candidate.declined);
    if (!invite) return fail('INVITE_NOT_FOUND');
    invite.declined = true;
    invite.accepting = undefined;
    await this.flushDecline(invite);
    this.changed(undefined, 'invite');
    return { ok: true };
  }

  async decideApproval(approvalId: string, approve: boolean): Promise<Rec> {
    const approval = this.approvals.find((candidate) => candidate.id === approvalId);
    if (!approval) return fail('APPROVAL_NOT_FOUND');
    const record = this.records.get(approval.roomId);
    if (!record) {
      this.approvals = this.approvals.filter((candidate) => candidate.id !== approvalId);
      this.persist();
      return fail('ROOM_NOT_FOUND');
    }
    if (this.isHost(record.room)) return this.hostDecide(record, approvalId, approve);
    // FR-MSG-009 AC-3: a copy on the creator's server; the host decides.
    const result = await this.memberOp(record, { op: 'approve', approvalId, approve });
    // @req FR-MSG-020 AC-15
    // The storage PC no longer has the card (the request was cancelled while this server was away): the copy goes too.
    if (result.ok === false && result.code !== 'APPROVAL_NOT_FOUND') return result;
    this.approvals = this.approvals.filter((candidate) => candidate.id !== approvalId);
    this.changed(record.room.id, 'approval');
    return result.ok === false ? result : { ok: true };
  }

  async removeMember(roomId: string, memberId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const self = this.self();
    const split = memberId.indexOf('::');
    if (split > 0) {
      const owner = memberId.slice(0, split);
      if (!sameNode(owner, self) && !sameNode(record.room.createdBy, self)) return fail('NOT_CREATOR');
      return this.memberOp(record, { op: 'remove-session', sessionId: memberId });
    }
    if (sameNode(memberId, self)) return this.leave(roomId);
    if (!sameNode(record.room.createdBy, self)) return fail('NOT_CREATOR');
    const result = await this.memberOp(record, { op: 'kick', node: memberId });
    // @req FR-MSG-020 AC-15
    // A creator on another server than the storage PC keeps a copy of the removed person's card: it goes too.
    if (result.ok !== false && this.dropApprovalsFor(roomId, memberId)) this.changed(roomId, 'approval');
    return result;
  }

  async leave(roomId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const result = await this.memberOp(record, { op: 'leave' });
    // @req FR-MSG-023 AC-1
    // A storage PC that cannot be reached does not keep this server in the room: the leave ends here and is told later.
    // A storage PC that answers but no longer has the room has nothing to take this server out of.
    if (result.ok === false && result.code !== 'HOST_OFFLINE' && result.code !== 'ROOM_NOT_FOUND') return result;
    if (result.ok === false && result.code === 'HOST_OFFLINE') record.meta.leavePending = true;
    this.markLeft(record);
    return { ok: true };
  }

  // @req FR-MSG-023 AC-3 AC-4
  /**
   * Tells the storage PC of a leave it could not be told; anything but "unreachable" ends the waiting. A sync goes
   * first: it hands over what was written here while the storage PC was off, and it is the call whose answer carries
   * the ticket to a storage PC the room moved to.
   */
  private async flushLeave(record: RoomRecord): Promise<void> {
    const roomId = record.room.id;
    const waiting = () => this.records.get(roomId) === record && record.meta.left === true && record.meta.leavePending === true;
    for (let hop = 0; hop < 3; hop += 1) {
      if (!waiting() || !this.deps.transport.isConnected(record.room.hostNode)) return;
      const outbox = this.outboxOf(roomId);
      const offered = new Set<string>();
      let { args, more } = this.syncArgs(record, offered);
      let result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.sync, args);
      // @req FR-MSG-032 AC-8: the waiting rows go in frames that fit, one after another.
      while (result.ok === true && more && waiting()) {
        for (const message of args.outbox as RoomMessage[]) offered.add(message.clientMsgId);
        ({ args, more } = this.syncArgs(record, offered));
        result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.sync, args);
      }
      if (!waiting()) return;
      if (result.ok === true) {
        if (outbox.length > 0) {
          this.outboxes.set(roomId, []);
          await this.deps.store.writeOutbox(roomId, []);
        }
        result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.member, { op: 'leave', roomId });
      }
      if (result.ok !== true && OFFLINE_CODES.has(asString(result.code) ?? '')) return;
      if (result.ok !== true && result.code === 'NOT_HOST' && typeof result.newHost === 'string') {
        this.repoint(record, result.newHost, asRecord(result.ticket));
        continue;
      }
      break;
    }
    if (!waiting()) return;
    record.meta.leavePending = undefined;
    this.dropLinkIfUnused(record.room.hostNode);
    this.persist();
  }

  async updateSettings(roomId: string, patch: { invitePolicy?: unknown; holdLimit?: unknown; visibility?: unknown }): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    if (!sameNode(record.room.createdBy, this.self())) return fail('NOT_CREATOR');
    const checked = checkSettings(patch);
    if ('code' in checked) return checked;
    return this.memberOp(record, { op: 'settings', ...checked });
  }

  async updateSession(roomId: string, sessionKey: string, patch: { enter?: unknown; pasteAll?: unknown; ccImmediate?: unknown }): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    if (!record.room.sessions.some((session) => session.id === sessionMemberId(this.self(), sessionKey))) return fail('SESSION_NOT_IN_ROOM');
    // @req FR-MSG-040 AC-9: kept on this PC; the keeping PC never hears of it.
    if (typeof patch.ccImmediate === 'boolean') {
      const others = (record.meta.ccImmediate ?? []).filter((key) => key !== sessionKey);
      record.meta.ccImmediate = patch.ccImmediate ? [...others, sessionKey] : others;
      this.changed(roomId, 'room');
      if (typeof patch.enter !== 'boolean' && typeof patch.pasteAll !== 'boolean') return { ok: true };
    }
    return this.memberOp(record, {
      op: 'update-session', sessionKey,
      ...(typeof patch.enter === 'boolean' ? { enter: patch.enter } : {}),
      ...(typeof patch.pasteAll === 'boolean' ? { pasteAll: patch.pasteAll } : {}),
    });
  }

  async resume(roomId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    return this.memberOp(record, { op: 'resume' });
  }

  async transfer(roomId: string, node: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    if (!sameNode(record.room.createdBy, this.self())) return fail('NOT_CREATOR');
    if (this.isHost(record.room)) return this.hostTransfer(record, node);
    if (!this.deps.transport.isConnected(record.room.hostNode)) return fail('HOST_OFFLINE');
    return this.memberOp(record, { op: 'transfer', node });
  }

  /** FR-MSG-012 AC-2: a new room hosted here, seeded with this server's copy of the log. */
  async continueRoom(roomId: string): Promise<Rec> {
    const old = this.visible(roomId);
    if (!old) return fail('ROOM_NOT_FOUND');
    const self = this.self();
    const now = this.nowIso();
    const live = new Set(this.deps.sessions.list().map((session) => session.sessionKey));
    const id = this.newRoomId();
    const copied = this.logOf(roomId).filter((message) => message.seq !== null)
      .map((message, index) => ({ ...message, roomId: id, seq: index + 1 }));
    const room: Room = {
      id, name: old.room.name, hostNode: self, createdBy: self, createdAt: now,
      settings: { ...old.room.settings },
      people: [
        { node: self, joinedAt: now, state: 'joined' },
        ...old.room.people.filter((person) => person.state === 'joined' && !sameNode(person.node, self))
          .map((person) => ({ node: person.node, invitedBy: self, joinedAt: now, state: 'invited' as const })),
      ],
      sessions: old.room.sessions.filter((session) => sameNode(session.node, self) && live.has(session.sessionKey)),
      agentRun: 0, held: false, lastSeq: copied.length,
    };
    const record: RoomRecord = { room, meta: metaWithSettledLog(copied, { mySeq: copied.length, readSeq: copied.length }) };
    record.meta.pendingInvites = room.people.filter((person) => person.state === 'invited')
      .map((person) => ({ invitee: person.node, invitedBy: self, ...this.ticketFor(record, person.node) }));
    this.records.set(id, record);
    this.logs.set(id, copied);
    this.outboxes.set(id, []);
    this.roomFiles?.indexRoom(id, copied, []);
    await this.deps.store.writeLog(id, copied);
    await this.serial(id, () => this.hostAppend(record, [this.systemMessage(id, 'continued', self, roomId)]));
    this.track(this.flushInvites(id));
    return { ok: true, room: this.summary(record) };
  }

  // @req FR-MSG-020 AC-7 AC-8 AC-10 AC-18
  /**
   * Joins a not-joined public room from the directory: at once, or by a request its creator approves. `hostNode` names the
   * storage PC of the row chosen: two storage PCs may list the same room id.
   */
  async joinPublic(roomId: string, hostNode: string): Promise<Rec> {
    // @req FR-MSG-030 AC-15 AC-16
    const refused = this.storageRefusal();
    if (refused) return refused;
    const entry = this.directoryEntry(roomId, hostNode, (candidate) => this.inContactScope(candidate.hostNode));
    if (!entry) return fail('ROOM_NOT_FOUND');
    // The entry may be announced again (a new object) or taken off while the call is out: match it by key afterwards.
    const key = directoryKey(entry);
    if (this.visible(roomId)) return fail('ALREADY_MEMBER');
    if (!this.deps.transport.isConnected(entry.hostNode)) return fail('HOST_OFFLINE', { host: entry.hostNode });
    const result = await this.deps.transport.call(entry.hostNode, ROOM_PEER.join, { roomId, personOnly: true, sessions: [], directory: true });
    if (result.ok === true) return this.enterJoinedRoom(entry.hostNode, result, { joinNotice: true });
    const code = asString(result.code) ?? 'JOIN_FAILED';
    if (OFFLINE_CODES.has(code)) return fail('HOST_OFFLINE', { host: entry.hostNode });
    if (code === 'APPROVAL_PENDING') {
      this.updateDirectory((entries) => entries.map((candidate) => directoryKey(candidate) === key
        ? { ...candidate, request: 'pending' as const, requestedAt: this.nowIso() } : candidate));
      return { ok: true, pending: true };
    }
    // NOT_INVITED: removed from the room (AC-9) or no longer a contact; the storage PC will not list it here again either.
    if (code === 'ROOM_NOT_PUBLIC' || code === 'ROOM_NOT_FOUND' || code === 'NOT_HOST' || code === 'NOT_INVITED') {
      this.updateDirectory((entries) => entries.filter((candidate) => directoryKey(candidate) !== key));
      return fail('ROOM_NOT_PUBLIC');
    }
    return fail(code);
  }

  // @req FR-MSG-020 AC-15
  /** Cancels this server's waiting request; `hostNode` names the storage PC of the row chosen, like joinPublic. */
  async cancelJoinRequest(roomId: string, hostNode: string): Promise<Rec> {
    const entry = this.directoryEntry(roomId, hostNode, (candidate) => candidate.request === 'pending');
    if (!entry) return fail('REQUEST_NOT_FOUND');
    const key = directoryKey(entry);
    const result = await this.deps.transport.call(entry.hostNode, ROOM_PEER.decline, { roomId });
    if (result.ok !== true) {
      const code = asString(result.code) ?? 'CANCEL_FAILED';
      return OFFLINE_CODES.has(code) ? fail('HOST_OFFLINE', { host: entry.hostNode }) : fail(code);
    }
    this.updateDirectory((entries) => entries.map((candidate) => directoryKey(candidate) === key ? withoutRequest(candidate) : candidate));
    return { ok: true };
  }

  // @req FR-MSG-020 AC-20
  /** The user opened the messenger window: no public room is new any more. */
  async markDirectorySeen(): Promise<Rec> {
    if (this.directory.some((entry) => !entry.seen)) this.updateDirectory((entries) => entries.map((entry) => ({ ...entry, seen: true })));
    return { ok: true };
  }

  // ---------------------------------------------------------------------------------------------
  // FR-MSG-018: adding the room's participants as contacts (newcomer side)

  // @req FR-MSG-018 AC-1 AC-13
  /** The join contacts dialog answered after the join: add the listed participants, or join without contacts. */
  async answerJoinContacts(roomId: string, action: unknown): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    if (action !== 'add' && action !== 'skip') return fail('VALIDATION_ERROR', { fieldErrors: { action: 'add or skip' } });
    record.meta.joinContacts = { ...record.meta.joinContacts, asked: true };
    this.changed(roomId, 'room');
    if (action === 'add') await this.startJoinContacts(record);
    return { ok: true };
  }

  // @req FR-MSG-018 AC-7
  /** Retry for one participant whose connection failed; PC off and declined are not retried here. */
  async retryJoinContact(roomId: string, node: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    const person = this.joinPerson(record, node);
    if (person?.state !== 'failed') return fail('JOIN_CONTACT_NOT_RETRYABLE');
    // My own add may have been refused (FR-MSG-008 AC-10: an MCP remote link must go first): checked again before asking.
    const refused = addRefusal(await this.deps.net?.addParticipantContact(person.node));
    if (refused) {
      this.setPerson(record, person.node, { reason: refused });
      return fail(refused);
    }
    this.setPerson(record, person.node, { state: 'waiting', sent: false });
    await this.sendAsks(record);
    return { ok: true };
  }

  // @req FR-MSG-018 AC-8
  async dismissJoinContactsNotice(roomId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    record.meta.joinContacts = { ...(record.meta.joinContacts ?? { asked: true }), noticeClosed: true };
    this.changed(roomId, 'room');
    return { ok: true };
  }

  // @req FR-MSG-018 AC-3 AC-6 AC-15
  /** The acceptance card of `newcomer` answered: once for every room it showed in. */
  async decideJoinCard(newcomer: string, accept: boolean): Promise<Rec> {
    const rooms = this.cardRecords(newcomer);
    if (rooms.length === 0) return fail('JOIN_CARD_NOT_FOUND');
    const taken = rooms.map((record) => ({ record, cards: (record.meta.joinCards ?? []).filter((card) => sameNode(card.newcomer, newcomer)) }));
    for (const record of rooms) record.meta.joinCards = (record.meta.joinCards ?? []).filter((card) => !sameNode(card.newcomer, newcomer));
    this.changed(undefined, 'join-card');
    if (accept) {
      const refused = await this.answerNewcomer(newcomer, rooms);
      if (!refused) return { ok: true };
      // Nothing was sent: the card stays, to accept once the cause is gone.
      for (const { record, cards } of taken) record.meta.joinCards = [...(record.meta.joinCards ?? []), ...cards];
      this.changed(undefined, 'join-card');
      return fail(refused);
    }
    for (const record of rooms) await this.sendOrKeep(record, { kind: 'answer', to: newcomer, answer: 'declined' });
    return { ok: true };
  }

  // @req FR-MSG-020 AC-14
  async dismissJoinNotice(roomId: string): Promise<Rec> {
    const record = this.visible(roomId);
    if (!record) return fail('ROOM_NOT_FOUND');
    if (record.meta.joinNotice) {
      delete record.meta.joinNotice;
      this.changed(roomId, 'room');
    }
    return { ok: true };
  }

  /** @req FR-MSG-026 AC-4 FR-MSG-029 AC-8 FR-MSG-030 AC-12 AC-16: the messenger settings (never the webhook address) and the store. */
  settingsView(): Rec {
    const storage = this.storageView();
    return { ok: true, ...messengerSettingsView(this.settings), ...(storage ? { storage } : {}) };
  }

  /**
   * @req FR-MSG-026 AC-2 AC-3 AC-7 FR-MSG-015 AC-3 FR-MSG-027 AC-4 AC-6 AC-7: the one writer of settings.json. Patches run one
   * after another, each computed from the settings the previous one left. The new settings replace the old by reference only
   * after the save succeeds, so memory always equals the file; a failed save rejects (the route answers 500), changes nothing
   * and tells no browser. A refused patch changes nothing. @req FR-MSG-030 AC-3 AC-12: a directory, sent alone, starts a move.
   */
  patchSettings(patch: unknown): Promise<Rec> {
    const directory = directoryChange(patch);
    if (directory !== null) return directory.ok ? this.changeDirectory(directory.kind, directory.key, directory.value) : Promise.resolve(directory);
    // @req FR-MSG-030 AC-15: no settings.json is written over directories that are not known now.
    if (this.storageProblem) return Promise.resolve(fail('STORAGE_UNAVAILABLE'));
    return chainAfter(this.settingsPatches, 'settings', async () => {
      const result = applyMessengerSettingsPatch(this.settings, patch);
      if (!result.ok) return result;
      const limitChanged = result.settings.storageLimitBytes !== this.settings.storageLimitBytes;
      await this.deps.store.saveSettings(result.settings);
      this.settings = result.settings;
      // @req FR-MSG-029 AC-9: a new storage limit applies at once.
      if (limitChanged && this.deps.storage) this.track(this.deps.storage.files.enforceLimit());
      this.changed(undefined, 'settings');
      return this.settingsView();
    });
  }

  /** @req FR-MSG-030 AC-16: try the configured directories again; when they are back the rooms are loaded. */
  retryStorage(): Promise<Rec> {
    this.retrying ??= this.retryStorageOnce().finally(() => { this.retrying = null; });
    return this.retrying;
  }

  private async retryStorageOnce(): Promise<Rec> {
    const storage = this.deps.storage;
    if (!storage) return fail('STORAGE_UNAVAILABLE');
    if (!this.storageProblem) return this.settingsView();
    const loaded = await this.deps.store.load();
    const status = await resolveStorage(storage.fs, { settings: loaded.settings, dataDir: storage.dataDir, settingsUnreadable: loaded.settingsUnreadable });
    if (status.state !== 'ready') {
      this.storageProblem = { reason: status.reason, path: status.path };
      this.changed(undefined, 'settings');
      return this.settingsView();
    }
    this.settings = loaded.settings;
    storage.files.switchRoot(status.dirs.filesDir);
    this.deps.store.setLogsRoot(status.dirs.logsDir);
    storage.files.reopen();
    this.storageProblem = null;
    await storage.files.start();
    await this.loadRooms(loaded);
    this.changed(undefined, 'settings');
    return this.settingsView();
  }

  private storageRefusal(): Fail | null {
    return this.storageProblem ? fail('STORAGE_UNAVAILABLE') : null;
  }

  private storageView(): Rec | undefined {
    const storage = this.deps.storage;
    if (!storage) return undefined;
    const dirs = messengerStorageDirs(this.settings, storage.dataDir);
    const move = this.moves.current();
    // @req FR-MSG-030 AC-15: settings.json could not be read, so the directories are unknown, not the defaults.
    const known = this.storageProblem?.reason !== 'SETTINGS_UNREADABLE';
    return {
      state: this.storageProblem ? 'storage-unavailable' : 'ready',
      // @req FR-MSG-030 AC-15 AC-16: a directory chosen again since is known; the other one stays unknown.
      ...(known || this.settings.filesDir !== undefined ? { filesDir: dirs.filesDir } : {}),
      ...(known || this.settings.logsDir !== undefined ? { logsDir: dirs.logsDir } : {}),
      usedBytes: storage.files.usedBytes(),
      ...(this.storageProblem ?? {}),
      ...(move?.state === 'copying' ? { move: { kind: move.kind, state: move.state, copiedBytes: move.copiedBytes, totalBytes: move.totalBytes } } : {}),
      ...(this.lastMove ? { lastMove: this.lastMove } : {}),
    };
  }

  /** @req FR-MSG-030 AC-2 AC-11 AC-12: checks the target, then answers at once while the copy runs on. */
  private async changeDirectory(kind: StorageKind, key: string, value: string): Promise<Rec> {
    const storage = this.deps.storage;
    if (!storage) return fail('STORAGE_UNAVAILABLE');
    if (this.storageProblem) return this.chooseStorageAgain(kind, key, value);
    if (!this.moves.begin({ kind, state: 'checking', copiedBytes: 0, totalBytes: 0 })) return fail('MOVE_IN_PROGRESS');
    const dirs = messengerStorageDirs(this.settings, storage.dataDir);
    let total: number;
    let checked: TargetCheck;
    try {
      // @req FR-MSG-030 AC-2 AC-12: the files total comes from the index in memory, so the file store is not walked before
      // the answer; the logs total lists rooms/ (one lstat per room file). The move sends the exact total with its first progress.
      total = kind === 'files' ? storage.files.usedBytes() : await bytesToMove(storage.fs, kind, dirs);
      checked = await checkMoveTarget(storage.fs, { kind, target: value, dirs, bytesToCopy: total });
    } catch (error) {
      // @req FR-MSG-030 AC-11: a disk error during the check starts no move, so the slot is free again.
      this.moves.end();
      throw error;
    }
    if (!checked.ok) {
      this.moves.end();
      return fail('VALIDATION_ERROR', { reason: checked.reason, fieldErrors: { [key]: checked.reason } });
    }
    this.moves.update({ kind, state: 'copying', copiedBytes: 0, totalBytes: total });
    this.track(this.runMove(kind, dirs, checked.target));
    // @req FR-MSG-030 AC-12
    this.changed(undefined, 'settings', { kind, state: 'copying', copiedBytes: 0, totalBytes: total });
    return { ...this.settingsView(), move: { kind, state: 'copying' } };
  }

  private async runMove(kind: StorageKind, dirs: MessengerStorageDirs, target: string): Promise<void> {
    const storage = this.deps.storage!;
    const store = this.deps.store;
    const moved: MoveTarget = kind === 'files' ? storage.files : {
      close: () => store.closeLogs(), settled: () => store.logsSettled(), switchRoot: (dir) => store.setLogsRoot(dir), reopen: () => store.openLogs(),
    };
    const from = kind === 'files' ? dirs.filesDir : dirs.logsDir;
    const result = await moveStorage({
      fs: storage.fs,
      removal: storage.files,
      target: moved,
      // @req FR-MSG-030 AC-3: settings.json is published on the settings chain; this is the commit point.
      commit: async (storeId, dir) => { await this.publishDirectory(kind, dir, storeId); },
      progress: (copiedBytes, totalBytes) => this.moveProgress(kind, copiedBytes, totalBytes),
    }, planMove(kind, dirs, target, newStoreId()));
    const ended = this.moves.current();
    this.moves.end();
    this.lastMove = result.ok
      ? { kind, state: 'done', from, to: target }
      : { kind, state: 'failed', from, to: target, error: result.code, step: result.step };
    if (!result.ok) this.log({ event: 'messenger.storage.move.failed', kind, step: result.step, message: result.message });
    // @req FR-MSG-030 AC-12: the end goes out with the bytes copied and, after a failure, its error.
    this.changed(undefined, 'settings', {
      kind, state: result.ok ? 'done' : 'failed', copiedBytes: ended?.copiedBytes ?? 0, totalBytes: ended?.totalBytes ?? 0,
      ...(result.ok ? {} : { error: result.code }),
    });
  }

  /** @req FR-MSG-030 AC-12: the progress goes out with messenger:changed at the start, the end and every 250 ms between. */
  private moveProgress(kind: StorageKind, copiedBytes: number, totalBytes: number): void {
    this.moves.update({ kind, state: 'copying', copiedBytes, totalBytes });
    const at = (this.deps.now?.() ?? new Date()).getTime();
    if (copiedBytes !== 0 && copiedBytes !== totalBytes && at - this.lastProgressAt < MOVE_PROGRESS_EVERY_MS) return;
    this.lastProgressAt = at;
    // @req FR-MSG-030 AC-12
    this.changed(undefined, 'settings', { kind, state: 'copying', copiedBytes, totalBytes });
  }

  /**
   * @req FR-MSG-030 AC-16: while the store is missing, a directory is chosen again instead of moved: an existing directory
   * keeps the store its marker names (or becomes a new one), and the messenger tries again with it.
   */
  private async chooseStorageAgain(kind: StorageKind, key: string, value: string): Promise<Rec> {
    const storage = this.deps.storage!;
    const refuse = (reason: string) => fail('VALIDATION_ERROR', { reason, fieldErrors: { [key]: reason } });
    if (!path.isAbsolute(value)) return refuse('NOT_ABSOLUTE');
    const dir = path.resolve(value);
    const real = await storage.fs.realpath(dir);
    if (real === null || (await storage.fs.lstat(real))?.kind !== 'directory') return refuse('MISSING');
    // @req FR-MSG-030 AC-2: the target checks that need no present store apply to a chosen directory too.
    const checked = await checkChosenDirectory(storage.fs, { kind, target: real, dirs: messengerStorageDirs(this.settings, storage.dataDir) });
    if (!checked.ok) return refuse(checked.reason);
    const marked = await readStoreMarker(storage.fs, real);
    const storeId = marked ?? newStoreId();
    if (marked === null) await writeStoreMarker(storage.fs, real, storeId);
    const known = await this.publishDirectory(kind, dir, storeId);
    if (!known) {
      this.changed(undefined, 'settings');
      return this.settingsView();
    }
    return this.retryStorage();
  }

  /**
   * @req FR-MSG-030 AC-3 AC-15 AC-16: the one place a directory and its store id are published, on the settings chain.
   * With settings.json unreadable the other directory stays unknown until it is chosen too, so nothing is saved and the
   * default path is never taken for it (a move starts only while the store is known, so a move always saves). Answers
   * whether settings.json was written.
   */
  private publishDirectory(kind: StorageKind, dir: string, storeId: string): Promise<boolean> {
    return chainAfter(this.settingsPatches, 'settings', async () => {
      const next = withStorageDirectory(this.settings, kind, dir, storeId);
      const known = this.storageProblem?.reason !== 'SETTINGS_UNREADABLE' || (next.filesDir !== undefined && next.logsDir !== undefined);
      if (known) await this.deps.store.saveSettings(next);
      this.settings = next;
      return known;
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Agent tools (FR-MSG-007, contract §8). Only rooms the calling session is in.

  roomsForSession(sessionKey: string): Rec[] {
    const id = sessionMemberId(this.self(), sessionKey);
    return this.visibleRecords().filter((record) => record.room.sessions.some((session) => session.id === id)).map((record) => {
      const summary = this.summary(record);
      return {
        name: record.room.name, id: record.room.id,
        members: record.room.people.filter((person) => person.state === 'joined').length + record.room.sessions.length,
        unread: summary.unread, held: record.room.held, hostOnline: summary.hostOnline,
        // @req FR-MSG-040 AC-8
        pendingCc: record.meta.ccPending?.[sessionKey]?.length ?? 0,
      };
    });
  }

  membersForSession(sessionKey: string, ref: string): Rec {
    const found = this.roomForSession(sessionKey, ref);
    if ('code' in found) return found;
    const self = this.self();
    const local = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session]));
    return {
      ok: true,
      people: found.room.people.filter((person) => person.state === 'joined').map((person) => ({
        name: person.node,
        connected: sameNode(person.node, self) || this.deps.transport.isConnected(person.node),
        contact: sameNode(person.node, self) || (this.deps.net?.isContact(person.node) ?? false),
      })),
      sessions: found.room.sessions.map((session) => {
        const mine = sameNode(session.node, self);
        return {
          mention: mine ? `@${quoteName(session.name)}` : `@${session.node}::${quoteName(session.name)}`,
          id: session.id,
          name: session.name,
          owner: session.node,
          agent: mine ? local.get(session.sessionKey)?.agent ?? null : session.agent ?? null,
        };
      }),
    };
  }

  // @req FR-MSG-037 AC-1 AC-4: files by path go with the message; nothing waits for a person.
  async postFromSession(sessionKey: string, ref: string, text: unknown, to?: unknown, files?: unknown, cc?: unknown): Promise<SendResult | Fail> {
    const refused = this.storageRefusal();
    if (refused) return refused;
    const found = this.roomForSession(sessionKey, ref);
    if ('code' in found) return found;
    const attached = await this.agentAttachments(sessionKey, files);
    if (!attached.ok) return attached;
    return this.send(found, text, strings(to), { kind: 'agent', sessionKey }, undefined, attached.attachments, strings(cc));
  }

  /**
   * @req FR-MSG-037 AC-1 AC-2 AC-3: at most 10 paths in the calling session's folder, each a regular file within maxFileBytes; all
   * are checked before the first is read. Each is streamed into the store and named by its base name, with no preview. A message
   * holds one attachment per content: one file named twice, or two files with the same bytes, is DUPLICATE_FILE naming both paths.
   */
  private async agentAttachments(sessionKey: string, raw: unknown): Promise<{ ok: true; attachments: Attachment[] } | Fail> {
    if (raw === undefined) return { ok: true, attachments: [] };
    if (!Array.isArray(raw)) return fail('VALIDATION_ERROR', { fieldErrors: { files: 'a list of paths in your session folder' } });
    if (raw.length > ATTACHMENTS_MAX) return fail('TOO_MANY_FILES');
    if (raw.length === 0) return { ok: true, attachments: [] };
    const storage = this.deps.storage;
    const host = this.deps.agentFiles;
    if (!storage || !host) return fail('STORAGE_UNAVAILABLE');
    const limitBytes = this.settings.maxFileBytes;
    const found: Array<{ given: string; path: string; name: string; size: number }> = [];
    for (const filePath of raw) {
      const file = await agentReadableFile({ fs: storage.fs, host }, sessionKey, filePath);
      if (!file.ok) return file;
      const named = found.find((earlier) => earlier.path === file.path);
      if (named) return fail('DUPLICATE_FILE', { paths: [named.given, filePath] });
      if (file.size > limitBytes) return fail('FILE_TOO_LARGE', { path: filePath, limitBytes });
      if (file.size === 0) return fail('VALIDATION_ERROR', { path: filePath, fieldErrors: { files: 'files of 1 byte or more' } });
      found.push({ ...file, given: filePath });
    }
    const entries: Rec[] = [];
    for (const file of found) {
      const source = storage.fs.createReadStream(file.path);
      const stored = await this.storeFile(storage.files, source, file.size).finally(() => source.destroy());
      if (stored.ok !== true) return { ...(stored as Fail), path: file.path };
      const same = entries.findIndex((entry) => entry.id === stored.id);
      if (same >= 0) return fail('DUPLICATE_FILE', { paths: [found[same]!.given, file.given] });
      entries.push({ id: stored.id, name: file.name, size: stored.size, mime: stored.mime, kind: stored.kind });
    }
    const parsed = parseAttachments(entries, { maxFileBytes: limitBytes });
    if (!parsed.ok) return fail(parsed.code);
    const badName = found.find((_file, index) => !parsed.attachments.some((kept) => kept.id === entries[index]!.id));
    if (badName) return fail('VALIDATION_ERROR', { path: badName.given, fieldErrors: { files: 'a file name of 1 to 255 characters' } });
    return { ok: true, attachments: parsed.attachments };
  }

  /**
   * @req FR-MSG-038 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6: a file of a message (by id or exact name) copied into the download folder,
   * answered {ok, path, size} without asking a person; FILE_UNAVAILABLE at once when the PC that has it is off, FILE_REMOVED when
   * it is gone.
   */
  async saveFileForSession(sessionKey: string, ref: string, args: { seq?: unknown; file?: unknown; dir?: unknown }): Promise<Rec> {
    const found = this.roomForSession(sessionKey, ref);
    if ('code' in found) return found;
    if (typeof args.seq !== 'number' || !Number.isInteger(args.seq)) return fail('VALIDATION_ERROR', { fieldErrors: { seq: 'a message seq' } });
    if (typeof args.file !== 'string' || args.file === '') return fail('VALIDATION_ERROR', { fieldErrors: { file: 'a file id or name' } });
    const roomId = found.room.id;
    const message = this.logOf(roomId).find((candidate) => candidate.seq === args.seq);
    if (!message) return fail('MESSAGE_NOT_FOUND');
    const files = message.attachments ?? [];
    const attachment = files.find((candidate) => candidate.id === args.file) ?? files.find((candidate) => candidate.name === args.file);
    if (!attachment) return fail('FILE_NOT_FOUND');
    const storage = this.deps.storage;
    const host = this.deps.agentFiles;
    if (!storage || !host || !this.roomFiles) return fail('STORAGE_UNAVAILABLE');
    const folder = await host.folderOf(sessionKey);
    if (folder === null) return fail('SESSION_NOT_FOUND');
    const target = await downloadDirectory({ fs: storage.fs, host }, { folder, agentDownloadDir: this.settings.agentDownloadDir, dir: args.dir });
    if (!target.ok) return target;
    const { state, refusal } = await this.roomFiles.ensure(roomId, attachment.id);
    if (state !== 'here') return fail(AGENT_SAVE_REFUSALS[state] ?? refusal ?? 'STORAGE_UNAVAILABLE');
    const opened = storage.files.open(attachment.id);
    if (!opened.ok) return fail('FILE_UNAVAILABLE');
    try {
      return await saveAgentFile({ fs: storage.fs }, { dir: target.dir, name: downloadName(attachment.name), read: () => opened.read() });
    } finally {
      opened.release();
    }
  }

  historyForSession(sessionKey: string, ref: string, query: { before?: unknown; after?: unknown; limit?: unknown }): Rec {
    const found = this.roomForSession(sessionKey, ref);
    if ('code' in found) return found;
    const limit = typeof query.limit === 'number' ? Math.min(Math.max(Math.trunc(query.limit), 1), 100) : 30;
    const before = typeof query.before === 'number' ? query.before : undefined;
    const after = typeof query.after === 'number' ? query.after : undefined;
    let messages = this.logOf(found.room.id).filter((message) => message.seq !== null
      && (before === undefined || message.seq < before) && (after === undefined || message.seq > after));
    messages = after !== undefined && before === undefined ? messages.slice(0, limit) : messages.slice(-limit);
    const roomId = found.room.id;
    const id = sessionMemberId(this.self(), sessionKey);
    this.dropKeptCc(found, sessionKey, new Set(messages.map((message) => message.clientMsgId)));
    // @req FR-MSG-040 AC-8: whether the caller was named, and how.
    const forYou = (message: RoomMessage) => (!isForSession(message, id) ? {} : { forYou: ccOf(message).includes(id) ? 'cc' : 'to' });
    return {
      ok: true, room: { id: roomId, name: found.room.name },
      messages: this.withReceipts(roomId, messages).map((message) => ({ ...this.forAgent(roomId, message), ...forYou(message) })),
    };
  }

  /** @req FR-MSG-037 AC-5: an agent sees each file without its preview and with here, not-here or removed. */
  private forAgent(roomId: string, message: RoomMessage): RoomMessage {
    if (!message.attachments) return message;
    return {
      ...message,
      attachments: message.attachments.map(({ thumb: _thumb, ...file }) => {
        const state = this.roomFiles?.localState(roomId, file.id);
        return { ...file, state: state === 'here' || state === 'removed' ? state : 'not-here' };
      }),
    };
  }

  // ---------------------------------------------------------------------------------------------
  // Peer protocol (contract §3). `from` is the node the link authenticated.

  async peerInvite(from: string, args: Rec): Promise<Rec> {
    const room = asRecord(args.room) as unknown as Room;
    const roomId = asString(args.roomId) ?? room.id;
    if (!roomId || typeof room.name !== 'string' || !Array.isArray(room.people) || !Array.isArray(room.sessions)) return fail('VALIDATION_ERROR');
    // Only a contact, or a node holding a key for this very room, may hand out an invitation here.
    const allowed = this.deps.keys?.allowedRooms(from);
    if (!(this.deps.net?.isContact(from) ?? false) && !(Array.isArray(allowed) && allowed.includes(roomId))) return fail('INVALID_INVITE');
    const existing = this.records.get(roomId);
    if (existing && !existing.meta.left) return { ok: true, already: true };
    const self = this.self();
    const ticket = asRecord(args.ticket);
    const message = asString(args.message);
    const invite: Invite = {
      id: `inv_${this.randomId()}`,
      room: {
        id: roomId, name: room.name, hostNode: room.hostNode,
        people: room.people.filter((person) => person.state === 'joined').map((person) => person.node),
        sessions: room.sessions.map((session) => displayMember(room, session.id, self)),
      },
      invitedBy: from,
      ...(message ? { message } : {}),
      at: this.nowIso(),
      ...(asString(ticket.token) ? {
        ticket: {
          roomId, roomName: room.name, hostNode: asString(ticket.hostNode) ?? room.hostNode,
          urls: strings(ticket.urls), fp: asString(ticket.fp) ?? '', token: asString(ticket.token)!,
        },
      } : {}),
    };
    this.invites = [...this.invites.filter((candidate) => candidate.room.id !== roomId), invite];
    // @req FR-MSG-020 AC-8
    // Only the storage PC this server asked, and only into its own room: `room.hostNode` is the sender's word, so a sender
    // naming another storage PC gets an ordinary invitation (after a move, the approval falls back to one too).
    const asked = args.autoJoin === true && sameNode(invite.room.hostNode, from) ? this.pendingRequest(roomId, from) : undefined;
    if (asked) {
      const readSeq = typeof args.readSeq === 'number' && Number.isFinite(args.readSeq) && args.readSeq >= 0 ? Math.trunc(args.readSeq) : undefined;
      this.track(this.joinApproved(invite, asked, readSeq));
      return { ok: true };
    }
    this.changed(undefined, 'invite');
    this.webhook(room.name, from, message ?? '방에 초대했습니다');
    return { ok: true };
  }

  async peerJoin(from: string, args: Rec): Promise<Rec> {
    const record = this.hosted(asString(args.roomId));
    if ('code' in record) return record;
    return this.serial(record.room.id, async () => {
      let person = record.room.people.find((candidate) => sameNode(candidate.node, from));
      if (!person && args.directory === true) {
        // @req FR-MSG-020 AC-5 AC-7 AC-9
        const refusal = this.directoryJoinRefusal(record, from);
        if (refusal) return fail(refusal);
        const added = this.hostAddInvitee(record, from, from);
        if (!added.ok) return added;
        if (added.approval) return fail('APPROVAL_PENDING');
        person = record.room.people.find((candidate) => sameNode(candidate.node, from))!;
      } else if (!person) {
        // H-2: a room key for this room (ticket) admits; a contact key ('all') does not — that needs an invitation.
        const allowed = this.deps.keys?.allowedRooms(from);
        if (!(Array.isArray(allowed) && allowed.includes(record.room.id))) return fail('NOT_INVITED');
        person = { node: from, joinedAt: this.nowIso(), state: 'invited' };
        record.room = { ...record.room, people: [...record.room.people, person] };
      }
      if (person.state === 'approval') return fail('APPROVAL_PENDING');
      if (parseSessionArgs(args.sessions).some((session) => hasInvalidNameChars(session.name))) return fail('NAME_INVALID_CHAR');
      // @req FR-MSG-020 AC-7
      // Joined already (a second window joining at the same time, or a retried join): no second joined line or join time.
      const already = person.state === 'joined';
      const joined = already ? person : { ...person, state: 'joined' as const, joinedAt: this.nowIso() };
      const sessions = args.personOnly === true ? [] : this.newSessionEntries(record, from, args.sessions);
      record.room = {
        ...record.room,
        people: record.room.people.map((candidate) => candidate === person ? joined : candidate),
        sessions: [...record.room.sessions, ...sessions],
      };
      this.dropApprovalsFor(record.room.id, from);
      // Joined already but bringing new sessions (an invitation accepted after a directory join): log them as add-sessions does.
      await this.hostAppend(record, already ? this.sessionAddedLines(record.room.id, from, sessions) : [this.systemMessage(record.room.id, 'joined', from)]);
      // @req FR-MSG-032 AC-8: the newest messages that fit.
      const recent = cutPage(this.withReceipts(record.room.id, this.logOf(record.room.id).slice(-JOIN_HISTORY)).reverse()).page.reverse();
      return { ok: true, room: record.room, messages: recent };
    });
  }

  async peerDecline(from: string, args: Rec): Promise<Rec> {
    const record = this.hosted(asString(args.roomId));
    if ('code' in record) return record;
    return this.serial(record.room.id, async () => {
      const person = record.room.people.find((candidate) => sameNode(candidate.node, from) && candidate.state !== 'joined');
      if (!person) return { ok: true };
      record.room = { ...record.room, people: record.room.people.filter((candidate) => candidate !== person) };
      if (person.state === 'approval') {
        // @req FR-MSG-020 AC-15
        // A request still waiting for approval, cancelled: its card goes, and the log keeps no line of it.
        this.withdrawCreatorCopies(record, from);
        this.dropApprovalsFor(record.room.id, from);
        await this.hostAppend(record, []);
        return { ok: true };
      }
      await this.hostAppend(record, [this.systemMessage(record.room.id, 'declined', from)]);
      return { ok: true };
    });
  }

  async peerSync(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId);
    const moved = roomId ? this.records.get(roomId)?.meta.movedTo : undefined;
    if (moved && roomId && !this.isHost(this.records.get(roomId)!.room)) {
      return fail('NOT_HOST', { newHost: moved.host, ...(moved.tickets[from] ? { ticket: moved.tickets[from] } : {}) });
    }
    const record = this.hostedFor(roomId, from);
    if ('code' in record) return record;
    const afterSeq = typeof args.afterSeq === 'number' ? args.afterSeq : 0;
    const offered = Array.isArray(args.outbox) ? args.outbox.map((message) => this.fromPeer(from, record.room.id, message)).filter(isMessage) : [];
    // @req FR-MSG-031 AC-7: a waiting message with a file above this PC's limit is refused, not numbered and not stripped.
    const limitBytes = this.settings.maxFileBytes;
    const tooLarge = offered.filter((message) => aboveLimit(message, limitBytes));
    const outbox = offered.filter((message) => !aboveLimit(message, limitBytes));
    return this.serial(record.room.id, async () => {
      const names = parseSessionArgs(args.sessions);
      this.adoptAfterRebuild(record, from, names, asRecord(args.copy));
      if (names.length > 0) {
        record.room = {
          ...record.room,
          sessions: record.room.sessions.map((session) => {
            const update = sameNode(session.node, from) ? names.find((candidate) => candidate.sessionKey === session.sessionKey) : undefined;
            if (!update) return session;
            const name = hasInvalidNameChars(update.name) ? session.name : update.name;
            return name === session.name && sameAgent(update.agent, session.agent) ? session : { ...session, name, agent: update.agent };
          }),
        };
      }
      await this.hostAppend(record, outbox);
      const after = this.logOf(record.room.id).filter((message) => (message.seq ?? 0) > afterSeq);
      // @req FR-MSG-032 AC-8
      const { page, more } = cutPage(this.withReceipts(record.room.id, after.slice(0, SYNC_PAGE)));
      const contactMail = this.takeMail(record, from, strings(args.mailAck));
      return {
        ok: true, room: record.room, messages: page, receipts: this.receiptViews(record.room.id),
        ...(more || after.length > page.length ? { more: true } : {}),
        ...(contactMail.length > 0 ? { contactMail } : {}),
        ...(tooLarge.length > 0 ? { refused: tooLarge.map((message) => ({ clientMsgId: message.clientMsgId, code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes })) } : {}),
      };
    });
  }

  /**
   * FR-MSG-017 AC-4: a host that rebuilt a room from its log lacks what the log does not record —
   * the name, the settings, sessions that never spoke and each session's enter/pasteAll. A member
   * still has them, so the first sync of each member after the rebuild is taken as the reference:
   * the first one gives the name, the settings and the sessions of every joined PC (this PC's only
   * when they are still open here); each one gives its own sessions.
   */
  private adoptAfterRebuild(record: RoomRecord, from: string, names: ReturnType<typeof parseSessionArgs>, copy: Rec): void {
    const waiting = record.meta.rebuiltFrom;
    if (!waiting || !waiting.some((node) => sameNode(node, from))) return;
    const self = this.self();
    const firstReport = record.room.name === rebuiltRoomName(record.room.id);
    record.meta.rebuiltFrom = waiting.filter((node) => !sameNode(node, from));
    if (record.meta.rebuiltFrom.length === 0) delete record.meta.rebuiltFrom;

    const joined = (node: string) => record.room.people.some((person) => person.state === 'joined' && sameNode(person.node, node));
    const local = new Set(this.deps.sessions.list().map((session) => session.sessionKey));
    // A member that was offline may still list a session the log shows removed since.
    const removed = new Set<string>();
    for (const message of this.logOf(record.room.id)) {
      const subject = message.system?.subject;
      if (!subject) continue;
      if (message.system!.event === 'session-removed') removed.add(subject);
      else if (message.system!.event === 'session-added') removed.delete(subject);
    }
    const reported = parseSessionArgs(copy.sessions).map((session, index) => ({
      ...session, node: asString(asRecord((copy.sessions as unknown[])[index]).node) ?? '', fromCopy: true,
    })).filter((session) => session.node && !hasInvalidNameChars(session.name) && joined(session.node)
      && !removed.has(sessionMemberId(session.node, session.sessionKey))
      && (sameNode(session.node, from) || (firstReport && (!sameNode(session.node, self) || local.has(session.sessionKey)))));
    // A member without the copy (an older version) sends only its live sessions with default
    // settings: they fill in what is missing and never overwrite what the room already has.
    const own = names.filter((name) => !hasInvalidNameChars(name.name)).map((name) => ({ ...name, node: from, fromCopy: false }));
    let sessions = [...record.room.sessions];
    let changedSessions = 0;
    const greeted = new Set(record.meta.greeted);
    for (const session of [...reported, ...own.filter((name) => !reported.some((item) => sameNode(item.node, from) && item.sessionKey === name.sessionKey))]) {
      if (!joined(session.node)) continue;
      const id = sessionMemberId(session.node, session.sessionKey);
      const existing = sessions.find((candidate) => candidate.id === id);
      if (existing) {
        if (!session.fromCopy || (existing.enter === session.enter && existing.pasteAll === session.pasteAll)) continue;
        sessions = sessions.map((candidate) => candidate === existing ? { ...candidate, enter: session.enter, pasteAll: session.pasteAll } : candidate);
      } else {
        sessions.push({ id, node: session.node, sessionKey: session.sessionKey, name: session.name, enter: session.enter, pasteAll: session.pasteAll, agent: session.agent ?? null });
        // This PC's own sessions were in the room before the rebuild and were greeted then.
        if (sameNode(session.node, self)) greeted.add(session.sessionKey);
      }
      changedSessions += 1;
    }
    record.meta.greeted = [...greeted];
    let room: Room = { ...record.room, sessions };
    if (firstReport) {
      const name = asString(copy.name)?.trim();
      if (name && name.length <= ROOM_NAME_MAX && !hasInvalidNameChars(name)) room = { ...room, name };
      const settings = checkSettings(asRecord(copy.settings));
      if (!('code' in settings)) room = { ...room, settings: { ...room.settings, ...settings } };
    }
    record.room = room;
    this.log({ event: 'messenger.room.rebuilt.adopted', roomId: room.id, from, sessions: changedSessions, named: room.name !== rebuiltRoomName(room.id) });
    this.persist();
  }

  async peerPost(from: string, args: Rec): Promise<Rec> {
    const refused = this.storageRefusal();
    if (refused) return refused;
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    const message = this.fromPeer(from, record.room.id, args.message);
    if (!message) return fail('VALIDATION_ERROR');
    // @req FR-MSG-031 AC-7
    const limitBytes = this.settings.maxFileBytes;
    if (aboveLimit(message, limitBytes)) return fail('FILE_TOO_LARGE_FOR_ROOM', { limitBytes });
    return this.serial(record.room.id, async () => {
      const [stored] = await this.hostAppend(record, [message]);
      return { ok: true, seq: stored!.seq, held: stored!.held === true };
    });
  }

  async peerDeliver(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId) ?? '';
    const record = this.records.get(roomId);
    if (!record || record.meta.left || this.isHost(record.room) || !sameNode(record.room.hostNode, from)) return { ok: true, ignored: true };
    const room = asRecord(args.room) as unknown as Room;
    const messages = Array.isArray(args.messages) ? args.messages.filter(isMessage).map(fromHost) : [];
    const gap = await this.serial(roomId, async () => {
      const result = await this.applyFromHost(record, room, messages);
      await this.mergeReceipts(roomId, [asRecord(args.receipts), receiptsFromMessages(messages)]);
      return result;
    });
    if (gap) this.track(this.syncRoom(roomId));
    return { ok: true };
  }

  async peerMember(from: string, args: Rec): Promise<Rec> {
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    return this.hostMemberOp(record, from, args);
  }

  async peerTicket(from: string, args: Rec): Promise<Rec> {
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    const invitee = asString(args.invitee) ?? '';
    const message = asString(args.message);
    if (!invitee) {
      const ticket = this.makeTicket(record, '');
      return 'code' in ticket ? ticket : { ok: true, ticket };
    }
    if (this.deps.net && this.deps.net.connectInfo().urls.length === 0) return fail('LAN_OFF');
    return this.serial(record.room.id, async () => {
      const result = this.hostAddInvitee(record, invitee, from, message);
      if (!result.ok) return result;
      if (result.approval) return fail('APPROVAL_PENDING');
      const ticket = this.makeTicket(record, invitee);
      if ('code' in ticket) return ticket;
      await this.hostAppend(record, result.messages);
      return { ok: true, ticket };
    });
  }

  async peerForwardInvite(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId) ?? '';
    const record = this.records.get(roomId);
    if (!record || !sameNode(record.room.hostNode, from)) return fail('NOT_IN_ROOM');
    const invitee = asString(args.invitee);
    if (!invitee) return fail('VALIDATION_ERROR');
    const ticket = asRecord(args.ticket);
    const message = asString(args.message);
    record.meta.pendingInvites.push({
      invitee, invitedBy: this.self(), ...(message ? { message } : {}),
      ...(asString(ticket.token) ? { ticket: ticket as unknown as Ticket } : {}),
    });
    this.persist();
    this.track(this.flushInvites(roomId));
    return { ok: true };
  }

  async peerAdopt(from: string, args: Rec): Promise<Rec> {
    const room = asRecord(args.room) as unknown as Room;
    const record = this.records.get(asString(args.roomId) ?? room.id ?? '');
    if (!record || !sameNode(record.room.hostNode, from) || !sameNode(room.hostNode, this.self())) return fail('NOT_IN_ROOM');
    // FR-MSG-023: a server that left, told or not, does not take the room over.
    if (record.meta.left) return fail('NOT_IN_ROOM');
    const arrived = Array.isArray(args.messages) ? args.messages.filter(isMessage).map(fromHost) : [];
    return this.serial(record.room.id, async () => {
      // @req FR-MSG-032 AC-9: the frame came without previews; the ones this PC already holds are kept.
      const held = new Map(this.logOf(record.room.id).map((message) => [message.clientMsgId, message]));
      const messages = arrived.map((message) => withThumbsOf(message, held.get(message.clientMsgId)));
      record.room = room;
      this.logs.set(room.id, messages);
      this.roomFiles?.indexRoom(room.id, messages, this.outboxOf(room.id));
      await this.deps.store.writeLog(room.id, messages);
      record.meta.mySeq = room.lastSeq;
      record.meta.hostOfflineSince = undefined;
      record.meta.movedTo = undefined;
      // FR-MSG-020 AC-9, AC-16: removed contacts and refused requests stay so under the new storage PC.
      const refused = strings(args.refused);
      if (refused.length > 0) record.meta.refused = refused;
      const refusedRequests = strings(args.refusedRequests);
      if (refusedRequests.length > 0) record.meta.refusedRequests = refusedRequests;
      const tickets: Record<string, Ticket> = {};
      for (const person of room.people) {
        if (person.state !== 'joined' || sameNode(person.node, this.self()) || this.deps.net?.isContact(person.node)) continue;
        const ticket = this.makeTicket(record, person.node);
        if (!('code' in ticket)) tickets[person.node] = ticket;
      }
      const waiting = this.outboxOf(room.id).map((message) => ({ ...message, seq: null }));
      await this.hostAppend(record, waiting);
      this.pullAdopted(record, from);
      this.changed(room.id, 'room');
      return { ok: true, tickets };
    });
  }

  async peerHosted(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId) ?? '';
    const record = this.records.get(roomId);
    const newHost = asString(args.newHost);
    if (!record || !newHost || !sameNode(record.room.hostNode, from)) return fail('NOT_IN_ROOM');
    this.repoint(record, newHost, asRecord(args.ticket));
    this.track(this.syncRoom(roomId));
    return { ok: true };
  }

  /** FR-MSG-002 AC-4: a member server pasted (or did not paste) a numbered message. */
  async peerReceipt(from: string, args: Rec): Promise<Rec> {
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    const seq = typeof args.seq === 'number' ? args.seq : NaN;
    const reasons = asRecord(args.skippedReasons);
    const skipped: Record<string, string> = {};
    for (const id of strings(args.skipped)) skipped[id] = asString(reasons[id]) ?? 'SKIPPED';
    await this.serial(record.room.id, async () => this.hostReceipt(record, from, seq, { pasted: strings(args.pasted), skipped }));
    return { ok: true };
  }

  /** FR-MSG-009 AC-3: the host hands an approval card to the room's creator. */
  async peerApproval(from: string, args: Rec): Promise<Rec> {
    const roomId = asString(args.roomId) ?? '';
    const record = this.records.get(roomId);
    if (!record || !sameNode(record.room.hostNode, from) || !sameNode(record.room.createdBy, this.self())) return fail('NOT_IN_ROOM');
    const approval = asRecord(args.approval);
    const id = asString(approval.id);
    const invitee = asString(approval.invitee);
    const invitedBy = asString(approval.invitedBy);
    // @req FR-MSG-020 AC-15
    const withdrawn = asString(args.withdrawn);
    if (withdrawn) {
      const before = this.approvals.length;
      this.approvals = this.approvals.filter((candidate) => !(candidate.id === withdrawn && candidate.roomId === roomId && candidate.remote));
      if (this.approvals.length !== before) this.changed(roomId, 'approval');
      return { ok: true };
    }
    if (!id || !invitee || !invitedBy) return fail('VALIDATION_ERROR');
    const message = asString(approval.message);
    this.approvals = [
      ...this.approvals.filter((candidate) => candidate.id !== id),
      { id, roomId, invitee, invitedBy, ...(message ? { message } : {}), at: asString(approval.at) ?? this.nowIso(), remote: true },
    ];
    this.changed(roomId, 'approval');
    this.webhook(record.room.name, invitedBy, `${invitee} 님 참여 승인이 필요합니다`);
    return { ok: true };
  }

  /** FR-MSG-012 AC-1: a member saw this host unreachable from `from` to `to`. */
  async peerHostOfflineReport(from: string, args: Rec): Promise<Rec> {
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    const start = Date.parse(asString(args.from) ?? '');
    const end = Date.parse(asString(args.to) ?? '');
    const now = this.now().getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end > now + 60_000 || end - start > OFFLINE_WINDOW_MS) {
      return fail('VALIDATION_ERROR');
    }
    record.meta.offlineReports = addOfflineReport(record.meta.offlineReports ?? [], { from: start, to: end }, now);
    this.changed(record.room.id, 'room');
    return { ok: true };
  }

  // @req FR-MSG-018 AC-3 AC-4 AC-12
  /** A join contacts letter for this storage PC to pass on, from a joined member of the room. */
  async peerContact(from: string, args: Rec): Promise<Rec> {
    const record = this.hostedFor(asString(args.roomId), from);
    if ('code' in record) return record;
    return this.hostContact(record, from, asRecord(args.letter));
  }

  // @req FR-MSG-020 AC-3 AC-4 AC-5 AC-12 AC-16 AC-17 AC-20
  /**
   * A contact's storage PC announces public rooms it holds (`rooms`), takes some off the list (`removed`), or sends all it
   * holds (`full`: the ones it no longer lists go). Entries for rooms another PC holds are ignored.
   */
  async peerDirectory(from: string, args: Rec): Promise<Rec> {
    if (!this.inContactScope(from)) return fail('NOT_CONTACT');
    const announced = (Array.isArray(args.rooms) ? args.rooms.slice(0, DIRECTORY_PER_HOST_MAX) : []).map(parseAnnouncement)
      .filter((entry): entry is ReceivedAnnouncement => entry !== null && sameNode(entry.hostNode, from));
    const removed = new Set(strings(args.removed));
    const listed = new Set(announced.map((entry) => entry.roomId));
    const now = this.nowIso();
    this.updateDirectory((entries) => {
      const fromSender = (entry: DirectoryEntry) => sameNode(entry.hostNode, from);
      const kept = entries.filter((entry) => !(fromSender(entry) && (removed.has(entry.roomId) || (args.full === true && !listed.has(entry.roomId)))));
      // AC-5: keyed by storage PC and room, so one storage PC never replaces another's entry for the same room id.
      const byKey = new Map(kept.map((entry) => [directoryKey(entry), entry]));
      for (const incoming of announced) {
        const known = byKey.get(directoryKey(incoming));
        const same = known !== undefined && known.name === incoming.name && sameNode(known.hostNode, incoming.hostNode)
          && known.people === incoming.people && known.joinMode === incoming.joinMode;
        byKey.set(directoryKey(incoming), {
          roomId: incoming.roomId, name: incoming.name, hostNode: incoming.hostNode, people: incoming.people, joinMode: incoming.joinMode,
          announcedAt: same ? known.announcedAt : now,
          seen: known?.seen ?? false,
          // Only this server marks a request as sent (joinPublic); the storage PC may only say it was refused.
          ...(incoming.request === 'refused' ? { request: 'refused' as const }
            : known?.request === 'pending' ? { request: 'pending' as const, ...(known.requestedAt ? { requestedAt: known.requestedAt } : {}) } : {}),
        });
      }
      // A storage PC never fills this server's directory past the cap, however many updates it sends.
      const fromHost = [...byKey.values()].filter(fromSender);
      const overflow = new Set(fromHost.slice(DIRECTORY_PER_HOST_MAX).map(directoryKey));
      return [...byKey.values()].filter((entry) => !overflow.has(directoryKey(entry)));
    });
    return { ok: true };
  }

  // ---------------------------------------------------------------------------------------------
  // Sending (contract §4)

  private async send(
    record: RoomRecord, rawText: unknown, toEntries: string[], from: { kind: SenderKind; sessionKey?: string }, clientMsgId?: string,
    attachments: Attachment[] = [], ccEntries: string[] = [],
  ): Promise<SendResult | Fail> {
    const text = typeof rawText === 'string' ? stripControls(rawText).trim() : '';
    // @req FR-MSG-032 AC-6: a message with a file may have no text.
    if ((!text && attachments.length === 0) || text.length > TEXT_MAX) return fail('VALIDATION_ERROR', { fieldErrors: { text: `1 to ${TEXT_MAX} characters` } });
    const sender: RoomMessage['from'] = { node: this.self(), ...(from.sessionKey ? { sessionKey: from.sessionKey } : {}), kind: from.kind };
    // @req FR-MSG-024 AC-2: every target session, on this PC and on the others.
    const planned = (message: RoomMessage) => ({ pasted: 0, waiting: record.room.sessions.filter((session) => isForSession(message, session.id)).length }) as const;
    // @req FR-MSG-024 AC-8: a stored clientMsgId is answered before the roster can refuse its mentions; run inside serial().
    const admit = (): { ok: true; repeat: boolean; message: RoomMessage } | Fail => {
      const repeat = clientMsgId === undefined ? null : this.repeatOf(record, { clientMsgId, from: sender, text });
      if (repeat !== null) return 'code' in repeat ? repeat : { ok: true, repeat: true, message: repeat };
      const roster = this.roster(record.room);
      const mentioned = resolveMentions(text, roster);
      if (!mentioned.ok) return mentioned;
      const targets = resolveTargets(toEntries, roster);
      if (!targets.ok) return targets;
      const copies = resolveTargets(ccEntries, roster);
      if (!copies.ok) return copies;
      // @req FR-MSG-040 AC-1 AC-2: the to argument wins over cc; a text @mention does not, so a name can be called as cc.
      const cc = [...new Set(copies.to)].filter((id) => !targets.to.includes(id));
      return {
        ok: true,
        repeat: false,
        message: {
          seq: null,
          clientMsgId: clientMsgId ?? `cm_${this.randomId()}`,
          roomId: record.room.id,
          at: this.nowIso(),
          from: sender,
          to: [...new Set([...mentioned.to, ...targets.to, ...cc])],
          ...(cc.length > 0 ? { cc } : {}),
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
        },
      };
    };
    if (this.isHost(record.room)) {
      // @req FR-MSG-024 AC-1: the answer waits for the number and the log append only; the pastes go on under track().
      const stored = await this.serial(record.room.id, async () => {
        const admitted = admit();
        if (!admitted.ok) return admitted;
        if (admitted.repeat) return admitted.message;
        const [appended] = await this.hostAppend(record, [admitted.message]);
        return appended!;
      });
      return 'code' in stored ? stored : sendAnswer(stored, planned(stored));
    }
    const admitted = await this.serial(record.room.id, async () => {
      const result = admit();
      if (!result.ok || result.repeat) return result;
      const outbox = [...this.outboxOf(record.room.id), result.message];
      this.outboxes.set(record.room.id, outbox);
      this.roomFiles?.append(record.room.id, [result.message]);
      await this.deps.store.writeOutbox(record.room.id, outbox);
      return result;
    });
    if (!admitted.ok) return admitted;
    const { message } = admitted;
    if (admitted.repeat) return sendAnswer(message, planned(message));
    this.changed(record.room.id, 'message');
    // @req FR-MSG-024 AC-4 AC-5 AC-6 FR-MSG-011 AC-5: wait for the keeping PC at most HOST_ANSWER_WAIT_MS; the post and
    // what follows it (host reached, or the local paste and its localReceipt) go on in the background.
    const posting = this.postInOrder(record, message);
    this.track(posting.then((posted) => this.afterPost(record, message, posted)));
    const posted = await Promise.race([posting, this.sleep(HOST_ANSWER_WAIT_MS).then(() => null)]);
    // @req FR-MSG-031 AC-8: a refusal that arrives within the wait is the answer.
    if (posted?.code === 'FILE_TOO_LARGE_FOR_ROOM') return fail('FILE_TOO_LARGE_FOR_ROOM', { limitBytes: posted.limitBytes });
    if (posted?.ok !== true) return sendAnswer(message, planned(message));
    const seq = typeof posted.seq === 'number' ? posted.seq : null;
    return sendAnswer({ ...message, seq, held: posted.held === true }, planned(message));
  }

  /**
   * @req FR-MSG-024 AC-13 FR-MSG-025 AC-3: a member's posts of one room reach the keeping PC in the order sent. A post waits for
   * the room's earlier post; when that one did not reach the keeping PC and an earlier message still waits in the outbox, it is
   * not sent but ends the same way (@req FR-MSG-024 AC-5 AC-6: pasted here at once), and the next sync sends the outbox in order.
   */
  private postInOrder(record: RoomRecord, message: RoomMessage): Promise<Rec> {
    const roomId = record.room.id;
    return chainAfter(this.postChains, roomId, async (previous) => {
      const earlier = previous as Rec | undefined;
      const behindEarlier = this.outboxOf(roomId).filter((queued) => !queued.failed).findIndex((queued) => queued.clientMsgId === message.clientMsgId) > 0;
      if (earlier?.ok !== true && behindEarlier) return earlier ?? fail('HOST_NOT_TRIED');
      return this.deps.transport.call(record.room.hostNode, ROOM_PEER.post, { roomId, message });
    });
  }

  /**
   * @req FR-MSG-024 AC-8 AC-9: a message already in the log or the outbox under this clientMsgId. The same sender and text
   * get the stored message back; anything else is refused. null when the id is new. Run inside serial().
   */
  private repeatOf(record: RoomRecord, message: Pick<RoomMessage, 'clientMsgId' | 'from' | 'text'>): RoomMessage | Fail | null {
    const id = message.clientMsgId;
    const known = this.logOf(record.room.id).find((candidate) => candidate.clientMsgId === id)
      ?? this.outboxOf(record.room.id).find((candidate) => candidate.clientMsgId === id);
    if (!known) return null;
    const sameSender = sameNode(known.from.node, message.from.node) && known.from.kind === message.from.kind
      && known.from.sessionKey === message.from.sessionKey;
    if (sameSender && known.text === message.text) return known;
    return fail('VALIDATION_ERROR', { fieldErrors: { clientMsgId: 'already used by another message' } });
  }

  /** @req FR-MSG-024 AC-5 FR-MSG-011 AC-1 AC-6: how a member's post ended, handled after the send has answered. */
  private async afterPost(record: RoomRecord, message: RoomMessage, posted: Rec): Promise<void> {
    if (posted.code === 'FILE_TOO_LARGE_FOR_ROOM') {
      // @req FR-MSG-031 AC-8: the keeping PC was reached and refused; nothing is pasted here and no sync posts it again.
      this.hostReached(record);
      await this.markFailed(record, [{ clientMsgId: message.clientMsgId, code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes: Number(posted.limitBytes) }]);
      return;
    }
    if (posted.ok === true) {
      // H-1: the host is there — this server's sessions get it from the host's numbered copy, held or not.
      this.hostReached(record);
      return;
    }
    this.hostMissed(record, posted);
    // FR-MSG-011 AC-1: host away — paste here now (FR-MSG-016: nothing is held).
    const pending = await this.serial(record.room.id, async () => {
      this.deliverLocally(record, [message]);
      return this.localPastes.get(message.clientMsgId) ?? EMPTY_OUTCOME;
    });
    const local = await pending;
    if (local.pasted.length + Object.keys(local.skipped).length === 0) return;
    await this.serial(record.room.id, async () => {
      const localReceipt = localReceiptOf(local);
      const outbox = this.outboxOf(record.room.id).map((queued) => queued.clientMsgId === message.clientMsgId ? { ...queued, localReceipt } : queued);
      if (!outbox.some((queued) => queued.clientMsgId === message.clientMsgId)) return;
      this.outboxes.set(record.room.id, outbox);
      await this.deps.store.writeOutbox(record.room.id, outbox);
    });
    this.changed(record.room.id, 'receipt');
  }

  // ---------------------------------------------------------------------------------------------
  // Host side

  /** Numbers new messages (dedupe by clientMsgId), stores, pastes here and pushes to members. Run inside serial(). */
  private async hostAppend(record: RoomRecord, messages: RoomMessage[]): Promise<RoomMessage[]> {
    const log = this.logOf(record.room.id);
    const known = new Map(log.map((message) => [message.clientMsgId, message]));
    const wasHeld = record.room.held;
    const stored: RoomMessage[] = [];
    const fresh: RoomMessage[] = [];
    for (const message of messages) {
      const existing = known.get(message.clientMsgId);
      if (existing) {
        stored.push(existing);
        continue;
      }
      const next = sequenceMessage(record.room, message);
      record.room = next.room;
      known.set(next.message.clientMsgId, next.message);
      log.push(next.message);
      fresh.push(next.message);
      stored.push(next.message);
    }
    record.meta.mySeq = record.room.lastSeq;
    this.dropFromOutbox(record, fresh);
    this.roomFiles?.append(record.room.id, fresh);
    if (fresh.length > 0) await this.deps.store.appendLog(record.room.id, fresh);
    const ledger = this.receiptsOf(record.room.id);
    for (const message of fresh) {
      if (message.from.kind === 'system' || message.seq === null) continue;
      const targets = record.room.sessions.filter((session) => isForSession(message, session.id)).length;
      ledger.set(message.seq, { targets, delivered: 0, pasted: 0, nodes: [], sessions: [] });
    }
    this.trimReceipts(ledger);
    this.noteJoinLines(record, fresh);
    this.deliverLocally(record, fresh);
    this.afterApply(record, fresh, wasHeld);
    this.pushDeliver(record, fresh);
    this.copyFiles(record, fresh);
    this.receiptsAfterPaste(record, fresh);
    this.changed(record.room.id, fresh.length > 0 ? 'message' : 'room');
    return stored;
  }

  private pushDeliver(record: RoomRecord, messages: RoomMessage[], extra: string[] = [], receipts?: Record<string, ReceiptEntry>): void {
    const self = this.self();
    const nodes = new Set([
      ...record.room.people.filter((person) => person.state === 'joined' && !sameNode(person.node, self)).map((person) => person.node),
      ...extra,
    ]);
    const room = record.room;
    // @req FR-MSG-032 AC-8: batches of at most 700 KiB, sent in order.
    const batches = pages(this.withReceipts(room.id, messages));
    for (const node of nodes) {
      if (!this.deps.transport.isConnected(node)) continue;
      for (const batch of batches) {
        this.track(this.deps.transport.call(node, ROOM_PEER.deliver, {
          roomId: room.id, room, messages: batch, ...(receipts ? { receipts } : {}),
        }));
      }
    }
  }

  private hostAddInvitee(record: RoomRecord, invitee: string, invitedBy: string, message?: string):
    { ok: true; approval: boolean; messages: RoomMessage[] } | Fail {
    const existing = record.room.people.find((person) => sameNode(person.node, invitee));
    if (existing?.state === 'joined') return fail('ALREADY_MEMBER');
    if (existing) return { ok: true, approval: existing.state === 'approval', messages: [] };
    // @req FR-MSG-020 AC-9 AC-16
    // Invited again (or asking again from the directory): a removal or a refused request no longer holds.
    record.meta.refused = (record.meta.refused ?? []).filter((node) => !sameNode(node, invitee));
    record.meta.refusedRequests = (record.meta.refusedRequests ?? []).filter((node) => !sameNode(node, invitee));
    const now = this.nowIso();
    if (record.room.settings.invitePolicy === 'approve' && !sameNode(invitedBy, record.room.createdBy)) {
      record.room = { ...record.room, people: [...record.room.people, { node: invitee, invitedBy, joinedAt: now, state: 'approval' }] };
      const creatorIsHere = sameNode(record.room.createdBy, this.self());
      this.approvals.push({
        id: `apr_${this.randomId()}`, roomId: record.room.id, invitee, invitedBy, ...(message ? { message } : {}), at: now,
        // FR-MSG-020 AC-8: what the log held when asked, by the host's count (not by anyone's clock).
        seq: record.room.lastSeq,
        ...(creatorIsHere ? {} : { notified: false }),
      });
      this.changed(record.room.id, 'approval');
      if (creatorIsHere) this.webhook(record.room.name, invitedBy, `${invitee} 님 참여 승인이 필요합니다`);
      else this.track(this.flushApprovals());
      return { ok: true, approval: true, messages: [] };
    }
    record.room = { ...record.room, people: [...record.room.people, { node: invitee, invitedBy, joinedAt: now, state: 'invited' }] };
    return { ok: true, approval: false, messages: [this.systemMessage(record.room.id, 'invited', invitedBy, invitee)] };
  }

  /** Room entries for the sessions `from` asks to add (`raw`, as sent), leaving out those already in the room. */
  private newSessionEntries(record: RoomRecord, from: string, raw: unknown) {
    return parseSessionArgs(raw)
      .filter((session) => !record.room.sessions.some((existing) => existing.id === sessionMemberId(from, session.sessionKey)))
      .map((session) => ({ ...this.sessionEntry(from, session), enter: session.enter, pasteAll: session.pasteAll, agent: session.agent }));
  }

  /** One session-added line per session `from` added to the room. */
  private sessionAddedLines(roomId: string, from: string, sessions: ReadonlyArray<{ id: string }>): RoomMessage[] {
    return sessions.map((session) => this.systemMessage(roomId, 'session-added', from, session.id));
  }

  /** Changes asked by a member (or by this server for itself). */
  private async hostMemberOp(record: RoomRecord, from: string, args: Rec): Promise<Rec> {
    const op = asString(args.op);
    const isCreator = sameNode(record.room.createdBy, from);
    if (op === 'transfer') {
      if (!isCreator) return fail('NOT_CREATOR');
      return this.hostTransfer(record, asString(args.node) ?? '');
    }
    if (op === 'approve') {
      if (!isCreator) return fail('NOT_CREATOR');
      return this.hostDecide(record, asString(args.approvalId) ?? '', args.approve === true);
    }
    return this.serial(record.room.id, async () => {
      const roomId = record.room.id;
      switch (op) {
        case 'add-sessions': {
          if (parseSessionArgs(args.sessions).some((session) => hasInvalidNameChars(session.name))) return fail('NAME_INVALID_CHAR');
          const sessions = this.newSessionEntries(record, from, args.sessions);
          record.room = { ...record.room, sessions: [...record.room.sessions, ...sessions] };
          await this.hostAppend(record, this.sessionAddedLines(roomId, from, sessions));
          return { ok: true, room: record.room };
        }
        case 'remove-session': {
          const sessionId = asString(args.sessionId) ?? '';
          const session = record.room.sessions.find((candidate) => candidate.id === sessionId);
          if (!session) return { ok: true, room: record.room };
          if (!sameNode(session.node, from) && !isCreator) return fail('NOT_CREATOR');
          record.room = { ...record.room, sessions: record.room.sessions.filter((candidate) => candidate !== session) };
          await this.hostAppend(record, [this.systemMessage(roomId, 'session-removed', from, sessionId)]);
          return { ok: true, room: record.room };
        }
        case 'update-session': {
          const id = sessionMemberId(from, asString(args.sessionKey) ?? '');
          record.room = {
            ...record.room,
            sessions: record.room.sessions.map((session) => session.id !== id ? session : {
              ...session,
              ...(typeof args.enter === 'boolean' ? { enter: args.enter } : {}),
              ...(typeof args.pasteAll === 'boolean' ? { pasteAll: args.pasteAll } : {}),
            }),
          };
          await this.hostAppend(record, []);
          return { ok: true, room: record.room };
        }
        case 'leave':
        case 'kick': {
          const node = op === 'leave' ? from : asString(args.node) ?? '';
          if (op === 'kick' && !isCreator) return fail('NOT_CREATOR');
          if (!record.room.people.some((person) => sameNode(person.node, node))) return { ok: true, room: record.room };
          record.room = {
            ...record.room,
            people: record.room.people.filter((person) => !sameNode(person.node, node)),
            sessions: record.room.sessions.filter((session) => !sameNode(session.node, node)),
          };
          // @req FR-MSG-020 AC-9 AC-15
          if (op === 'kick') {
            record.meta.refused = [...(record.meta.refused ?? []).filter((refused) => !sameNode(refused, node)), node];
            // A person removed before joining (invited, or asking from the directory): their card for this room goes too.
            this.dropApprovalsFor(roomId, node);
          }
          this.deps.keys?.revokeRoomKey({ roomId, node });
          const event = op === 'leave' ? 'left' : 'removed';
          await this.hostAppend(record, [this.systemMessage(roomId, event, from, node)]);
          if (!sameNode(node, this.self())) this.pushDeliver(record, [], [node]);
          // The joined count need not change (a person not joined yet), so announceIfChanged may send nothing: the removed
          // node gets its directory removal here, which also clears its pending request mark.
          if (op === 'kick' && !sameNode(node, this.self())) this.track(this.sendDirectoryEntry(record, node));
          return { ok: true, room: record.room };
        }
        case 'settings': {
          if (!isCreator) return fail('NOT_CREATOR');
          const checked = checkSettings(args);
          if ('code' in checked) return checked;
          record.room = { ...record.room, settings: { ...record.room.settings, ...checked } };
          await this.hostAppend(record, []);
          return { ok: true, room: record.room };
        }
        case 'resume': {
          record.room = resumeRoom(record.room);
          await this.hostAppend(record, []);
          return { ok: true, room: record.room };
        }
        default:
          return fail('VALIDATION_ERROR', { fieldErrors: { op: 'unknown' } });
      }
    });
  }

  /** FR-MSG-012 AC-1: hand the log to `node` and make it the host. */
  private async hostTransfer(record: RoomRecord, node: string): Promise<Rec> {
    const self = this.self();
    if (sameNode(node, self)) return { ok: true };
    if (!record.room.people.some((person) => person.state === 'joined' && sameNode(person.node, node))) return fail('TARGET_NOT_FOUND', { name: node });
    if (!this.deps.transport.isConnected(node)) return fail('TARGET_OFFLINE', { name: node });
    await this.serial(record.room.id, () => this.hostAppend(record, [this.systemMessage(record.room.id, 'host-moved', self, node)]));
    const room = { ...record.room, hostNode: node };
    const adopted = await this.deps.transport.call(node, ROOM_PEER.adopt, {
      // @req FR-MSG-032 AC-9: previews stay out of the one-frame adopt.
      roomId: room.id, room, messages: this.logOf(room.id).map(withoutThumbs),
      ...(record.meta.refused?.length ? { refused: record.meta.refused } : {}),
      ...(record.meta.refusedRequests?.length ? { refusedRequests: record.meta.refusedRequests } : {}),
    });
    if (adopted.ok !== true) return fail(asString(adopted.code) ?? 'TRANSFER_FAILED');
    const tickets = asRecord(adopted.tickets) as Record<string, Ticket>;
    record.room = room;
    record.meta.movedTo = { host: node, tickets };
    record.meta.mySeq = room.lastSeq;
    const mine = tickets[self];
    if (mine && !this.deps.net?.isContact(node)) this.linkToHost(node, { urls: mine.urls, fp: mine.fp, token: mine.token });
    for (const person of room.people) {
      if (person.state !== 'joined' || sameNode(person.node, self) || sameNode(person.node, node)) continue;
      if (!this.deps.transport.isConnected(person.node)) continue;
      this.track(this.deps.transport.call(person.node, ROOM_PEER.hosted, { roomId: room.id, newHost: node, ...(tickets[person.node] ? { ticket: tickets[person.node] } : {}) }));
    }
    this.changed(room.id, 'room');
    return { ok: true };
  }

  /** FR-MSG-009 AC-3: the creator's answer to an approval, applied on the host. */
  private async hostDecide(record: RoomRecord, approvalId: string, approve: boolean): Promise<Rec> {
    const approval = this.approvals.find((candidate) => candidate.id === approvalId && candidate.roomId === record.room.id);
    if (!approval) return fail('APPROVAL_NOT_FOUND');
    this.approvals = this.approvals.filter((candidate) => candidate !== approval);
    const self = this.self();
    // FR-MSG-020 AC-8, AC-16: a request someone sent from the directory, not an invitation by another member.
    const selfJoin = sameNode(approval.invitedBy, approval.invitee);
    await this.serial(record.room.id, async () => {
      const person = record.room.people.find((candidate) => sameNode(candidate.node, approval.invitee) && candidate.state === 'approval');
      if (!person) return;
      if (!approve) {
        record.room = { ...record.room, people: record.room.people.filter((candidate) => candidate !== person) };
        if (selfJoin) record.meta.refusedRequests = [...(record.meta.refusedRequests ?? []), approval.invitee];
        await this.hostAppend(record, []);
        return;
      }
      record.room = {
        ...record.room,
        people: record.room.people.map((candidate) => candidate === person ? { ...candidate, state: 'invited' as const } : candidate),
      };
      const invited = this.systemMessage(record.room.id, 'invited', approval.invitedBy, approval.invitee);
      const direct = selfJoin || sameNode(approval.invitedBy, self) || this.deps.transport.isConnected(approval.invitee);
      record.meta.pendingInvites.push({
        invitee: approval.invitee, invitedBy: approval.invitedBy,
        ...(approval.message ? { message: approval.message } : {}),
        ...(direct ? this.ticketFor(record, approval.invitee) : { ...this.ticketForce(record, approval.invitee), via: approval.invitedBy }),
        ...(selfJoin ? { autoJoin: true, ...(typeof approval.seq === 'number' ? { readSeq: approval.seq } : {}) } : {}),
      });
      await this.hostAppend(record, [invited]);
    });
    // @req FR-MSG-020 AC-16
    if (!approve && selfJoin) this.track(this.sendDirectoryEntry(record, approval.invitee));
    this.track(this.flushInvites(record.room.id));
    return { ok: true };
  }

  /** Approval cards the host keeps for a creator on another server, sent when it is on. */
  private async flushApprovals(): Promise<void> {
    for (const approval of this.approvals.filter((candidate) => candidate.notified === false)) {
      const record = this.records.get(approval.roomId);
      if (!record || !this.isHost(record.room)) continue;
      const creator = record.room.createdBy;
      if (!this.deps.transport.isConnected(creator)) continue;
      const { notified: _notified, remote: _remote, ...card } = approval;
      const result = await this.deps.transport.call(creator, ROOM_PEER.approval, { roomId: approval.roomId, approval: card });
      if (OFFLINE_CODES.has(asString(result.code) ?? '')) continue;
      approval.notified = true;
      this.persist();
    }
  }

  // @req FR-MSG-020 AC-15
  /** Tells a creator on another server to drop the copies it was sent of `node`'s cards in this room. */
  private withdrawCreatorCopies(record: RoomRecord, node: string): void {
    const creator = record.room.createdBy;
    if (sameNode(creator, this.self())) return;
    const sent = this.approvals.filter((approval) => approval.roomId === record.room.id && sameNode(approval.invitee, node) && approval.notified === true);
    for (const approval of sent) {
      this.track(this.deps.transport.call(creator, ROOM_PEER.approval, { roomId: record.room.id, withdrawn: approval.id }));
    }
  }

  /** Records that `node` got message `seq` and pasted it into `pasted`. Run inside serial() on the host. */
  private async hostReceipt(record: RoomRecord, node: string, seq: number, outcome: PasteOutcome): Promise<void> {
    const entry = this.receiptsOf(record.room.id).get(seq);
    if (!entry) return;
    const owned = (id: string) => {
      const split = id.indexOf('::');
      return split > 0 && sameNode(id.slice(0, split), node);
    };
    const nodes = new Set(entry.nodes ?? []);
    const sessions = new Set(entry.sessions ?? []);
    const skippedBy: Record<string, string> = { ...(entry.skippedBy ?? {}) };
    nodes.add(node.toLowerCase());
    for (const id of outcome.pasted.filter(owned)) {
      sessions.add(id);
      delete skippedBy[id];
    }
    for (const [id, reason] of Object.entries(outcome.skipped)) {
      if (owned(id) && !sessions.has(id)) skippedBy[id] = reason;
    }
    const reasons: Record<string, number> = {};
    for (const reason of Object.values(skippedBy)) reasons[reason] = (reasons[reason] ?? 0) + 1;
    Object.assign(entry, { nodes: [...nodes], sessions: [...sessions], delivered: nodes.size, pasted: sessions.size, skippedBy });
    const skipped = Object.keys(skippedBy).length;
    if (skipped > 0) Object.assign(entry, { skipped, skippedReasons: reasons });
    else { delete entry.skipped; delete entry.skippedReasons; }
    this.saveReceipts(record.room.id);
    this.pushDeliver(record, [], [], { [String(seq)]: receiptView(entry) });
    this.changed(record.room.id, 'receipt');
  }

  // ---------------------------------------------------------------------------------------------
  // Member side

  /** Applies host messages in sequence order. Answers true when a gap means a sync is needed. Run inside serial(). */
  private async applyFromHost(record: RoomRecord, room: Room, messages: RoomMessage[]): Promise<boolean> {
    const wasHeld = record.room.held;
    if (room && typeof room.id === 'string' && room.id === record.room.id) {
      // FR-MSG-017 AC-4: the sessions the first room after a rebuild brings were in the room before it; none of them is new.
      const arrived = record.meta.rebuiltFrom ? [] : this.localSessionsMissingIn(record.room, room).filter((session) => !this.onlyMissingHere(record, session));
      record.room = room;
      // @req FR-MSG-010 AC-5 AC-6
      // The host put a session this room brings in at or before the room's newest number; its session-added line, applied
      // below or later, gives the exact number. A room older than what is applied here (made earlier, applied late) says
      // nothing of what was applied since, so the session gets none of it; only a join answer does (joinedByAnswer).
      const by = Math.max(answeredSeqOf(room) ?? record.meta.mySeq, record.meta.mySeq);
      this.noteJoinSeq(record, arrived.map((session) => ({ sessionKey: session.sessionKey, handledTo: by })), by);
      if (record.meta.rebuiltFrom) {
        // FR-MSG-017 AC-4: these sessions were in the room before the rebuild and were greeted then.
        const self = this.self();
        record.meta.greeted = room.sessions.filter((session) => sameNode(session.node, self)).map((session) => session.sessionKey);
        delete record.meta.rebuiltFrom;
        this.persist();
      }
    }
    const log = this.logOf(record.room.id);
    const applied: RoomMessage[] = [];
    let gap = false;
    for (const message of [...messages].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))) {
      if (message.seq === null || message.seq <= record.meta.mySeq) continue;
      if (message.seq !== record.meta.mySeq + 1) {
        gap = true;
        break;
      }
      const clean = stripReceipts(message);
      log.push(clean);
      applied.push(clean);
      record.meta.mySeq = message.seq;
    }
    this.roomFiles?.append(record.room.id, applied);
    if (applied.length > 0) await this.deps.store.appendLog(record.room.id, applied);
    if (this.dropFromOutbox(record, applied)) await this.deps.store.writeOutbox(record.room.id, this.outboxOf(record.room.id));
    this.noteJoinLines(record, applied);
    this.deliverLocally(record, applied);
    this.afterApply(record, applied, wasHeld);
    this.receiptsAfterPaste(record, applied);
    const self = this.self();
    if (!record.room.people.some((person) => sameNode(person.node, self))) this.markLeft(record);
    this.changed(record.room.id, applied.length > 0 ? 'message' : 'room');
    return gap;
  }

  // @req FR-MSG-024 AC-3 FR-MSG-004 AC-15 FR-MSG-010 AC-5
  /** Every paste outcome of `messages` here, a refusal at once included, becomes a receipt; a system line has none. */
  private receiptsAfterPaste(record: RoomRecord, messages: readonly RoomMessage[]): void {
    for (const message of messages) {
      if (message.from.kind === 'system' || message.seq === null) continue;
      const seq = message.seq;
      this.track(this.pastedInto(message.clientMsgId).then((outcome) => this.receiptFor(record, seq, outcome)));
    }
  }

  /** FR-MSG-002 AC-4: what this server pasted `seq` into — on the host it is recorded, a member tells the host. */
  private receiptFor(record: RoomRecord, seq: number, outcome: PasteOutcome): Promise<void> {
    if (this.isHost(record.room)) return this.serial(record.room.id, async () => this.hostReceipt(record, this.self(), seq, outcome));
    return this.sendReceipt(record, { seq, pasted: outcome.pasted, skipped: Object.keys(outcome.skipped), skippedReasons: outcome.skipped });
  }

  /** FR-MSG-002 AC-4: tells the host; kept for the next sync when the host is off. */
  private async sendReceipt(record: RoomRecord, receipt: KeptReceipt): Promise<void> {
    const result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.receipt, { roomId: record.room.id, delivered: true, ...receipt });
    if (result.ok === true || !OFFLINE_CODES.has(asString(result.code) ?? '')) return;
    const pending = record.meta.pendingReceipts ?? [];
    const earlier = pending.find((kept) => kept.seq === receipt.seq);
    // FR-MSG-004 AC-9: a retry's late receipt adds to the one kept for the same message instead of replacing it.
    const merged = earlier ? mergeReceipts(earlier, receipt) : receipt;
    record.meta.pendingReceipts = [...pending.filter((kept) => kept.seq !== receipt.seq), merged].slice(-RECEIPTS_KEEP);
    this.persist();
  }

  private async flushReceipts(record: RoomRecord): Promise<void> {
    const pending = record.meta.pendingReceipts ?? [];
    if (pending.length === 0) return;
    record.meta.pendingReceipts = [];
    // @req FR-MSG-024 AC-12: all kept receipts leave together.
    await Promise.all(pending.map((receipt) => this.sendReceipt(record, receipt)));
    this.persist();
  }

  /** @req FR-MSG-032 AC-8: the waiting rows not yet `offered` that fit one page; `more` when some are left for the next call. */
  private syncArgs(record: RoomRecord, offered: ReadonlySet<string> = new Set()): { args: Rec; more: boolean } {
    const roomId = record.room.id;
    const self = this.self();
    const local = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session]));
    const sessions = record.room.sessions.filter((session) => sameNode(session.node, self) && local.has(session.sessionKey))
      .map((session) => ({ sessionKey: session.sessionKey, name: local.get(session.sessionKey)!.name, agent: local.get(session.sessionKey)!.agent }));
    const mailAck = this.mailAcks.get(roomId) ?? [];
    // @req FR-MSG-031 AC-8: a row the keeping PC refused is not offered again.
    const { page: outbox, more } = cutPage(this.outboxOf(roomId).filter((message) => !message.failed && !offered.has(message.clientMsgId)));
    return {
      args: {
        roomId, afterSeq: record.meta.mySeq, outbox, sessions, ...(mailAck.length > 0 ? { mailAck } : {}),
        // FR-MSG-017 AC-4: what a host that lost its record takes back; a rebuilt copy has nothing to give.
        ...(record.meta.rebuiltFrom ? {} : { copy: roomCopy(record.room) }),
      },
      more,
    };
  }

  private async syncRoom(roomId: string): Promise<void> {
    const offered = new Set<string>();
    for (let page = 0; page < 20; page += 1) {
      const record = this.records.get(roomId);
      if (!record || record.meta.left || this.isHost(record.room)) return;
      const self = this.self();
      const { args, more: outboxMore } = this.syncArgs(record, offered);
      const result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.sync, args);
      if (result.ok !== true) {
        if (result.code === 'NOT_HOST' && typeof result.newHost === 'string') {
          this.repoint(record, result.newHost, asRecord(result.ticket));
          continue;
        }
        if (result.code === 'NOT_IN_ROOM') this.markLeft(record);
        else this.hostMissed(record, result);
        return;
      }
      this.hostReached(record);
      for (const message of args.outbox as RoomMessage[]) offered.add(message.clientMsgId);
      await this.flushReceipts(record);
      const letters = lettersTo(result.contactMail, self);
      for (const letter of letters) await this.receiveLetter(record, letter);
      // FR-MSG-018 AC-8: the storage PC keeps each letter until the next sync says it arrived.
      this.mailAcks.set(roomId, letters.flatMap((letter) => (typeof letter.id === 'string' ? [letter.id] : [])));
      const messages = Array.isArray(result.messages) ? result.messages.filter(isMessage).map(fromHost) : [];
      await this.serial(roomId, async () => {
        await this.applyFromHost(record, asRecord(result.room) as unknown as Room, messages);
        await this.mergeReceipts(roomId, [asRecord(result.receipts)]);
      });
      const refused = Array.isArray(result.refused) ? result.refused.map(asRecord).filter((item) => typeof item.clientMsgId === 'string') : [];
      if (refused.length > 0) {
        await this.markFailed(record, refused.map((item) => ({ clientMsgId: item.clientMsgId as string, code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes: Number(item.limitBytes) })));
      }
      // @req FR-MSG-032 AC-8: the waiting rows left out of this frame go in the next.
      if (messages.length < SYNC_PAGE && result.more !== true && !outboxMore) return;
    }
  }

  private async join(
    invite: Invite, choice: { sessions: string[]; personOnly: boolean; enter?: boolean }, entering: JoinedRoomOptions = {},
  ): Promise<Rec> {
    // @req FR-MSG-030 AC-15 AC-16: every join (accepted, retried or approved) keeps a room log, so none runs without the store.
    const refused = this.storageRefusal();
    if (refused) return refused;
    const sessions = this.localSessions(choice.sessions);
    if ('code' in sessions) return sessions;
    const result = await this.deps.transport.call(invite.room.hostNode, ROOM_PEER.join, {
      roomId: invite.room.id,
      personOnly: choice.personOnly,
      sessions: sessions.map((session) => ({ sessionKey: session.sessionKey, name: session.name, agent: session.agent, enter: choice.enter !== false, pasteAll: false })),
    });
    if (result.ok !== true) {
      if (OFFLINE_CODES.has(asString(result.code) ?? '')) {
        // FR-MSG-020 AC-8, AC-14: the retry enters the room the way this join would have.
        invite.accepting = { ...choice, ...entering };
        this.persist();
        this.changed(undefined, 'invite');
        return { ok: true, pending: true, room: invite.room };
      }
      return fail(asString(result.code) ?? 'JOIN_FAILED');
    }
    return this.enterJoinedRoom(invite.room.hostNode, result, { ...entering, inviteId: invite.id });
  }

  /** Joins again an accepted invitation whose host was offline, with the choice and entering options it kept. */
  private retryJoin(invite: Invite): Promise<Rec> {
    const { sessions, personOnly, enter, ...entering } = invite.accepting!;
    return this.join(invite, { sessions, personOnly, ...(enter !== undefined ? { enter } : {}) }, entering);
  }

  // @req FR-MSG-010 AC-5 AC-6
  /**
   * The host admitted this server (its peer.join answer `result`). The answers of one room are taken one after another: a
   * second join of the same room (the invitation accepted twice, joined again by the link coming up and by the tick, or a
   * directory join and an invitation at once) waits for the first and is then an answer for a room already here. So nothing is
   * pasted or greeted twice, and the second one's sessions, invitation and contacts answer still count.
   */
  private enterJoinedRoom(hostNode: string, result: Rec, options: JoinedRoomOptions & { inviteId?: string }): Promise<Rec> {
    const room = asRecord(result.room) as unknown as Room;
    return chainAfter(this.entering, room.id, () => this.enterOrRefreshRoom(hostNode, room, result, options));
  }

  private async enterOrRefreshRoom(hostNode: string, room: Room, result: Rec, options: JoinedRoomOptions & { inviteId?: string }): Promise<Rec> {
    const live = this.visible(room.id);
    if (live) {
      if (options.contacts) live.meta.joinContacts = { ...live.meta.joinContacts, asked: true };
      await this.refreshJoinedRoom(hostNode, live, room, result);
    }
    const record = live ?? await this.keepJoinedRoom(hostNode, room, result, options);
    if (options.inviteId !== undefined) this.invites = this.invites.filter((candidate) => candidate.id !== options.inviteId);
    this.changed(room.id, 'room');
    if (options.contacts === 'add') this.track(this.startJoinContacts(record));
    return { ok: true, room: this.summary(record) };
  }

  // @req FR-MSG-010 AC-5 AC-6
  /**
   * A join answer for a room this server is in (its first join ended before this answer came, or an invitation accepted after a
   * directory join). The record stays: pastes in flight settle into it, and its settled list, outbox and read position are not
   * in the answer. What the answer brings is its sessions. This server first catches up to the answer as the room was, so those
   * sessions get nothing numbered before it. What was numbered after it is theirs too, also when it was handled here before
   * they were in the room (noteJoinSeq). The sync then brings the host's room and what is newer, in order.
   */
  private async refreshJoinedRoom(hostNode: string, live: RoomRecord, room: Room, result: Rec): Promise<void> {
    const answeredSeq = answeredSeqOf(room);
    const recent = Array.isArray(result.messages) ? result.messages.filter(isMessage).map(fromHost) : [];
    const missed = this.lacksSessionsOf(live, room) ? (await this.fetchHistory(hostNode, room.id, recent, live.meta.mySeq)).messages : [];
    await this.serial(room.id, async () => {
      if (this.lacksSessionsOf(live, room)) {
        await this.applyFromHost(live, live.room, missed.filter((message) => !numberedAfter(answeredSeq, message)));
        await this.applyFromHost(live, room, []);
      }
      this.joinedByAnswer(live, room, answeredSeq);
    });
    await this.syncRoom(room.id);
  }

  /** Whether the join answer `room` has a local session the room here does not; never when the room here is the newer one. */
  private lacksSessionsOf(live: RoomRecord, room: Room): boolean {
    if (live.room.lastSeq > room.lastSeq) return false;
    return this.localSessionsMissingIn(live.room, room).length > 0;
  }

  /** The sessions of this server that `room` has and `known` does not. */
  private localSessionsMissingIn(known: Room, room: Room): RoomSession[] {
    const self = this.self();
    return room.sessions.filter((session) => sameNode(session.node, self) && !known.sessions.some((candidate) => candidate.id === session.id));
  }

  // @req FR-MSG-010 AC-5 AC-6
  /**
   * Whether a session a host room brings never left the room and only went missing from the room here (an older room of the
   * host was applied over a newer one): its number is noted and no session-removed line applied here follows that number.
   * Such a session keeps its number; one that left came back at a later one.
   */
  private onlyMissingHere(record: RoomRecord, session: RoomSession): boolean {
    const noted = record.meta.sessionJoinSeq?.[session.sessionKey];
    if (noted === undefined) return false;
    return !this.logOf(record.room.id).some((message) => message.seq !== null && message.seq > noted
      && message.system?.event === 'session-removed' && message.system.subject === session.id);
  }

  // @req FR-MSG-010 AC-5 AC-6
  /**
   * The host had the local sessions `joined` in the room by its number `seq`. The number is kept with the room, so nothing
   * numbered up to it is pasted into them (planDelivery through deliverLocally), also after a restart. What was applied here
   * after `seq` and up to a session's `handledTo` went by without that session — it was not in the room here yet, or a later
   * number was noted for it — so it goes to that session alone, once: it was settled here without it.
   */
  private noteJoinSeq(record: RoomRecord, joined: ReadonlyArray<{ sessionKey: string; handledTo: number }>, seq: number): void {
    if (joined.length === 0) return;
    const self = this.self();
    const inRoom = new Set(record.room.sessions.filter((session) => sameNode(session.node, self)).map((session) => session.sessionKey));
    record.meta.sessionJoinSeq = {
      ...Object.fromEntries(Object.entries(record.meta.sessionJoinSeq ?? {}).filter(([sessionKey]) => inRoom.has(sessionKey))),
      ...Object.fromEntries(joined.map(({ sessionKey }) => [sessionKey, seq])),
    };
    this.persist();
    const delivered = new Set<RoomMessage>();
    for (const { sessionKey, handledTo } of joined) {
      const owed = this.logOf(record.room.id).filter((message) => message.seq !== null && message.seq > seq && message.seq <= handledTo);
      if (owed.length === 0) continue;
      this.deliverLocally(record, owed, new Set([sessionKey]));
      for (const message of owed) delivered.add(message);
    }
    this.receiptsAfterPaste(record, [...delivered]);
  }

  /** @req FR-MSG-010 AC-6: the session-added line of a local session in the room is the number that session came in at. */
  private noteJoinLines(record: RoomRecord, applied: readonly RoomMessage[]): void {
    const self = this.self();
    for (const message of applied) {
      if (message.seq === null || message.system?.event !== 'session-added') continue;
      const session = record.room.sessions.find((candidate) => candidate.id === message.system!.subject && sameNode(candidate.node, self));
      if (session) this.noteJoinSeq(record, [{ sessionKey: session.sessionKey, handledTo: message.seq }], message.seq);
    }
  }

  // @req FR-MSG-010 AC-5
  /**
   * The join answer `room` had its local sessions in the room by the answer's number. A session noted here with a later number
   * (the room that brought it here was newer than the answer) gets what was applied here between the two. A session with no
   * number noted is owed nothing.
   */
  private joinedByAnswer(live: RoomRecord, room: Room, answeredSeq: number | null): void {
    if (answeredSeq === null) return;
    const self = this.self();
    const lowered = room.sessions.flatMap((session) => {
      const noted = live.meta.sessionJoinSeq?.[session.sessionKey];
      if (!sameNode(session.node, self) || noted === undefined || noted <= answeredSeq) return [];
      return [{ sessionKey: session.sessionKey, handledTo: Math.min(noted, live.meta.mySeq) }];
    });
    this.noteJoinSeq(live, lowered, answeredSeq);
  }

  /** Keeps a room this server just joined: the room, its whole log and receipts; what was numbered after the join answer is delivered. */
  private async keepJoinedRoom(hostNode: string, room: Room, result: Rec, options: JoinedRoomOptions): Promise<RoomRecord> {
    const recent = Array.isArray(result.messages) ? result.messages.filter(isMessage).map(fromHost) : [];
    const { messages, receipts } = await this.fetchHistory(hostNode, room.id, recent);
    // @req FR-MSG-010 AC-5 AC-6 AC-7
    // The host put the joining sessions in the room before it answered, so what it numbered after the answer is for them too,
    // and its push of that found no room record here.
    const answeredSeq = answeredSeqOf(room);
    const later = messages.filter((message) => numberedAfter(answeredSeq, message));
    const earlier = messages.filter((message) => !numberedAfter(answeredSeq, message));
    const lastSeq = Math.max(answeredSeq ?? 0, ...messages.map((message) => message.seq ?? 0));
    const history = earlier.map((message) => message.clientMsgId);
    // FR-MSG-020 AC-8: an approved request reads as unread what was said after it was sent.
    // The host's sequence number is preferred: `readAfter` compares the host's times with this server's clock.
    const readSeq = options.readSeq !== undefined ? Math.min(options.readSeq, lastSeq)
      : options.readAfter === undefined ? lastSeq
        : Math.max(0, ...messages.filter((message) => message.at <= options.readAfter!).map((message) => message.seq ?? 0));
    const self = this.self();
    // @req FR-MSG-010 AC-6 AC-7: the sessions of this join came in at the answer's number; without one, after all that was fetched.
    const sessionJoinSeq = Object.fromEntries(room.sessions.filter((session) => sameNode(session.node, self)).map((session) => [session.sessionKey, answeredSeq ?? lastSeq]));
    const record: RoomRecord = { room, meta: metaWithSettledLog(earlier, { mySeq: lastSeq, readSeq, pasted: history, sessionJoinSeq }) };
    if (options.joinNotice) record.meta.joinNotice = true;
    if (options.contacts) record.meta.joinContacts = { asked: true };
    const before = this.records.get(room.id);
    // @req FR-MSG-010 AC-5: a push that arrives once the record is here waits behind this block, so it is pasted after `later`.
    await this.serial(room.id, async () => {
      this.records.set(room.id, record);
      this.outboxes.set(room.id, []);
      await this.deps.store.writeLog(room.id, messages.map(stripReceipts));
      this.logs.set(room.id, messages.map(stripReceipts));
      this.roomFiles?.indexRoom(room.id, this.logOf(room.id), []);
      await this.mergeReceipts(room.id, [receiptsFromMessages(messages), receipts]);
      this.deliverLocally(record, later);
      this.receiptsAfterPaste(record, later);
    }).catch((error: unknown) => {
      // The room was not kept (its log could not be written): the next join must enter it, not find it here.
      if (before) this.records.set(room.id, before);
      else this.records.delete(room.id);
      throw error;
    });
    return record;
  }

  // ---------------------------------------------------------------------------------------------
  // FR-MSG-018: join contacts — the newcomer's progress, the participant's card, the storage PC's mail

  /** The joined people of `nodes` that the join contacts dialog lists here (AC-13, AC-14). */
  private contactCandidates(nodes: readonly string[]): string[] {
    const net = this.deps.net;
    if (!net) return [];
    return joinContactCandidates(nodes, this.self(), { isContact: (node) => net.isContact(node), removed: net.removedContacts() });
  }

  /** getRoom's join contacts: whom the dialog lists until it is answered, the progress, and the notice state. */
  private joinContactsView(record: RoomRecord): Rec {
    const joinContacts = record.meta.joinContacts;
    let candidates: string[] = [];
    if (joinContacts?.asked !== true) {
      candidates = this.contactCandidates(joinedNodes(record.room));
      // AC-13: nothing to ask counts as answered, so people who join later are asked on their own screens, not here.
      if (candidates.length === 0) {
        record.meta.joinContacts = { ...joinContacts, asked: true };
        this.persist();
      }
    }
    return {
      candidates,
      people: (joinContacts?.people ?? []).map(({ sent: _sent, ...person }) => person),
      ...(joinContacts?.noticeClosed ? { noticeClosed: true } : {}),
    };
  }

  /** AC-3: the Add click is my consent to each listed person; then each one's ask goes to the storage PC. */
  private async startJoinContacts(record: RoomRecord): Promise<void> {
    const nodes = this.contactCandidates(joinedNodes(record.room));
    // FR-MSG-008 AC-10: a person my add refuses (its MCP remote link must go first) fails with that reason and is not asked.
    const refusals = new Map<string, string>();
    for (const node of nodes) {
      const refused = addRefusal(await this.deps.net?.addParticipantContact(node));
      if (refused) refusals.set(node, refused);
    }
    const since = this.nowIso();
    const kept = (record.meta.joinContacts?.people ?? []).filter((person) => !nodes.some((node) => sameNode(node, person.node)));
    record.meta.joinContacts = {
      ...record.meta.joinContacts,
      asked: true,
      people: [...kept, ...nodes.map((node): JoinContactPerson => {
        const reason = refusals.get(node);
        return reason ? { node, state: 'failed', reason, since } : { node, state: 'waiting', since };
      })],
    };
    this.changed(record.room.id, 'room');
    await this.sendAsks(record);
  }

  private joinPerson(record: RoomRecord, node: string): JoinContactPerson | undefined {
    return record.meta.joinContacts?.people?.find((person) => sameNode(person.node, node));
  }

  /** Changes one person's progress; a new state starts its clock (AC-8: the 20-second timeout counts from 'connecting'). */
  private setPerson(record: RoomRecord, node: string, patch: Partial<JoinContactPerson>): void {
    const joinContacts = record.meta.joinContacts;
    const person = this.joinPerson(record, node);
    if (!joinContacts?.people || !person) return;
    const since = patch.state !== undefined && patch.state !== person.state ? this.nowIso() : person.since;
    const next: JoinContactPerson = { ...person, ...patch, since };
    if (next.state !== 'failed') delete next.reason;
    record.meta.joinContacts = { ...joinContacts, people: joinContacts.people.map((candidate) => (candidate === person ? next : candidate)) };
    this.changed(record.room.id, 'room');
  }

  /** AC-8: asks not yet at the storage PC go out when it is reachable; one it reports off shows as PC off (AC-7). */
  private async sendAsks(record: RoomRecord): Promise<void> {
    const unsent = (record.meta.joinContacts?.people ?? []).filter((person) => person.state === 'waiting' && person.sent !== true);
    if (unsent.length === 0) return;
    const result = await this.letterToHost(record, { kind: 'ask', nodes: unsent.map((person) => person.node) });
    if (result.ok !== true) return;
    const offline = strings(result.offline);
    for (const person of unsent) {
      const off = offline.some((node) => sameNode(node, person.node));
      this.setPerson(record, person.node, { sent: true, ...(off ? { state: 'offline' as const } : {}) });
    }
  }

  /** A letter for the storage PC of `record` to pass on; handled here when this server is that storage PC. */
  private letterToHost(record: RoomRecord, letter: Rec): Promise<Rec> {
    if (this.isHost(record.room)) return this.hostContact(record, this.self(), letter);
    return this.deps.transport.call(record.room.hostNode, ROOM_PEER.contact, { roomId: record.room.id, letter });
  }

  private async sendLetter(record: RoomRecord, letter: Rec): Promise<boolean> {
    return (await this.letterToHost(record, letter)).ok === true;
  }

  // @req FR-MSG-018 AC-3 AC-5 AC-6
  /**
   * An answer the storage PC could not take now is kept and sent again when it is reachable, like an ask. One it refused for
   * good (the newcomer left) is dropped. A kept acceptance does not keep its code, which lives 20 seconds: it gets a new one
   * when it goes out.
   */
  private async sendOrKeep(record: RoomRecord, letter: AnswerLetter): Promise<void> {
    if (letterSettled(await this.letterToHost(record, letter))) return;
    const { code, ...kept } = letter;
    record.meta.contactOutbox = [...(record.meta.contactOutbox ?? []), code === undefined ? kept : { ...kept, freshCode: true }];
    this.persist();
  }

  private async flushContactOutbox(record: RoomRecord): Promise<void> {
    const waiting = record.meta.contactOutbox ?? [];
    const net = this.deps.net;
    if (waiting.length === 0 || !this.hostOnline(record.room)) return;
    record.meta.contactOutbox = [];
    for (const [index, kept] of waiting.entries()) {
      const letter = kept.freshCode === true && net ? this.codeAnswer(record, net, kept.to) : kept;
      if (letterSettled(await this.letterToHost(record, letter))) continue;
      record.meta.contactOutbox = [...waiting.slice(index), ...(record.meta.contactOutbox ?? [])];
      break;
    }
    this.persist();
  }

  /** AC-7, AC-8: who became a contact is done; a connection still not up after the timeout fails with its reason. */
  private async settleJoinContacts(record: RoomRecord): Promise<void> {
    const net = this.deps.net;
    if (!net || !record.meta.joinContacts?.people?.length) return;
    await this.sendAsks(record);
    const now = this.now().getTime();
    for (const person of [...(record.meta.joinContacts.people ?? [])]) {
      if (person.state === 'done') continue;
      if (net.isContact(person.node) && this.deps.transport.isConnected(person.node)) {
        this.setPerson(record, person.node, { state: 'done' });
        continue;
      }
      if (person.state !== 'connecting' || now - Date.parse(person.since) < JOIN_CONTACT_TIMEOUT_MS) continue;
      const reason = net.linkFailure(person.node) ?? 'UNREACHABLE';
      // The half-made link would read as a contact; the person stays not a contact, with Retry (AC-7).
      await net.withdrawContactLink(person.node);
      this.setPerson(record, person.node, { state: 'failed', reason });
    }
  }

  /** A letter the storage PC passed to this server. */
  private async receiveLetter(record: RoomRecord, letter: ContactLetter): Promise<void> {
    switch (letter.kind) {
      case 'ask': return this.receiveAsk(record, letter.from);
      case 'status': return this.receiveStatus(record, letter);
      case 'answer': return this.receiveAnswer(record, letter);
      case 'code':
        await this.receiveCode(record, letter);
        return;
      default: return;
    }
  }

  // @req FR-MSG-018 AC-3 AC-16
  /**
   * The newcomer's code, sent because I answered lan-off (only it receives connections): I dial it. A code from anyone I did
   * not answer that way is dropped — redeeming it would make its sender my contact without my acceptance.
   */
  private async receiveCode(record: RoomRecord, letter: ContactLetter): Promise<void> {
    const waiting = record.meta.contactLanOff ?? [];
    if (!letter.code || !waiting.some((node) => sameNode(node, letter.from))) return;
    record.meta.contactLanOff = waiting.filter((node) => !sameNode(node, letter.from));
    this.persist();
    await this.deps.net?.redeemCode(letter.code, letter.from);
  }

  // @req FR-MSG-018 AC-12
  /** The participant `from` got the card: a person shown as PC off waits for its acceptance again. */
  private receiveStatus(record: RoomRecord, letter: ContactLetter): void {
    const person = this.joinPerson(record, letter.from);
    if (person?.state === 'offline') this.setPerson(record, person.node, { state: 'waiting' });
  }

  // @req FR-MSG-018 AC-6 AC-11 AC-16
  private async receiveAnswer(record: RoomRecord, letter: ContactLetter): Promise<void> {
    const net = this.deps.net;
    const person = this.joinPerson(record, letter.from);
    if (!net || !person || person.state === 'done') return;
    if (letter.answer === 'declined') {
      this.setPerson(record, person.node, { state: 'declined' });
      return;
    }
    if (letter.answer === 'lan-off') {
      // AC-16: the participant cannot be reached; it dials my code instead, when I receive connections.
      const mine = net.relayCode();
      const sent = mine.ok && await this.sendLetter(record, { kind: 'code', to: person.node, code: mine.code });
      this.setPerson(record, person.node, sent ? { state: 'connecting' } : { state: 'failed', reason: mine.ok ? 'UNREACHABLE' : 'PEER_RECEIVING_OFF' });
      return;
    }
    if (letter.answer !== 'accepted') return;
    // AC-5: the code outlived its 20 seconds before it reached me; asked again, the participant answers with a new one.
    if (letter.expired === true) {
      if (!net.isContact(person.node)) this.setPerson(record, person.node, { state: 'waiting', sent: false });
      return;
    }
    // A code from another room's answer already made the link (AC-15): no second redeem.
    if (letter.code && !net.isContact(person.node)) {
      const redeemed = asRecord(await net.redeemCode(letter.code, person.node));
      if (redeemed.ok === false) {
        this.setPerson(record, person.node, { state: 'failed', reason: asString(redeemed.code) ?? 'UNREACHABLE' });
        return;
      }
    }
    this.setPerson(record, person.node, { state: 'connecting' });
    await this.settleJoinContacts(record);
  }

  // @req FR-MSG-018 AC-3 AC-15
  /** An ask from a newcomer: one card per person whatever the rooms, or at once when I already agreed to that person. */
  private async receiveAsk(record: RoomRecord, newcomer: string): Promise<void> {
    if (sameNode(newcomer, this.self())) return;
    // Answered at once when I already agreed, unless my add is refused now: then the card shows, and accepting it says why.
    if ((this.deps.net?.consentsTo(newcomer) || this.deps.net?.isContact(newcomer)) && !await this.answerNewcomer(newcomer, [record])) return;
    const shown = this.cardRecords(newcomer).length > 0;
    record.meta.joinCards = [...(record.meta.joinCards ?? []).filter((card) => !sameNode(card.newcomer, newcomer)), { newcomer, at: this.nowIso() }];
    this.changed(record.room.id, 'join-card');
    if (!shown) this.webhook(record.room.name, newcomer, '연락처 요청');
  }

  private cardRecords(newcomer: string): RoomRecord[] {
    return this.visibleRecords().filter((record) => liveCards(record).some((card) => sameNode(card.newcomer, newcomer)));
  }

  /** AC-3: a newcomer who left the room has nobody to be accepted by; its card goes. */
  private pruneJoinCards(record: RoomRecord): void {
    const cards = record.meta.joinCards ?? [];
    const live = liveCards(record);
    if (live.length === cards.length) return;
    record.meta.joinCards = live;
    this.changed(record.room.id, 'join-card');
  }

  /** AC-15: one card per person — the earliest room it showed in. */
  private joinCardsView(): Array<{ newcomer: string; roomId: string; roomName: string; at: string }> {
    const cards = this.visibleRecords().flatMap((record) => liveCards(record)
      .map((card) => ({ newcomer: card.newcomer, roomId: record.room.id, roomName: record.room.name, at: card.at })));
    cards.sort((a, b) => a.at.localeCompare(b.at));
    return cards.filter((card, index) => cards.findIndex((other) => sameNode(other.newcomer, card.newcomer)) === index);
  }

  // @req FR-MSG-018 AC-4 AC-5 AC-11
  /**
   * My acceptance of `newcomer`, answered through each room: over a connection that already exists (the storage PC's own,
   * FR-MSG-008 AC-10) no code is needed; otherwise a code made now, or lan-off while my receiving is off.
   */
  /** Returns why my add was refused (FR-MSG-008 AC-10: an MCP remote link must go first); then nothing is sent. */
  private async answerNewcomer(newcomer: string, rooms: RoomRecord[]): Promise<string | undefined> {
    const net = this.deps.net;
    if (!net) return undefined;
    const added = asRecord(await net.addParticipantContact(newcomer));
    const refused = addRefusal(added);
    if (refused) return refused;
    const overConnection = added.via === 'peer' || added.via === 'offer';
    for (const record of rooms) {
      await this.sendOrKeep(record, overConnection ? { kind: 'answer', to: newcomer, answer: 'accepted' } : this.codeAnswer(record, net, newcomer));
    }
    return undefined;
  }

  /** AC-4, AC-11: my acceptance with a code made now, or lan-off while my receiving is off (a code follows once it is on). */
  private codeAnswer(record: RoomRecord, net: RoomNetPort, newcomer: string): AnswerLetter {
    const code = net.relayCode();
    if (code.ok) return { kind: 'answer', to: newcomer, answer: 'accepted', code: code.code };
    record.meta.contactLanOff = [...(record.meta.contactLanOff ?? []).filter((node) => !sameNode(node, newcomer)), newcomer];
    this.persist();
    return { kind: 'answer', to: newcomer, answer: 'lan-off' };
  }

  // @req FR-MSG-018 AC-11
  /** Newcomers I accepted while my receiving was off get a code as soon as it is on. */
  private async answerWhenReceiving(record: RoomRecord): Promise<void> {
    const net = this.deps.net;
    const waiting = record.meta.contactLanOff ?? [];
    if (!net || waiting.length === 0 || net.connectInfo().urls.length === 0) return;
    record.meta.contactLanOff = [];
    this.persist();
    for (const newcomer of waiting) {
      if (net.isContact(newcomer)) continue;
      const code = net.relayCode();
      if (code.ok) await this.sendOrKeep(record, { kind: 'answer', to: newcomer, answer: 'accepted', code: code.code });
    }
  }

  // @req FR-MSG-018 AC-3 AC-4 AC-12
  /** Storage PC: a letter from `from`, a joined member, put in the recipient's mail; never opened (AC-4). */
  private async hostContact(record: RoomRecord, from: string, letter: Rec): Promise<Rec> {
    const joined = (node: string) => record.room.people.some((person) => person.state === 'joined' && sameNode(person.node, node));
    if (!joined(from)) return fail('NOT_IN_ROOM');
    const at = this.nowIso();
    if (letter.kind === 'ask') {
      const nodes = strings(letter.nodes).filter((node) => joined(node) && !sameNode(node, from));
      const offline = nodes.filter((node) => !sameNode(node, this.self()) && !this.deps.transport.isConnected(node));
      for (const node of nodes) await this.post(record, { kind: 'ask', from, to: node, at });
      return { ok: true, offline };
    }
    const to = asString(letter.to);
    if (!to || !joined(to)) return fail('NOT_IN_ROOM');
    const code = asString(letter.code);
    if (letter.kind === 'answer' && (letter.answer === 'accepted' || letter.answer === 'declined' || letter.answer === 'lan-off')) {
      await this.post(record, { kind: 'answer', from, to, at, answer: letter.answer, ...(code ? { code } : {}) });
      return { ok: true };
    }
    if (letter.kind === 'code' && code) {
      await this.post(record, { kind: 'code', from, to, at, code });
      return { ok: true };
    }
    return fail('VALIDATION_ERROR');
  }

  /** Storage PC: a letter for this server is handled now; any other waits for its recipient's next sync. */
  private async post(record: RoomRecord, letter: ContactLetter): Promise<void> {
    if (sameNode(letter.to, this.self())) {
      await this.receiveLetter(record, letter);
      return;
    }
    record.meta.contactMail = [...(record.meta.contactMail ?? []), { ...letter, id: `cl_${this.randomId()}` }];
    this.persist();
  }

  /**
   * Storage PC: the mail `node` collects with its sync. A letter stays until a later sync acknowledges it (`acked`, AC-8), so a
   * lost reply hands it out again; an acknowledged ask tells its newcomer the card arrived (AC-12). An acceptance whose code
   * outlived its 20 seconds here goes out without it (AC-5), and the newcomer asks again.
   */
  private takeMail(record: RoomRecord, node: string, acked: readonly string[]): ContactLetter[] {
    const now = this.now().getTime();
    let changed = false;
    const mail: ContactLetter[] = [];
    for (const letter of record.meta.contactMail ?? []) {
      const mine = sameNode(letter.to, node);
      if (mine && letter.id !== undefined && acked.includes(letter.id)) {
        if (letter.kind === 'ask') mail.push({ kind: 'status', from: node, to: letter.from, at: this.nowIso(), id: `cl_${this.randomId()}` });
        changed = true;
        continue;
      }
      if (mine && letter.id === undefined) {
        mail.push({ ...letter, id: `cl_${this.randomId()}` });
        changed = true;
        continue;
      }
      if (mine && letter.code !== undefined && letter.kind === 'answer' && now - Date.parse(letter.at) > JOIN_CONTACT_TIMEOUT_MS) {
        const { code: _code, ...rest } = letter;
        mail.push({ ...rest, expired: true });
        changed = true;
        continue;
      }
      mail.push(letter);
    }
    record.meta.contactMail = mail;
    if (changed) this.persist();
    return mail.filter((letter) => sameNode(letter.to, node));
  }

  // ---------------------------------------------------------------------------------------------
  // FR-MSG-020: the public-room directory

  /** The nodes this server exchanges directory entries with (AC-5), as they are named here. */
  private inContactScope(node: string): boolean {
    return (this.deps.net?.contactScope() ?? []).some((candidate) => sameNode(candidate, node));
  }

  /** What this server announces for `record`, or null when it holds no such public room (AC-5, AC-6). */
  private announcement(record: RoomRecord): DirectoryAnnouncement | null {
    if (record.meta.left || !this.isHost(record.room) || roomVisibility(record.room) !== 'public') return null;
    return {
      roomId: record.room.id,
      name: record.room.name,
      hostNode: this.self(),
      people: record.room.people.filter((person) => person.state === 'joined').length,
      joinMode: record.room.settings.invitePolicy === 'approve' ? 'approve' : 'open',
    };
  }

  /** FR-MSG-020 AC-15: removes the approval cards for `node` in that room; true when there was one. */
  private dropApprovalsFor(roomId: string, node: string): boolean {
    const kept = this.approvals.filter((approval) => !(approval.roomId === roomId && sameNode(approval.invitee, node)));
    const dropped = kept.length !== this.approvals.length;
    this.approvals = kept;
    return dropped;
  }

  /** The entry `node` gets for `record`: null for a room not announced, or one it was removed from (AC-9). */
  private announcementFor(record: RoomRecord, node: string): Rec | null {
    const announcement = this.announcement(record);
    if (!announcement || (record.meta.refused ?? []).some((refused) => sameNode(refused, node))) return null;
    const asking = record.room.people.some((person) => sameNode(person.node, node) && person.state === 'approval' && sameNode(person.invitedBy ?? '', node));
    const request = asking ? 'pending' : (record.meta.refusedRequests ?? []).some((refused) => sameNode(refused, node)) ? 'refused' : undefined;
    return request ? { ...announcement, request } : { ...announcement };
  }

  /** AC-4, AC-12: announces the room again when what it announces changed, or takes it off the lists when it is no longer announced. */
  private announceIfChanged(record: RoomRecord): void {
    const announcement = this.announcement(record);
    const signature = announcement ? JSON.stringify(announcement) : undefined;
    if (signature === record.meta.announced) return;
    if (signature === undefined) delete record.meta.announced;
    else record.meta.announced = signature;
    const self = this.self();
    for (const node of this.deps.net?.contactScope() ?? []) {
      if (!sameNode(node, self)) this.track(this.sendDirectoryEntry(record, node));
    }
  }

  private async sendDirectoryEntry(record: RoomRecord, node: string): Promise<void> {
    await this.sendDirectory(node, () => {
      const entry = this.announcementFor(record, node);
      return entry ? { rooms: [entry] } : { removed: [record.room.id] };
    });
  }

  /** AC-4, AC-23: every public room held here, for a contact whose link just connected. */
  private async sendDirectorySnapshot(node: string): Promise<void> {
    await this.sendDirectory(node, () => ({
      full: true,
      rooms: [...this.records.values()].map((record) => this.announcementFor(record, node)).filter((entry): entry is Rec => entry !== null),
    }));
  }

  /** AC-5: the one way a directory message leaves this server — only to a connected contact-scope peer, never over a room-key or MCP remote link. */
  private async sendDirectory(node: string, message: () => Rec): Promise<void> {
    if (!this.inContactScope(node) || !this.deps.transport.isConnected(node)) return;
    await this.deps.transport.call(node, ROOM_PEER.directory, message());
  }

  /** A pending directory request of this server for `roomId`, which `host` holds. */
  private pendingRequest(roomId: string, host: string): DirectoryEntry | undefined {
    return this.directoryEntry(roomId, host, (entry) => entry.request === 'pending');
  }

  /** The directory entry for `roomId` that `host` holds, when `matches` accepts it. */
  private directoryEntry(roomId: string, host: string, matches: (entry: DirectoryEntry) => boolean): DirectoryEntry | undefined {
    return this.directory.find((entry) => entry.roomId === roomId && sameNode(entry.hostNode, host) && matches(entry));
  }

  /** AC-8: the creator approved this server's request; join with no second acceptance. */
  private async joinApproved(invite: Invite, asked: DirectoryEntry, readSeq?: number): Promise<void> {
    // The host's sequence number when it got the request; a host without it leaves the requester's own request time.
    const unreadFrom = readSeq !== undefined ? { readSeq } : { readAfter: asked.requestedAt };
    const joined = await this.join(invite, { sessions: [], personOnly: true }, { joinNotice: true, ...unreadFrom });
    if (joined.ok === true && joined.pending !== true) {
      this.updateDirectory((entries) => entries.map((entry) => directoryKey(entry) === directoryKey(asked) ? withoutRequest(entry) : entry));
    }
  }

  /** Why the host refuses a directory join by `from`, or null (AC-5, AC-9). */
  private directoryJoinRefusal(record: RoomRecord, from: string): 'NOT_INVITED' | 'ROOM_NOT_PUBLIC' | null {
    if (!this.inContactScope(from)) return 'NOT_INVITED';
    if ((record.meta.refused ?? []).some((refused) => sameNode(refused, from))) return 'NOT_INVITED';
    return roomVisibility(record.room) === 'public' ? null : 'ROOM_NOT_PUBLIC';
  }

  /** The not-joined public rooms as the window lists them (AC-7, AC-10, AC-19, AC-20). */
  private directoryView(): DirectoryView[] {
    return this.directory.filter((entry) => !this.visible(entry.roomId) && this.inContactScope(entry.hostNode)).map((entry) => ({
      roomId: entry.roomId, name: entry.name, hostNode: entry.hostNode, people: entry.people, joinMode: entry.joinMode,
      hostOnline: this.deps.transport.isConnected(entry.hostNode),
      announcedAt: entry.announcedAt,
      isNew: !entry.seen,
      ...(entry.request ? { request: entry.request } : {}),
    }));
  }

  /** Replaces the directory with `change(directory)`, saves it and tells the window (AC-19). */
  private updateDirectory(change: (entries: DirectoryEntry[]) => DirectoryEntry[]): void {
    this.directory = change(this.directory);
    const snapshot = JSON.parse(JSON.stringify(this.directory)) as DirectoryEntry[];
    this.directoryWrites = this.directoryWrites.then(() => this.deps.store.writeDirectory(snapshot))
      .catch((error: unknown) => this.log({ event: 'messenger.save.failed', message: error instanceof Error ? error.message : String(error) }));
    this.track(this.directoryWrites);
    this.deps.notify({ reason: 'directory' });
  }

  /** M-5 (FR-MSG-010 AC-3): the log after `from` (the whole log by default), paged; the join answer's last 200 if paging fails. */
  private async fetchHistory(host: string, roomId: string, recent: RoomMessage[], from = 0): Promise<{ messages: RoomMessage[]; receipts: Rec }> {
    const bySeq = new Map<number, RoomMessage>();
    let receipts: Rec = {};
    let after = from;
    for (let page = 0; page < 10_000; page += 1) {
      const result = await this.deps.transport.call(host, ROOM_PEER.sync, { roomId, afterSeq: after, outbox: [], sessions: [] });
      if (result.ok !== true) break;
      const messages = Array.isArray(result.messages) ? result.messages.filter(isMessage).map(fromHost) : [];
      receipts = { ...receipts, ...asRecord(result.receipts) };
      for (const message of messages) if (message.seq !== null) bySeq.set(message.seq, message);
      if (messages.length === 0 || (messages.length < SYNC_PAGE && result.more !== true)) break;
      after = messages.at(-1)!.seq ?? after;
    }
    for (const message of recent) if (message.seq !== null && !bySeq.has(message.seq)) bySeq.set(message.seq, message);
    return { messages: [...bySeq.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0)), receipts };
  }

  /** M-3: tells the host about a decline once a link to it exists; then the invitation is gone. */
  private async flushDecline(invite: Invite): Promise<void> {
    if (!this.deps.transport.isConnected(invite.room.hostNode)) {
      this.persist();
      return;
    }
    const result = await this.deps.transport.call(invite.room.hostNode, ROOM_PEER.decline, { roomId: invite.room.id });
    if (OFFLINE_CODES.has(asString(result.code) ?? '')) return;
    this.invites = this.invites.filter((candidate) => candidate !== invite);
    this.persist();
  }

  private async flushInvites(roomId: string): Promise<void> {
    const record = this.records.get(roomId);
    if (!record) return;
    for (const pending of [...record.meta.pendingInvites]) {
      if (pending.needsTicket) {
        if (!this.deps.transport.isConnected(record.room.hostNode)) continue;
        const ticket = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.ticket, {
          roomId, invitee: pending.invitee, ...(pending.message ? { message: pending.message } : {}),
        });
        if (OFFLINE_CODES.has(asString(ticket.code) ?? '')) continue;
        if (ticket.ok !== true) {
          if (ticket.code !== 'APPROVAL_PENDING') this.log({ event: 'messenger.invite.failed', roomId, invitee: pending.invitee, code: ticket.code });
          record.meta.pendingInvites = record.meta.pendingInvites.filter((candidate) => candidate !== pending);
          this.changed(roomId, 'invite');
          continue;
        }
        pending.ticket = ticket.ticket as Ticket;
        delete pending.needsTicket;
        this.changed(roomId, 'invite');
      }
      const target = pending.via ?? pending.invitee;
      if (!this.deps.transport.isConnected(target)) continue;
      const result = pending.via
        ? await this.deps.transport.call(target, ROOM_PEER.forwardInvite, {
          roomId, invitee: pending.invitee, ...(pending.ticket ? { ticket: pending.ticket } : {}), ...(pending.message ? { message: pending.message } : {}),
        })
        : await this.deps.transport.call(target, ROOM_PEER.invite, {
          roomId, room: record.room, ...(pending.ticket ? { ticket: pending.ticket } : {}), ...(pending.message ? { message: pending.message } : {}),
          ...(pending.autoJoin ? { autoJoin: true, ...(typeof pending.readSeq === 'number' ? { readSeq: pending.readSeq } : {}) } : {}),
        });
      if (OFFLINE_CODES.has(asString(result.code) ?? '')) continue;
      if (result.ok !== true) this.log({ event: 'messenger.invite.failed', roomId, invitee: pending.invitee, code: result.code });
      record.meta.pendingInvites = record.meta.pendingInvites.filter((candidate) => candidate !== pending);
      this.persist();
    }
  }

  /** FR-MSG-001 AC-5: closed sessions leave; renamed ones follow (the host renames on sync). */
  private async reconcileSessions(record: RoomRecord): Promise<void> {
    const self = this.self();
    const live = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session]));
    for (const session of record.room.sessions.filter((candidate) => sameNode(candidate.node, self))) {
      const now = live.get(session.sessionKey);
      if (!now) {
        const result = await this.memberOp(record, { op: 'remove-session', sessionId: session.id });
        // FR-MSG-001 AC-7: a session that leaves on its own says so, with how many sessions this
        // server listed then (0 means every terminal was gone at once, e.g. during a stop). A
        // refused removal is retried every tick; it is logged once until it goes through.
        const failKey = `${record.room.id}|${session.id}`;
        const failed = result.ok === false;
        if (failed && this.removalFailLogged.has(failKey)) continue;
        if (failed) this.removalFailLogged.add(failKey);
        else this.removalFailLogged.delete(failKey);
        this.log({
          event: 'messenger.session.removed', at: this.nowIso(), roomId: record.room.id, sessionId: session.id,
          name: session.name, reason: 'session-not-listed', listedSessions: live.size,
          ...(result.ok === false ? { code: result.code } : {}),
        });
      } else if (this.isHost(record.room) && ((now.name !== session.name && !hasInvalidNameChars(now.name)) || !sameAgent(now.agent, session.agent))) {
        await this.serial(record.room.id, async () => {
          record.room = {
            ...record.room,
            sessions: record.room.sessions.map((candidate) => candidate.id === session.id
              ? { ...candidate, name: hasInvalidNameChars(now.name) ? candidate.name : now.name, agent: now.agent }
              : candidate),
          };
          await this.hostAppend(record, []);
        });
      }
    }
  }

  /** Runs a member operation on the host: here when this server hosts the room, else over the link. */
  private async memberOp(record: RoomRecord, args: Rec): Promise<Rec> {
    if (this.isHost(record.room)) {
      const result = await this.hostMemberOp(record, this.self(), { ...args, roomId: record.room.id });
      return result.ok === false ? result : { ok: true };
    }
    const result = await this.deps.transport.call(record.room.hostNode, ROOM_PEER.member, { ...args, roomId: record.room.id });
    if (result.ok !== true) return this.hostFailure(record, result);
    this.hostReached(record);
    if (result.room) {
      await this.serial(record.room.id, async () => {
        const room = asRecord(result.room) as unknown as Room;
        if (room.lastSeq > record.meta.mySeq) {
          this.track(this.syncRoom(record.room.id));
          return;
        }
        await this.applyFromHost(record, room, []);
      });
    }
    return { ok: true };
  }

  private repoint(record: RoomRecord, newHost: string, ticket: Rec): void {
    const old = record.room.hostNode;
    if (asString(ticket.token) && !this.deps.net?.isContact(newHost)) {
      this.linkToHost(newHost, { urls: strings(ticket.urls), fp: asString(ticket.fp) ?? '', token: asString(ticket.token)! });
    }
    record.room = { ...record.room, hostNode: newHost };
    record.meta.hostOfflineSince = undefined;
    this.dropLinkIfUnused(old);
    this.changed(record.room.id, 'room');
  }

  /** After a host move: link to the new host; a refused ticket is logged (sync keeps failing visibly). */
  private linkToHost(hostNode: string, ticket: { urls: string[]; fp: string; token: string }): void {
    this.track(Promise.resolve(this.deps.net?.ensureRoomLink({ hostNode, ...ticket })).then((result) => {
      const linked = asRecord(result);
      if (linked.ok === false) this.log({ event: 'messenger.room-link.failed', hostNode, code: linked.code });
    }));
  }

  private markLeft(record: RoomRecord): void {
    if (record.meta.left) return;
    record.meta.left = true;
    this.dropLinkIfUnused(record.room.hostNode);
    this.changed(record.room.id, 'room');
  }

  private dropLinkIfUnused(host: string): void {
    if (sameNode(host, this.self()) || this.deps.net?.isContact(host)) return;
    const used = [...this.records.values()].some((record) => (!record.meta.left || record.meta.leavePending) && sameNode(record.room.hostNode, host));
    if (!used) this.deps.net?.dropRoomLink(host);
  }

  // ---------------------------------------------------------------------------------------------
  // Local delivery, webhook, bookkeeping

  /**
   * Contract §6. Queues the pastes per session; a message counts as pasted once a paste of it succeeded (FR-MSG-004 AC-7).
   * @req FR-MSG-010 AC-5: with `only`, `arrived` is what was handled here before those sessions were in the room; it goes to
   * them alone, whatever is settled, because none of it was pasted into them.
   * @req FR-MSG-010 AC-6: a message numbered up to the number a session came into the room at is not for that session.
   */
  private deliverLocally(record: RoomRecord, arrived: RoomMessage[], only?: ReadonlySet<string>): PasteJob[] {
    const self = this.self();
    const agents = this.agentSessions();
    const takes = (sessionKey: string) => only === undefined || only.has(sessionKey);
    const canPaste = (sessionKey: string) => takes(sessionKey) && agents.has(sessionKey);
    this.greet(record, canPaste);
    const replanned = only === undefined && this.replanAfterStart.delete(record.room.id) ? this.recentUnsettled(record, arrived) : [];
    const messages = [...replanned, ...arrived];
    if (messages.length === 0) return [];
    const late = new Set(replanned.map((message) => message.clientMsgId));
    const now = this.now().getTime();
    // AC-6: the retry limit runs from the message time, never from later than its arrival here (a sender clock ahead).
    const sentAt = new Map(messages.map((message) => [message.clientMsgId, Math.min(Date.parse(message.at) || now, now)]));
    const alreadyPasted = new Set(only === undefined ? [...settledOf(record.meta), ...this.inFlight.keys()] : []);
    const joinSeq = (sessionKey: string) => record.meta.sessionJoinSeq?.[sessionKey];
    const keepCc = (sessionKey: string) => !(record.meta.ccImmediate ?? []).includes(sessionKey);
    const jobs = planDelivery({ room: record.room, messages, selfNode: self, pasted: alreadyPasted, now: this.now(), canPaste, joinSeq, keepCc });
    const outcomes = new Map<string, Array<Promise<PasteOutcome>>>();
    const add = (id: string, outcome: Promise<PasteOutcome>) => {
      if (!late.has(id)) outcomes.set(id, [...(outcomes.get(id) ?? []), outcome]);
    };
    for (const job of jobs) {
      const sessionId = sessionMemberId(self, job.sessionKey);
      for (const id of job.clientMsgIds) this.inFlight.set(id, (this.inFlight.get(id) ?? 0) + 1);
      const target = { roomId: record.room.id, sessionId };
      const since = Math.max(...job.clientMsgIds.map((id) => sentAt.get(id) ?? now));
      const answered = job.clientMsgIds.some((id) => late.has(id));
      const done = this.enqueuePaste(job.sessionKey, job.text, job.submit, target, since,
        (reason, earlier) => this.settlePaste(record, job.clientMsgIds, sessionId, reason, earlier, answered || earlier !== null))
        .then((reason) => pasteOutcome(sessionId, reason));
      for (const id of job.clientMsgIds) add(id, done);
    }
    const fresh = messages.filter((message) => !alreadyPasted.has(message.clientMsgId));
    this.keepCc(record, fresh, (sessionKey) => canPaste(sessionKey) && keepCc(sessionKey), joinSeq, add);
    // @req FR-MSG-040 AC-5: a session that got a paste now gets its kept cc after it.
    for (const sessionKey of new Set(jobs.map((job) => job.sessionKey))) this.flushCc(sessionKey);
    for (const message of fresh) {
      for (const session of record.room.sessions) {
        if (!sameNode(session.node, self) || !takes(session.sessionKey) || canPaste(session.sessionKey) || !isForSession(message, session.id)) continue;
        if (!numberedSinceJoin(message, joinSeq(session.sessionKey))) continue;
        add(message.clientMsgId, Promise.resolve({ pasted: [], skipped: { [session.id]: 'NO_AGENT' } }));
      }
    }
    const planned = new Set(jobs.flatMap((job) => job.clientMsgIds));
    this.settleUnplanned(record, fresh.map((message) => message.clientMsgId).filter((id) => !planned.has(id)));
    this.addLocalOutcomes(outcomes);
    return jobs;
  }

  /**
   * FR-MSG-004 AC-1/AC-6: messages with no paste here (NO_AGENT everywhere, or no local session they are for) — final, so a
   * restart does not plan them again, also not into a session that joined later.
   */
  private settleUnplanned(record: RoomRecord, unplanned: readonly string[]): void {
    if (unplanned.length === 0) return;
    record.meta.settled = this.settledWith(record, unplanned);
    this.persist();
  }

  /** @req FR-MSG-040 AC-4 AC-12: cc messages kept for local sessions instead of pasted; their outcome is CC_DEFERRED. */
  private keepCc(
    record: RoomRecord, fresh: readonly RoomMessage[], keeps: (sessionKey: string) => boolean,
    joinSeq: (sessionKey: string) => number | undefined, add: (id: string, outcome: Promise<PasteOutcome>) => void,
  ): void {
    const self = this.self();
    let kept = false;
    for (const message of fresh) {
      for (const session of record.room.sessions) {
        if (!sameNode(session.node, self) || !keeps(session.sessionKey) || !isForSession(message, session.id)) continue;
        if (!numberedSinceJoin(message, joinSeq(session.sessionKey)) || !keptAsCc(message, session.id, true)) continue;
        const pending = (record.meta.ccPending ??= {});
        const list = pending[session.sessionKey] ?? [];
        if (!list.some((entry) => entry.id === message.clientMsgId)) list.push({ id: message.clientMsgId, at: this.nowIso() });
        pending[session.sessionKey] = list;
        kept = true;
        add(message.clientMsgId, Promise.resolve({ pasted: [], skipped: { [session.id]: 'CC_DEFERRED' } }));
      }
    }
    if (kept) this.persist();
  }

  /**
   * @req FR-MSG-040 AC-5 AC-6 AC-7: the cc kept for a local session, one bundle line per room, queued after what is queued for
   * it, and the kept lists emptied.
   */
  private flushCc(sessionKey: string): void {
    const self = this.self();
    for (const record of this.records.values()) {
      const roomId = record.room.id;
      const flight = `${roomId}\n${sessionKey}`;
      const kept = record.meta.ccPending?.[sessionKey];
      if (!kept || this.ccFlushing.has(flight)) continue;
      const session = record.room.sessions.find((candidate) => sameNode(candidate.node, self) && candidate.sessionKey === sessionKey);
      const ids = new Set(kept.map((entry) => entry.id));
      const byId = new Map([...this.outboxOf(roomId), ...this.logOf(roomId)]
        .filter((message) => ids.has(message.clientMsgId)).map((message) => [message.clientMsgId, message]));
      const messages = kept.map((entry) => byId.get(entry.id)).filter((message): message is RoomMessage => message !== undefined);
      if (record.meta.left || !session || messages.length < kept.length) {
        this.dropKeptCc(record, sessionKey, new Set(kept.filter((entry) => !session || record.meta.left || !byId.has(entry.id)).map((entry) => entry.id)));
      }
      if (record.meta.left || !session || messages.length === 0) continue;
      const target = { roomId, sessionId: session.id };
      this.ccFlushing.add(flight);
      // The kept list lets go once the bundle is written (or may be on screen) or refused for good; a refusal that may pass
      // (refused until the limit, no agent yet) keeps it for a later bundle.
      void this.enqueuePaste(sessionKey, ccBundle(record.room, messages, self), session.enter, target, this.now().getTime(), (reason) => {
        this.ccFlushing.delete(flight);
        if (reason !== null && (TRANSIENT_REFUSALS.has(reason) || reason === 'NO_AGENT')) return;
        this.dropKeptCc(record, sessionKey, new Set(messages.map((message) => message.clientMsgId)));
      });
    }
  }

  /** @req FR-MSG-040 AC-6: the sessions whose oldest kept cc is older than the setting get their bundles without a "to" paste. */
  private flushAgedCc(): void {
    const limit = this.settings.ccMaxDelayMinutes * 60_000;
    const now = this.now().getTime();
    const agents = this.agentSessions();
    const due = new Set<string>();
    for (const record of this.records.values()) {
      for (const [sessionKey, kept] of Object.entries(record.meta.ccPending ?? {})) {
        if (kept.length > 0 && agents.has(sessionKey) && now - Math.min(...kept.map((entry) => Date.parse(entry.at))) > limit) due.add(sessionKey);
      }
    }
    for (const sessionKey of due) this.flushCc(sessionKey);
  }

  /** @req FR-MSG-040 AC-8: what room.history returned to a session is no longer kept for its bundle. */
  private dropKeptCc(record: RoomRecord, sessionKey: string, returned: ReadonlySet<string>): void {
    const kept = record.meta.ccPending?.[sessionKey];
    if (!kept || !kept.some((entry) => returned.has(entry.id))) return;
    const left = kept.filter((entry) => !returned.has(entry.id));
    if (left.length > 0) record.meta.ccPending![sessionKey] = left;
    else delete record.meta.ccPending![sessionKey];
    this.persist();
  }

  /** Adds this delivery's paste outcomes to what this server pasted each message into (read by pastedInto). */
  private addLocalOutcomes(outcomes: ReadonlyMap<string, Array<Promise<PasteOutcome>>>): void {
    for (const [id, list] of outcomes) {
      const before = this.localPastes.get(id) ?? Promise.resolve({ pasted: [], skipped: {} });
      this.localPastes.set(id, Promise.all([before, ...list]).then(mergeOutcomes));
    }
  }

  /** Security (FR-MSG-004 AC-1): only a session where an AI agent runs gets room text; in a shell it would run as a command. */
  private agentSessions(): Set<string> {
    return new Set(this.deps.sessions.list().filter((session) => session.agent !== null).map((session) => session.sessionKey));
  }

  /** FR-MSG-004 AC-6: logged messages within the backlog limit, other than `arrived` — planned again after a restart (planDelivery skips settled ones). */
  private recentUnsettled(record: RoomRecord, arrived: readonly RoomMessage[]): RoomMessage[] {
    const now = this.now().getTime();
    const fresh = new Set(arrived.map((message) => message.clientMsgId));
    return this.logOf(record.room.id).filter((message) => !fresh.has(message.clientMsgId) && now - Date.parse(message.at) <= BACKLOG_AGE_MS);
  }

  /**
   * Why a queued paste ends now, unwritten — null when it may go. FR-MSG-004 AC-6/AC-8: still refused once its message is
   * older than the backlog limit, with its last refusal. AC-1: checked before every write, the first one too — the room left or the session
   * removed ends it with NOT_IN_ROOM, no agent there any more with NO_AGENT.
   */
  private endReason(sessionKey: string, job: QueuedPaste, agents: ReadonlySet<string>, now: number): string | null {
    if (job.refused !== null && now - job.since > BACKLOG_AGE_MS) return job.refused;
    const { roomId, sessionId } = job.target;
    const record = this.records.get(roomId);
    if (!record || record.meta.left || !record.room.sessions.some((session) => session.id === sessionId)) return 'NOT_IN_ROOM';
    return agents.has(sessionKey) ? null : 'NO_AGENT';
  }

  /**
   * FR-MSG-004 AC-4: once per session that joins — when an agent runs there (else when one first does).
   * A notice that surely ended unwritten (no agent, not in the room, refused until the limit) takes the mark back, so the
   * next delivery greets again; after any other failure its text may be on the screen, so it is not written again.
   */
  private greet(record: RoomRecord, canPaste: (sessionKey: string) => boolean): void {
    const self = this.self();
    const mine = record.room.sessions.filter((session) => sameNode(session.node, self));
    const greeted = record.meta.greeted.filter((key) => mine.some((session) => session.sessionKey === key));
    for (const session of mine) {
      const { sessionKey } = session;
      if (greeted.includes(sessionKey) || !canPaste(sessionKey)) continue;
      greeted.push(sessionKey);
      const target = { roomId: record.room.id, sessionId: session.id };
      this.enqueuePaste(sessionKey, entranceNotice(record.room, self), session.enter, target, this.now().getTime(), (reason) => {
        if (reason === null || !UNWRITTEN_ENDS.has(reason)) return;
        record.meta.greeted = record.meta.greeted.filter((key) => key !== sessionKey);
        this.persist();
      });
    }
    record.meta.greeted = greeted;
  }

  /**
   * FR-MSG-004 AC-7/AC-9/AC-10: a paste settled — handled for good either way (never planned again, also after a restart);
   * recorded as pasted only on success; a `late` result (after a first refusal, or planned again after a restart) gets its own receipt.
   */
  private settlePaste(record: RoomRecord, clientMsgIds: string[], sessionId: string, reason: string | null, earlier: string | null, late: boolean): void {
    for (const id of clientMsgIds) {
      const left = (this.inFlight.get(id) ?? 1) - 1;
      if (left > 0) this.inFlight.set(id, left);
      else this.inFlight.delete(id);
    }
    record.meta.settled = this.settledWith(record, clientMsgIds);
    if (reason === null) record.meta.pasted = remember(record.meta.pasted, clientMsgIds);
    this.persist();
    if (!late) return;
    const outcome = pasteOutcome(sessionId, reason);
    const ids = new Set(clientMsgIds);
    for (const message of this.logOf(record.room.id)) {
      if (ids.has(message.clientMsgId) && message.seq !== null) this.track(this.receiptFor(record, message.seq, outcome));
    }
    if (earlier !== null) this.track(this.amendLocalReceipt(record, ids, earlier, reason));
  }

  /**
   * FR-MSG-004 AC-7: the settled record with `ids` added. Past PASTED_KEEP it lets go of the oldest entries whose message is
   * older than the backlog limit only, so letting go never makes a message pastable again.
   */
  private settledWith(record: RoomRecord, ids: readonly string[]): string[] {
    const list = appendOnce(settledOf(record.meta), ids);
    let excess = list.length - PASTED_KEEP;
    if (excess <= 0) return list;
    const roomId = record.room.id;
    const sentAt = new Map([...this.logOf(roomId), ...this.outboxOf(roomId)].map((message) => [message.clientMsgId, Date.parse(message.at)]));
    const expired = this.now().getTime() - BACKLOG_AGE_MS;
    return list.filter((id) => {
      if (excess <= 0 || (sentAt.get(id) ?? 0) >= expired) return true;
      excess -= 1;
      return false;
    });
  }

  /** FR-MSG-004 AC-9: a message still waiting for the host shows a retry's late result in its outbox receipt. */
  private amendLocalReceipt(record: RoomRecord, ids: ReadonlySet<string>, earlier: string, reason: string | null): Promise<void> {
    const roomId = record.room.id;
    return this.serial(roomId, async () => {
      const before = this.outboxOf(roomId);
      if (!before.some((queued) => ids.has(queued.clientMsgId) && queued.localReceipt)) return;
      const outbox = before.map((queued) => (ids.has(queued.clientMsgId) && queued.localReceipt
        ? { ...queued, localReceipt: amendCounts(queued.localReceipt, earlier, reason) } : queued));
      this.outboxes.set(roomId, outbox);
      await this.deps.store.writeOutbox(roomId, outbox);
      this.changed(roomId, 'receipt');
    });
  }

  /**
   * Answers null when written, else why not (AGENT_NOT_READY, INPUT_BUSY, MULTILINE_UNSUPPORTED, PASTE_FAILED).
   * FR-MSG-004 AC-6/AC-9: a refusal for a moment is answered at once and the paste stays queued for a retry;
   * `settled` hears the final result and the refusal answered first (null when the final result was that first answer).
   */
  private enqueuePaste(sessionKey: string, text: string, submit: boolean, target: PasteTarget, since: number, settled?: (reason: string | null, earlier: string | null) => void): Promise<string | null> {
    return new Promise((report) => {
      const queue = this.pasteQueues.get(sessionKey) ?? [];
      queue.push({ text, submit, target, since, report, settled, reported: null, refused: null });
      this.pasteQueues.set(sessionKey, queue);
      this.startDrain(sessionKey);
    });
  }

  private startDrain(sessionKey: string): void {
    this.parked.delete(sessionKey);
    if (!this.draining.has(sessionKey)) this.track(this.drainPastes(sessionKey));
  }

  /**
   * FR-MSG-004 AC-3: the first paste for a session goes at once; what arrives while it is in flight
   * (text, then the Enter delay — about a second) goes as one block as soon as it finishes.
   * FR-MSG-004 AC-6/AC-11: pastes refused for a moment go back to the head of the queue, in order, and the
   * session is parked until tick() or a new paste — nothing waits here.
   */
  private async drainPastes(sessionKey: string): Promise<void> {
    this.draining.add(sessionKey);
    try {
      await Promise.resolve(); // everything one delivery queues for this session comes in the same batch
      for (;;) {
        const queue = this.pasteQueues.get(sessionKey) ?? [];
        const batch = this.dropEnded(sessionKey, queue.splice(0));
        if (batch.length === 0) break;
        const held = await this.pasteBatch(sessionKey, batch);
        if (held.length === 0) continue;
        queue.unshift(...held);
        this.pasteQueues.set(sessionKey, queue);
        if (queue.every((job) => job.refused !== null)) {
          this.parked.add(sessionKey);
          break;
        }
      }
    } finally {
      this.draining.delete(sessionKey);
      if ((this.pasteQueues.get(sessionKey)?.length ?? 0) === 0) this.pasteQueues.delete(sessionKey);
    }
  }

  /** The pastes of `batch` that may still be written; the others end here, unpasted, with their endReason. */
  private dropEnded(sessionKey: string, batch: QueuedPaste[]): QueuedPaste[] {
    const agents = this.agentSessions();
    const now = this.now().getTime();
    return batch.filter((job) => {
      const reason = this.endReason(sessionKey, job, agents, now);
      if (reason === null) return true;
      this.finishPaste(sessionKey, job, reason);
      return false;
    });
  }

  /**
   * One bracketed block of prefixed lines; if the session cannot take several lines, one by one, each checked again
   * before it is written (FR-MSG-004 AC-1). Answers the pastes kept for a retry.
   */
  private async pasteBatch(sessionKey: string, batch: QueuedPaste[]): Promise<QueuedPaste[]> {
    if (batch.length > 1) {
      const together = await this.pasteOnce(sessionKey, batch.map((job) => job.text).join('\n'), batch.some((job) => job.submit));
      if (together !== 'MULTILINE_UNSUPPORTED') return this.concludePastes(sessionKey, batch, together);
    }
    for (const [index, job] of batch.entries()) {
      const ended = this.endReason(sessionKey, job, this.agentSessions(), this.now().getTime());
      if (ended !== null) {
        this.finishPaste(sessionKey, job, ended);
        continue;
      }
      const reason = await this.pasteOnce(sessionKey, job.text, job.submit);
      if (TRANSIENT_REFUSALS.has(reason ?? '')) return this.concludePastes(sessionKey, batch.slice(index), reason);
      this.finishPaste(sessionKey, job, reason);
    }
    return [];
  }

  private async pasteOnce(sessionKey: string, text: string, submit: boolean): Promise<string | null> {
    const result = await this.deps.paster.paste(sessionKey, text, submit).catch(() => false as const);
    return result === true ? null : refusalReason(result);
  }

  /**
   * The final result of a paste: answered unless already answered by its first refusal, then settled. Logged when it
   * failed, or when it follows a logged refusal (FR-MSG-004 AC-6: the first refusal and the final outcome, no retry in between).
   */
  private finishPaste(sessionKey: string, job: QueuedPaste, reason: string | null): void {
    if (reason !== null || job.reported !== null) this.logPasteEnd(sessionKey, reason);
    if (job.reported === null) job.report(reason);
    job.settled?.(reason, job.reported);
  }

  /** FR-MSG-004 AC-6: the final outcome of a paste — a refusal, or a success after a logged refusal. */
  private logPasteEnd(sessionKey: string, reason: string | null): void {
    this.log(pasteLogEntry(sessionKey, reason));
  }

  /** FR-MSG-004 AC-6: the first refusal of a paste that stays queued for a retry. */
  private logPasteRetrying(sessionKey: string, reason: string): void {
    this.log({ ...pasteLogEntry(sessionKey, reason), retrying: true });
  }

  /** Applies one paste result to `jobs`; answers and logs the first refusal of those kept for a retry (FR-MSG-004 AC-6/AC-9). */
  private concludePastes(sessionKey: string, jobs: QueuedPaste[], reason: string | null): QueuedPaste[] {
    if (reason === null || !TRANSIENT_REFUSALS.has(reason)) {
      for (const job of jobs) this.finishPaste(sessionKey, job, reason);
      return [];
    }
    for (const job of jobs) {
      if (job.reported === null) {
        this.logPasteRetrying(sessionKey, reason);
        job.report(reason);
        job.reported = reason;
      }
      job.refused = reason;
    }
    return jobs;
  }

  /** What this server pasted the message into and skipped; cleared once read. */
  private async pastedInto(clientMsgId: string): Promise<PasteOutcome> {
    const outcome = await (this.localPastes.get(clientMsgId) ?? Promise.resolve({ pasted: [], skipped: {} }));
    this.localPastes.delete(clientMsgId);
    return outcome;
  }

  private receiptsOf(roomId: string): Map<number, ReceiptEntry> {
    let map = this.receipts.get(roomId);
    if (!map) {
      map = new Map();
      this.receipts.set(roomId, map);
    }
    return map;
  }

  private trimReceipts(map: Map<number, ReceiptEntry>): void {
    if (map.size <= RECEIPTS_KEEP) return;
    for (const seq of [...map.keys()].sort((a, b) => a - b).slice(0, map.size - RECEIPTS_KEEP)) map.delete(seq);
  }

  private receiptViews(roomId: string): Record<string, ReceiptEntry> {
    const out: Record<string, ReceiptEntry> = {};
    for (const [seq, entry] of this.receiptsOf(roomId)) out[String(seq)] = receiptView(entry);
    return out;
  }

  private withReceipts(roomId: string, messages: RoomMessage[]): RoomMessage[] {
    const map = this.receiptsOf(roomId);
    return messages.map((message) => {
      const entry = message.seq === null ? undefined : map.get(message.seq);
      return entry ? { ...message, receipts: receiptView(entry) } : message;
    });
  }

  /** On a member: the host's receipt counts (the host keeps who acked). */
  private async mergeReceipts(roomId: string, sources: Rec[]): Promise<void> {
    const map = this.receiptsOf(roomId);
    let changed = false;
    for (const source of sources) {
      for (const [key, value] of Object.entries(source)) {
        const entry = asRecord(value);
        const seq = Number(key);
        if (!Number.isInteger(seq) || typeof entry.targets !== 'number' || typeof entry.delivered !== 'number' || typeof entry.pasted !== 'number') continue;
        map.set(seq, receiptView(entry as unknown as ReceiptEntry));
        changed = true;
      }
    }
    if (!changed) return;
    this.trimReceipts(map);
    this.saveReceipts(roomId);
    this.changed(roomId, 'receipt');
  }

  /** @req FR-MSG-024 AC-11: saved on the room's own receipts writer, never awaited inside serial(). */
  private saveReceipts(roomId: string): void {
    let writer = this.receiptWriters.get(roomId);
    if (!writer) {
      writer = coalescedWriter(async () => {
        const out: Record<string, ReceiptEntry> = {};
        for (const [seq, entry] of this.receiptsOf(roomId)) out[String(seq)] = entry;
        await this.deps.store.writeReceipts(roomId, out);
      }, (error) => this.log({ event: 'messenger.receipts.save.failed', roomId, message: error instanceof Error ? error.message : String(error) }));
      this.receiptWriters.set(roomId, writer);
    }
    this.track(writer());
  }

  /** Webhooks for messages naming me, and the room becoming held (FR-MSG-015). */
  private afterApply(record: RoomRecord, applied: RoomMessage[], wasHeld: boolean): void {
    const self = this.self();
    const mySessions = new Set(record.room.sessions.filter((session) => sameNode(session.node, self)).map((session) => session.id));
    for (const message of applied) {
      if (sameNode(message.from.node, self) || message.from.kind === 'system') continue;
      if (message.to.some((id) => sameNode(id, self) || mySessions.has(id))) {
        this.webhook(record.room.name, senderLabel(record.room, message, self), message.text, message.attachments?.length ?? 0);
      }
    }
    if (!wasHeld && record.room.held) this.webhook(record.room.name, '시스템', '에이전트 메시지가 이어져 붙여넣기를 멈췄습니다');
  }

  private webhook(room: string, sender: string, text: string, files = 0): void {
    const url = this.settings.webhookUrl;
    if (!url || !this.deps.webhook) return;
    const body = `[BuilderGate 메신저] ${room}: ${sender} — ${webhookMessageText(text, files)}`;
    this.track(Promise.resolve(this.deps.webhook(url, body)).catch(() => undefined));
  }

  private dropFromOutbox(record: RoomRecord, messages: RoomMessage[]): boolean {
    if (messages.length === 0) return false;
    const ids = new Set(messages.map((message) => message.clientMsgId));
    const outbox = this.outboxOf(record.room.id);
    const kept = outbox.filter((message) => !ids.has(message.clientMsgId));
    if (kept.length === outbox.length) return false;
    this.outboxes.set(record.room.id, kept);
    if (this.isHost(record.room)) this.track(this.deps.store.writeOutbox(record.room.id, kept));
    return true;
  }

  /** FR-MSG-012 AC-1: the host's own time away in the last 7 days (overlapping reports counted once). */
  private offlineSummary(record: RoomRecord): { offlineHours7d: number; moveSuggested: boolean } {
    const now = this.now().getTime();
    const windowStart = now - OFFLINE_WINDOW_MS;
    const spans = (record.meta.offlineReports ?? [])
      .map((report) => [Math.max(Date.parse(report.from), windowStart), Math.min(Date.parse(report.to), now)] as const)
      .filter(([start, end]) => end > start)
      .sort((a, b) => a[0] - b[0]);
    let total = 0;
    let cursor = -Infinity;
    for (const [start, end] of spans) {
      const from = Math.max(start, cursor);
      if (end > from) total += end - from;
      cursor = Math.max(cursor, end);
    }
    // @req FR-MSG-027 AC-1 FR-MSG-012 AC-4: the server is the one judge; hidden in the settings, no room suggests a move.
    return { offlineHours7d: Math.round(total / 360_000) / 10, moveSuggested: !this.settings.hideMoveSuggestion && total > MOVE_SUGGEST_MS };
  }

  private hostReached(record: RoomRecord): void {
    const since = record.meta.hostOfflineSince;
    if (!since) return;
    record.meta.hostOfflineSince = undefined;
    this.changed(record.room.id, 'host');
    // FR-MSG-012 AC-1: tell the host how long it was away.
    const to = this.nowIso();
    this.track(this.deps.transport.call(record.room.hostNode, ROOM_PEER.hostOfflineReport, {
      roomId: record.room.id, ms: Date.parse(to) - Date.parse(since), from: since, to,
    }));
  }

  private hostMissed(record: RoomRecord, result: Rec): void {
    if (!OFFLINE_CODES.has(asString(result.code) ?? '') || record.meta.hostOfflineSince) return;
    record.meta.hostOfflineSince = this.nowIso();
    this.changed(record.room.id, 'host');
  }

  private hostFailure(record: RoomRecord, result: Rec): Fail {
    if (OFFLINE_CODES.has(asString(result.code) ?? '')) {
      this.hostMissed(record, result);
      return fail('HOST_OFFLINE');
    }
    return { ...result, ok: false, code: asString(result.code) ?? 'HOST_ERROR' };
  }

  private makeTicket(record: RoomRecord, invitee: string): Ticket | Fail {
    if (!this.deps.keys || !this.deps.net) return fail('MESSENGER_KEYS_UNAVAILABLE');
    const info = this.deps.net.connectInfo();
    if (info.urls.length === 0) return fail('LAN_OFF');
    const issued = this.deps.keys.issueRoomTicket({ roomId: record.room.id, invitee });
    return { roomId: record.room.id, roomName: record.room.name, hostNode: this.self(), urls: info.urls, fp: info.fp, token: issued.token };
  }

  /** A ticket for a non-contact (or {} for a contact). Run on the host. */
  private ticketFor(record: RoomRecord, invitee: string): { ticket?: Ticket } {
    return this.deps.net?.isContact(invitee) === false ? this.ticketForce(record, invitee) : {};
  }

  private ticketForce(record: RoomRecord, invitee: string): { ticket?: Ticket } {
    const ticket = this.makeTicket(record, invitee);
    return 'code' in ticket ? {} : { ticket };
  }

  private summary(record: RoomRecord): RoomSummary {
    const self = this.self();
    const log = this.logOf(record.room.id);
    const last = [...log].reverse().find((message) => message.from.kind !== 'system');
    const mine = new Set(record.room.sessions.filter((session) => sameNode(session.node, self)).map((session) => session.id));
    let unread = 0;
    let mention = 0;
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const message = log[i]!;
      if ((message.seq ?? 0) <= record.meta.readSeq) break;
      if (message.from.kind === 'system' || sameNode(message.from.node, self)) continue;
      unread += 1;
      // @req FR-MSG-040 AC-14: cc is unread, not a mention.
      const cc = ccOf(message);
      if (message.to.some((id) => !cc.includes(id) && (sameNode(id, self) || mine.has(id)))) mention += 1;
    }
    const filesPending = this.filesPending.get(record.room.id)?.size ?? 0;
    return {
      id: record.room.id,
      name: record.room.name,
      hostNode: record.room.hostNode,
      isHost: this.isHost(record.room),
      hostOnline: this.hostOnline(record.room),
      lastAt: last?.at ?? record.room.createdAt,
      lastText: last?.text.slice(0, 200) ?? '',
      lastFrom: last ? senderLabel(record.room, last, self) : '',
      lastSeq: this.lastAppliedSeq(record),
      unread,
      mention,
      held: record.room.held,
      invitedPending: invitedPending(record.room),
      invitesWaitingHost: record.meta.pendingInvites.filter((pending) => pending.needsTicket).map((pending) => pending.invitee),
      visibility: roomVisibility(record.room),
      ...(record.meta.joinNotice ? { joinNotice: true as const } : {}),
      ...(filesPending > 0 ? { filesPending } : {}),
    };
  }

  private roomForSession(sessionKey: string, ref: string): RoomRecord | Fail {
    const id = sessionMemberId(this.self(), sessionKey);
    const candidates = this.visibleRecords().filter((record) => record.room.id === ref || record.room.name === ref);
    if (candidates.length === 0) return fail('ROOM_NOT_FOUND', { room: ref });
    const mine = candidates.filter((record) => record.room.sessions.some((session) => session.id === id));
    if (mine.length === 0) return fail('NOT_IN_ROOM', { room: ref });
    if (mine.length > 1) return fail('AMBIGUOUS_ROOM', { room: ref, candidates: mine.map((record) => record.room.id) });
    return mine[0]!;
  }

  private roster(room: Room): MentionRoster {
    return {
      selfNode: this.self(),
      people: room.people.filter((person) => person.state === 'joined').map((person) => person.node),
      sessions: room.sessions,
    };
  }

  private localSessions(keys: string[]): LocalSession[] | Fail {
    const live = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session]));
    const missing = keys.filter((key) => !live.has(key));
    if (missing.length > 0) return fail('SESSION_NOT_FOUND', { sessions: missing });
    const sessions = [...new Set(keys)].map((key) => live.get(key)!);
    const badNames = sessions.filter((session) => hasInvalidNameChars(session.name)).map((session) => session.sessionKey);
    if (badNames.length > 0) return fail('NAME_INVALID_CHAR', { sessions: badNames });
    return sessions;
  }

  private sessionEntry(node: string, session: { sessionKey: string; name: string; agent?: SessionAgent | null }): RoomSession {
    return {
      id: sessionMemberId(node, session.sessionKey), node, sessionKey: session.sessionKey, name: session.name,
      enter: true, pasteAll: false, agent: session.agent ?? null,
    };
  }

  /** room.sessions with `agent`: live for this server's sessions, as last reported for the others. */
  private sessionsWithAgents(room: Room): RoomSession[] {
    const self = this.self();
    const live = new Map(this.deps.sessions.list().map((session) => [session.sessionKey, session.agent]));
    return room.sessions.map((session) => ({
      ...session,
      agent: sameNode(session.node, self) ? live.get(session.sessionKey) ?? null : session.agent ?? null,
    }));
  }

  private systemMessage(roomId: string, event: SystemEvent, actor?: string, subject?: string): RoomMessage {
    return {
      seq: null, clientMsgId: `cm_${this.randomId()}`, roomId, at: this.nowIso(),
      from: { node: this.self(), kind: 'system' }, to: [], text: '',
      system: { event, ...(actor ? { actor } : {}), ...(subject ? { subject } : {}) },
    };
  }

  /** A message from a member: the sender is the authenticated node (FR-MSG-004 AC-5). */
  private fromPeer(from: string, roomId: string, value: unknown): RoomMessage | undefined {
    const message = asRecord(value);
    const sender = asRecord(message.from);
    const kind = sender.kind === 'agent' ? 'agent' : sender.kind === 'human' ? 'human' : undefined;
    const clientMsgId = asString(message.clientMsgId);
    const text = asString(message.text);
    if (!kind || !clientMsgId || text === undefined || text.length > TEXT_MAX) return undefined;
    const clean = stripControls(text);
    const sessionKey = kind === 'agent' ? asString(sender.sessionKey) : undefined;
    // @req FR-MSG-032 AC-2 AC-3 AC-5: entries are checked by the one validator, up to 2 GiB; a bad entry is dropped.
    const attachments = peerAttachments(message.attachments);
    const to = strings(message.to);
    // @req FR-MSG-040 AC-13: only cc inside to, so a cc is never wider than what an older PC pastes at once.
    const cc = [...new Set(strings(message.cc))].filter((id) => to.includes(id));
    return {
      seq: null, clientMsgId, roomId, at: asString(message.at) ?? this.nowIso(),
      from: { node: from, ...(sessionKey ? { sessionKey } : {}), kind },
      to, ...(cc.length > 0 ? { cc } : {}), text: clean,
      ...(attachments.length > 0 ? { attachments } : {}),
    };
  }

  private hosted(roomId: string | undefined): RoomRecord | Fail {
    const record = roomId ? this.records.get(roomId) : undefined;
    if (!record) return fail('ROOM_NOT_FOUND');
    if (!this.isHost(record.room)) return fail('NOT_HOST', { newHost: record.room.hostNode });
    return record;
  }

  private hostedFor(roomId: string | undefined, from: string): RoomRecord | Fail {
    const record = this.hosted(roomId);
    if ('code' in record) return record;
    const person = record.room.people.find((candidate) => sameNode(candidate.node, from));
    return person?.state === 'joined' ? record : fail('NOT_IN_ROOM');
  }

  private async waitFor(node: string): Promise<void> {
    for (let waited = 0; waited < JOIN_WAIT_MS && !this.deps.transport.isConnected(node); waited += JOIN_WAIT_STEP_MS) {
      await this.sleep(JOIN_WAIT_STEP_MS);
    }
  }

  private sleep(ms: number): Promise<void> {
    return this.deps.sleep ? this.deps.sleep(ms) : new Promise<void>((resolve) => setTimeout(resolve, ms));
  }

  private changed(roomId: string | undefined, reason: string, move?: MoveEvent): void {
    const record = roomId === undefined ? undefined : this.records.get(roomId);
    if (record) this.announceIfChanged(record);
    this.persist();
    this.deps.notify({ ...(roomId ? { roomId } : {}), reason, ...(move ? { move } : {}) });
  }

  /** @req FR-MSG-024 AC-10: coalesced — a burst of changes during a save adds one save; no send answer awaits it. */
  private persist(): void {
    // @req FR-MSG-030 AC-16: rooms.json is never written over while the rooms were not loaded.
    if (this.storageProblem) return;
    this.saving = this.saveState();
    this.track(this.saving);
  }

  private stateSnapshot() {
    return {
      rooms: [...this.records.values()].map((record) => ({ room: record.room, meta: record.meta })),
      invites: this.invites,
      approvals: this.approvals,
    };
  }

  private serial<T>(roomId: string, work: () => Promise<T>): Promise<T> {
    const next = chainAfter(this.chains, roomId, work);
    this.track(this.chains.get(roomId)!);
    return next;
  }

  private track(promise: Promise<unknown>): void {
    const tracked = promise.catch((error: unknown) => this.log({ event: 'messenger.background.failed', message: error instanceof Error ? error.message : String(error) }));
    this.background.add(tracked);
    void tracked.finally(() => this.background.delete(tracked));
  }

  private log(event: Rec): void {
    (this.deps.log ?? ((entry: Rec) => console.warn('[Messenger]', JSON.stringify(entry))))(event);
  }

  private self(): string {
    return this.deps.transport.nodeName();
  }

  private isHost(room: Room): boolean {
    return sameNode(room.hostNode, this.self());
  }

  private hostOnline(room: Room): boolean {
    return this.isHost(room) || this.deps.transport.isConnected(room.hostNode);
  }

  private visible(roomId: string): RoomRecord | undefined {
    const record = this.records.get(roomId);
    return record && !record.meta.left ? record : undefined;
  }

  private visibleRecords(): RoomRecord[] {
    return [...this.records.values()].filter((record) => !record.meta.left);
  }

  private logOf(roomId: string): RoomMessage[] {
    let log = this.logs.get(roomId);
    if (!log) {
      log = [];
      this.logs.set(roomId, log);
    }
    return log;
  }

  private outboxOf(roomId: string): RoomMessage[] {
    return this.outboxes.get(roomId) ?? [];
  }

  private lastAppliedSeq(record: RoomRecord): number {
    return this.isHost(record.room) ? record.room.lastSeq : record.meta.mySeq;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  private randomId(): string {
    return this.deps.randomId?.() ?? base32(randomBytes(16), 16);
  }

  private newRoomId(): string {
    return `rm_${base32(createHash('sha256').update(`${this.randomId()}:${this.records.size}`).digest(), 16)}`;
  }
}

export function createRoomService(deps: RoomServiceDeps): RoomService {
  return new RoomService(deps);
}

/** FR-MSG-004 AC-6: the log entry of a paste outcome — a refusal, or a success after a logged refusal. */
function pasteLogEntry(sessionKey: string, reason: string | null): Rec {
  return { event: reason === null ? 'messenger.paste.retried' : 'messenger.paste.failed', sessionKey, reason };
}

function emptyMeta(): RoomMeta {
  return { readSeq: 0, mySeq: 0, pasted: [], settled: [], greeted: [], pendingInvites: [] as PendingInvite[] };
}

/** @req FR-MSG-010 AC-7: the number the host had reached when it sent `room` (a join answer, a push, a sync); null when it has none. */
function answeredSeqOf(room: Room): number | null {
  return typeof room.lastSeq === 'number' && Number.isFinite(room.lastSeq) ? room.lastSeq : null;
}

/** @req FR-MSG-010 AC-5 AC-6 AC-7: whether the host numbered `message` after that answer; without a number, nothing counts as after. */
function numberedAfter(answeredSeq: number | null, message: RoomMessage): boolean {
  return answeredSeq !== null && message.seq !== null && message.seq > answeredSeq;
}

/**
 * FR-MSG-004 AC-6/AC-7: the meta of a room record whose log is filled with `log` — messages this room did not plan to paste
 * (copied, fetched, or from a store that never recorded what settled). They count as settled, so a restart never plans them again.
 */
function metaWithSettledLog(log: readonly RoomMessage[], meta: Partial<RoomMeta> = {}): RoomMeta {
  return { ...emptyMeta(), ...meta, settled: appendOnce(meta.settled ?? [], log.map((message) => message.clientMsgId)) };
}

/**
 * FR-MSG-004 AC-1/AC-6: the meta of a stored room record on start. A store with `settled` keeps it as it is; a store from
 * before `settled` does not know what ended unpasted, so its pasted ids and its whole log count as settled and nothing
 * logged is planned again.
 */
function loadedMeta(meta: RoomMeta, log: readonly RoomMessage[]): RoomMeta {
  if (meta.settled) return metaWithSettledLog([], meta);
  return metaWithSettledLog(log, { ...meta, settled: meta.pasted });
}

/**
 * FR-MSG-004 AC-7: clientMsgIds handled here for good, pasted or not. Every record meta has `settled` (emptyMeta, or
 * loadedMeta for a stored one); the `pasted` fallback only covers the optional `settled` type.
 */
function settledOf(meta: RoomMeta): string[] {
  return meta.settled ?? meta.pasted;
}

/** `list` with `ids` added once each, the newest PASTED_KEEP kept. */
function remember(list: readonly string[], ids: readonly string[]): string[] {
  return appendOnce(list, ids).slice(-PASTED_KEEP);
}

/** `list` with `ids` it does not have yet added at the end. */
function appendOnce(list: readonly string[], ids: readonly string[]): string[] {
  const known = new Set(list);
  return [...list, ...ids.filter((id) => !known.has(id))];
}

function invitedPending(room: Room): string[] {
  return room.people.filter((person) => person.state !== 'joined').map((person) => person.node);
}

// @req FR-MSG-018 AC-13 AC-14
/** The people of `nodes` the join contacts dialog lists: not me, not my contacts, not contacts I removed (all without case). */
export function joinContactCandidates(nodes: readonly string[], self: string, contacts: { isContact: (node: string) => boolean; removed: readonly string[] }): string[] {
  return nodes.filter((node) => !sameNode(node, self) && !contacts.isContact(node) && !contacts.removed.some((removed) => sameNode(removed, node)));
}

function joinedNodes(room: Room): string[] {
  return room.people.filter((person) => person.state === 'joined').map((person) => person.node);
}

/** FR-MSG-018 AC-3: the room's acceptance cards whose newcomer is still in it. */
function liveCards(record: RoomRecord): JoinCard[] {
  const joined = joinedNodes(record.room);
  return (record.meta.joinCards ?? []).filter((card) => joined.some((node) => sameNode(node, card.newcomer)));
}

/** FR-MSG-018: the storage PC refused a letter for good — its sender or recipient is not in the room (any more), or it is malformed. */
const LETTER_REFUSALS: ReadonlySet<string> = new Set(['NOT_IN_ROOM', 'ROOM_NOT_FOUND', 'VALIDATION_ERROR']);

/** FR-MSG-018 AC-3: a letter needs no keeping when the storage PC took it or refused it for good; anything else is sent again. */
function letterSettled(result: Rec): boolean {
  return result.ok === true || LETTER_REFUSALS.has(String(result.code));
}

/** FR-MSG-008 AC-10: addParticipantContact refusals the person must act on; any other failure passes and the code path goes on. */
const ADD_REFUSALS: ReadonlySet<string> = new Set(['PEER_HAS_MCP_LINK', 'INVALID_INPUT']);

/** FR-MSG-008 AC-10: why addParticipantContact refused (e.g. PEER_HAS_MCP_LINK), or undefined when it did not. */
function addRefusal(result: unknown): string | undefined {
  const added = asRecord(result);
  const code = asString(added.code);
  return added.ok === false && code !== undefined && ADD_REFUSALS.has(code) ? code : undefined;
}

const LETTER_KINDS: ReadonlySet<string> = new Set(['ask', 'status', 'answer', 'code']);

/** FR-MSG-018: the letters of a sync answer addressed to `self`, in the shape this server reads. */
function lettersTo(value: unknown, self: string): ContactLetter[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((letter) => LETTER_KINDS.has(String(letter.kind)) && typeof letter.from === 'string' && typeof letter.to === 'string'
    && sameNode(letter.to, self)).map((letter) => letter as unknown as ContactLetter);
}

function isMessage(value: unknown): value is RoomMessage {
  const message = asRecord(value);
  return typeof message.clientMsgId === 'string' && typeof message.text === 'string'
    && (message.seq === null || typeof message.seq === 'number') && Array.isArray(message.to) && typeof asRecord(message.from).node === 'string';
}

const EMPTY_OUTCOME: PasteOutcome = Object.freeze({ pasted: [], skipped: {} }) as PasteOutcome;

/** The room and session member a queued paste is for (FR-MSG-004 AC-1: checked again before every write). */
interface PasteTarget {
  roomId: string;
  sessionId: string;
}

/** A paste waiting in a session queue. `reported` / `refused`: the first and the last refusal for a moment (FR-MSG-004 AC-6), else null. */
interface QueuedPaste {
  text: string;
  submit: boolean;
  target: PasteTarget;
  since: number;
  report: (reason: string | null) => void;
  settled?: (reason: string | null, earlier: string | null) => void;
  reported: string | null;
  refused: string | null;
}

/** FR-MSG-004 AC-6: refusals that pass — the input gateway busy with a replay, the agent screen without bracketed paste. */
const TRANSIENT_REFUSALS: ReadonlySet<string> = new Set(['AGENT_NOT_READY', 'INPUT_BUSY']);

/**
 * FR-MSG-004 AC-4: ends after which nothing of the paste reached the screen — no agent, not in the room, refused until the limit,
 * or refused by the input gateway before any text was written.
 */
const UNWRITTEN_ENDS: ReadonlySet<string> = new Set(['NO_AGENT', 'NOT_IN_ROOM', ...TRANSIENT_REFUSALS, 'SESSION_GONE', 'TARGET_UNCERTAIN', 'INPUT_REFUSED']);

function pasteOutcome(sessionId: string, reason: string | null): PasteOutcome {
  return reason === null ? { pasted: [sessionId], skipped: {} } : { pasted: [], skipped: { [sessionId]: reason } };
}

type KeptReceipt = { seq: number; pasted: string[]; skipped: string[]; skippedReasons?: Record<string, string> };

/** Two receipts of one message from this server, as one: a session pasted in either counts as pasted. */
function mergeReceipts(a: KeptReceipt, b: KeptReceipt): KeptReceipt {
  const asOutcome = (receipt: KeptReceipt): PasteOutcome => ({
    pasted: receipt.pasted,
    skipped: Object.fromEntries(receipt.skipped.map((id) => [id, receipt.skippedReasons?.[id] ?? 'SKIPPED'])),
  });
  const merged = mergeOutcomes([asOutcome(a), asOutcome(b)]);
  return { seq: b.seq, pasted: merged.pasted, skipped: Object.keys(merged.skipped), skippedReasons: merged.skipped };
}

/** An outbox receipt after one session's refusal `earlier` settled as `reason` (null = pasted). */
function amendCounts(receipt: NonNullable<RoomMessage['localReceipt']>, earlier: string, reason: string | null): NonNullable<RoomMessage['localReceipt']> {
  const reasons = { ...(receipt.skippedReasons ?? {}) };
  const left = (reasons[earlier] ?? 0) - 1;
  if (left > 0) reasons[earlier] = left;
  else delete reasons[earlier];
  if (reason !== null) reasons[reason] = (reasons[reason] ?? 0) + 1;
  const pasted = receipt.pasted + (reason === null ? 1 : 0);
  const skipped = Object.values(reasons).reduce((sum, count) => sum + count, 0);
  return { pasted, ...(skipped > 0 ? { skipped, skippedReasons: reasons } : {}) };
}

/** FR-MSG-011 AC-1: what a member pasted here while the keeping PC was away, as the outbox shows it. */
function localReceiptOf(local: PasteOutcome): { pasted: number; skipped?: number; skippedReasons?: Record<string, number> } {
  const reasons: Record<string, number> = {};
  for (const reason of Object.values(local.skipped)) reasons[reason] = (reasons[reason] ?? 0) + 1;
  const skipped = Object.keys(local.skipped).length;
  return { pasted: local.pasted.length, ...(skipped > 0 ? { skipped, skippedReasons: reasons } : {}) };
}

/** @req FR-MSG-024 AC-2 AC-8: the answer for a stored message (numbered, or still in the outbox). */
function sendAnswer(message: RoomMessage, planned: SendResult['delivery']): SendResult {
  return {
    ok: true, messageId: message.clientMsgId, seq: message.seq, held: message.held === true,
    status: message.seq === null ? 'waiting-host' : 'sequenced', delivery: planned,
  };
}

function receiptView(entry: ReceiptEntry): ReceiptEntry {
  return {
    targets: entry.targets, delivered: entry.delivered, pasted: entry.pasted,
    ...(typeof entry.skipped === 'number' && entry.skipped > 0 ? { skipped: entry.skipped, skippedReasons: { ...(entry.skippedReasons ?? {}) } } : {}),
  };
}

function mergeOutcomes(outcomes: PasteOutcome[]): PasteOutcome {
  const pasted = new Set<string>();
  const skipped: Record<string, string> = {};
  for (const outcome of outcomes) {
    for (const id of outcome.pasted) pasted.add(id);
    Object.assign(skipped, outcome.skipped);
  }
  for (const id of pasted) delete skipped[id];
  return { pasted: [...pasted], skipped };
}

function sameAgent(a: SessionAgent | null | undefined, b: SessionAgent | null | undefined): boolean {
  return (a ?? null) === (b ?? null) || (!!a && !!b && a.kind === b.kind && a.status === b.status);
}

function parseAgent(value: unknown): SessionAgent | null {
  const agent = asRecord(value);
  return typeof agent.kind === 'string' && agent.kind ? { kind: agent.kind, status: asString(agent.status) ?? 'unknown' } : null;
}

/** @req FR-MSG-032 AC-2 AC-3 AC-5: where a peer message, a log line or an outbox line enters: first 10 entries, up to 2 GiB. */
function peerAttachments(value: unknown): Attachment[] {
  const parsed = parseAttachments(Array.isArray(value) ? value.slice(0, ATTACHMENTS_MAX) : value, { maxFileBytes: PEER_FILE_BYTES_MAX });
  return parsed.ok ? parsed.attachments : [];
}

/** @req FR-MSG-032 AC-2 FR-MSG-035 AC-8: a stored or received message keeps only valid attachments and files-removed ids. */
function enteredMessage(message: RoomMessage): RoomMessage {
  const { attachments: raw, ...rest } = message;
  const attachments = peerAttachments(raw);
  const files = rest.system?.files;
  const system = rest.system && files !== undefined ? { ...rest.system, files: strings(files).filter((id) => BLOB_ID.test(id)) } : rest.system;
  return { ...rest, ...(system ? { system } : {}), ...(attachments.length > 0 ? { attachments } : {}) };
}

/** A message from the keeping PC: validated as it enters; a failed mark is this PC's own and never comes from a peer. */
function fromHost(message: RoomMessage): RoomMessage {
  const { failed: _failed, ...rest } = enteredMessage(message);
  return rest;
}

function aboveLimit(message: RoomMessage, limitBytes: number): boolean {
  return (message.attachments ?? []).some((file) => file.size > limitBytes);
}

/** @req FR-MSG-032 AC-8: the leading messages whose encoded JSON fits in PAGE_BYTES (always at least one). */
function cutPage<T>(messages: readonly T[]): { page: T[]; more: boolean } {
  const page: T[] = [];
  let bytes = 2;
  for (const message of messages) {
    const size = Buffer.byteLength(JSON.stringify(message)) + 1;
    if (page.length > 0 && bytes + size > PAGE_BYTES) break;
    page.push(message);
    bytes += size;
  }
  return { page, more: page.length < messages.length };
}

/** At least one page, so a deliver that only carries the room or receipts still goes out. */
function pages<T>(messages: readonly T[]): T[][] {
  if (messages.length === 0) return [[]];
  const out: T[][] = [];
  let rest = messages;
  while (rest.length > 0) {
    const { page } = cutPage(rest);
    out.push(page);
    rest = rest.slice(page.length);
  }
  return out;
}

/** @req FR-MSG-032 AC-9 */
function withoutThumbs(message: RoomMessage): RoomMessage {
  if (!message.attachments) return message;
  return { ...message, attachments: message.attachments.map(({ thumb: _thumb, ...file }) => file) };
}

/** @req FR-MSG-032 AC-9: the previews this PC already held for the same message, matched by clientMsgId and file id. */
function withThumbsOf(message: RoomMessage, held: RoomMessage | undefined): RoomMessage {
  if (!message.attachments || !held?.attachments) return message;
  const thumbs = new Map(held.attachments.flatMap((file) => (file.thumb ? [[file.id, file.thumb] as const] : [])));
  return { ...message, attachments: message.attachments.map((file) => (file.thumb || !thumbs.has(file.id) ? file : { ...file, thumb: thumbs.get(file.id)! })) };
}

/** @req SEC-MSG-001 AC-3: keeps the first bytes of an upload for the type, passing every chunk on unchanged. */
async function* keepingHead(source: AsyncIterable<Uint8Array>, head: { bytes: Uint8Array }): AsyncGenerator<Uint8Array> {
  for await (const chunk of source) {
    if (head.bytes.length < SNIFF_BYTES) head.bytes = Buffer.concat([head.bytes, chunk.subarray(0, SNIFF_BYTES - head.bytes.length)]);
    yield chunk;
  }
}

/** @req FR-MSG-035 AC-6 AC-9: how a file that is not readable here is answered. */
const FILE_STATE_REFUSALS = {
  'not-here': 'FILE_NOT_ON_THIS_PC', removed: 'FILE_REMOVED', unavailable: 'STORAGE_UNAVAILABLE', 'too-large': 'FILE_TOO_LARGE',
} as const;

const UNAVAILABLE: FileFetchResult = Object.freeze({ ok: false, code: 'FILE_UNAVAILABLE' });

/** @req FR-MSG-038 AC-2 AC-3: how a save answers a file that is not here after ensureLocal; unavailable keeps the fetch's code. */
const AGENT_SAVE_REFUSALS: Partial<Record<RoomFileState, string>> = {
  'not-here': 'FILE_UNAVAILABLE', removed: 'FILE_REMOVED', 'too-large': 'FILE_TOO_LARGE',
};

/** @req IR-MSG-001 AC-5 AC-6 AC-9: the state a fetch failure leaves; the two failures of the fetch itself keep their code. */
const FETCH_FAILURE_STATES = {
  FILE_NOT_HERE: 'not-here', FILE_REMOVED: 'removed', FILE_TOO_LARGE: 'too-large', FILE_UNAVAILABLE: 'unavailable', FILE_HASH_MISMATCH: 'unavailable',
} as const satisfies Record<FileFetchCode, RoomFileState>;

function failedWith(got: FileFetchResult, code: FileFetchCode): boolean {
  return !got.ok && got.code === code;
}

function fetchedFile(got: FileFetchResult): RoomFileFetched {
  if (got.ok) return { state: 'here' };
  const state = FETCH_FAILURE_STATES[got.code];
  return state === 'unavailable' ? { state, refusal: got.code } : { state };
}

/** @req IR-MSG-001 AC-1 AC-4 SEC-MSG-002 AC-8: the https file address on each wss address of the LAN listener; a ws one offers none. */
function fileUrls(peerUrls: readonly string[], roomId: string, id: string): string[] {
  const query = `?room=${encodeURIComponent(roomId)}&id=${encodeURIComponent(id)}`;
  return peerUrls
    .filter((url) => url.startsWith('wss://') && URL.canParse(url))
    .map((url) => `https://${new URL(url).host}${ROOM_FILE_PATH}${query}`);
}

/** @req FR-MSG-032 AC-10: the first 200 characters, then "파일 N개" — never a file name, id or address. */
export function webhookMessageText(text: string, files: number): string {
  const head = text.slice(0, 200);
  if (files <= 0) return head;
  return head === '' ? `파일 ${files}개` : `${head} 파일 ${files}개`;
}

function stripReceipts(message: RoomMessage): RoomMessage {
  const { receipts: _receipts, ...rest } = message;
  return rest;
}

function receiptsFromMessages(messages: RoomMessage[]): Rec {
  const out: Rec = {};
  for (const message of messages) if (message.receipts && message.seq !== null) out[String(message.seq)] = message.receipts;
  return out;
}

/** FR-MSG-001 AC-1: sessionKey strings or { sessionKey, enter } (enter defaults to on). */
function sessionChoices(value: unknown): Array<{ sessionKey: string; enter: boolean }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === 'string') return item ? [{ sessionKey: item, enter: true }] : [];
    const record = asRecord(item);
    return typeof record.sessionKey === 'string' && record.sessionKey ? [{ sessionKey: record.sessionKey, enter: record.enter !== false }] : [];
  });
}

function parseSessionArgs(value: unknown): Array<{ sessionKey: string; name: string; enter: boolean; pasteAll: boolean; agent: SessionAgent | null }> {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((item) => typeof item.sessionKey === 'string' && item.sessionKey !== '').map((item) => ({
    sessionKey: item.sessionKey as string,
    name: asString(item.name) ?? (item.sessionKey as string),
    enter: item.enter !== false,
    pasteAll: item.pasteAll === true,
    agent: parseAgent(item.agent),
  }));
}

/** FR-MSG-017 AC-4: a member's copy of what the log does not record, sent with every sync. */
function roomCopy(room: Room): Rec {
  return {
    name: room.name,
    settings: room.settings,
    sessions: room.sessions.map((session) => ({
      node: session.node, sessionKey: session.sessionKey, name: session.name, enter: session.enter, pasteAll: session.pasteAll, agent: session.agent ?? null,
    })),
  };
}

function checkSettings(patch: Rec): { invitePolicy?: 'auto' | 'approve'; holdLimit?: number; visibility?: RoomVisibility } | Fail {
  const out: { invitePolicy?: 'auto' | 'approve'; holdLimit?: number; visibility?: RoomVisibility } = {};
  if (patch.visibility !== undefined) {
    // @req FR-MSG-020 AC-3
    const visibility = parseVisibility(patch.visibility);
    if (visibility === null) return fail('VALIDATION_ERROR', { fieldErrors: { visibility: 'public or hidden' } });
    out.visibility = visibility;
  }
  if (patch.invitePolicy !== undefined) {
    if (patch.invitePolicy !== 'auto' && patch.invitePolicy !== 'approve') return fail('VALIDATION_ERROR', { fieldErrors: { invitePolicy: 'auto or approve' } });
    out.invitePolicy = patch.invitePolicy;
  }
  if (patch.holdLimit !== undefined) {
    const limit = patch.holdLimit;
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > HOLD_LIMIT_MAX) {
      return fail('VALIDATION_ERROR', { fieldErrors: { holdLimit: `1 to ${HOLD_LIMIT_MAX}` } });
    }
    out.holdLimit = limit;
  }
  return out;
}

function parseVisibility(value: unknown): RoomVisibility | null {
  return value === 'public' || value === 'hidden' ? value : null;
}

/** FR-MSG-020 AC-6: an announced directory entry, or null when it is not one. */
function parseAnnouncement(value: unknown): ReceivedAnnouncement | null {
  const entry = asRecord(value);
  const roomId = asString(entry.roomId);
  const name = asString(entry.name);
  const hostNode = asString(entry.hostNode);
  const people = entry.people;
  const joinMode = entry.joinMode;
  if (!roomId || !name || !hostNode || typeof people !== 'number' || !Number.isInteger(people) || people < 0) return null;
  if (name.length > ROOM_NAME_MAX || hasInvalidNameChars(name) || roomId.length > 80) return null;
  if (joinMode !== 'open' && joinMode !== 'approve') return null;
  const request = entry.request === 'pending' || entry.request === 'refused' ? entry.request : undefined;
  return { roomId, name, hostNode, people, joinMode, ...(request ? { request } : {}) };
}

/** FR-MSG-020 AC-5: what tells directory entries apart — the storage PC (in any case) and the room id. */
function directoryKey(entry: Pick<DirectoryEntry, 'roomId' | 'hostNode'>): string {
  return `${entry.hostNode.toLowerCase()}/${entry.roomId}`;
}

function withoutRequest(entry: DirectoryEntry): DirectoryEntry {
  const { request: _request, requestedAt: _requestedAt, ...rest } = entry;
  return rest;
}

/**
 * FR-MSG-004 AC-6/AC-8: what a paster answers for one input gateway delivery. A refusal after the text was
 * written (only the Enter refused) is a write error, never a refusal for a moment — a retry would paste the text twice.
 */
export function pasterAnswer(write: { accepted: boolean; code: unknown; textWritten: boolean }): boolean | { ok: false; code: string } {
  if (write.accepted) return true;
  if (write.textWritten) return false;
  return { ok: false, code: typeof write.code === 'string' && write.code ? write.code : 'PASTE_FAILED' };
}

/**
 * FR-MSG-004 AC-8: every input gateway refusal as its receipt reason — the session closed, the session it means is
 * not certain, or input there is not allowed. Typed against the gateway's code list, so a new code must be placed here.
 */
const GATEWAY_REFUSAL_REASONS: Record<(typeof INPUT_GATEWAY_DENIAL_CODES)[number], string> = {
  INPUT_REJECTED_REPLAY_PENDING: 'INPUT_BUSY',
  TARGET_SESSION_GONE: 'SESSION_GONE',
  STALE_SESSION_ID: 'SESSION_GONE',
  TARGET_NOT_LIVE: 'SESSION_GONE',
  TARGET_NOT_FOUND: 'SESSION_GONE',
  TARGET_MUTATION_IDENTITY_STALE: 'TARGET_UNCERTAIN',
  AMBIGUOUS_TARGET: 'TARGET_UNCERTAIN',
  INPUT_REJECTED_ENTER_POLICY: 'INPUT_REFUSED',
  INVALID_AGENT_STATUS: 'INPUT_REFUSED',
  INVALID_BINDING_LIFECYCLE: 'INPUT_REFUSED',
  CLOSE_CONFIRMATION_REQUIRED: 'INPUT_REFUSED',
  MCP_WHITELIST_EMPTY: 'INPUT_REFUSED',
  MCP_WHITELIST_DENIED: 'INPUT_REFUSED',
  WEBHOOK_RATE_LIMITED: 'INPUT_REFUSED',
  WEBHOOK_PROMPT_TOO_LARGE: 'INPUT_REFUSED',
  WEBHOOK_KEY_REVOKED: 'INPUT_REFUSED',
  WEBHOOK_HEADER_FORBIDDEN: 'INPUT_REFUSED',
  WEBHOOK_KEY_INVALID: 'INPUT_REFUSED',
};

const PASTER_REFUSAL_REASONS: ReadonlyMap<string, string> = new Map([
  ['AGENT_NOT_READY', 'AGENT_NOT_READY'],
  ['PASTE_MULTILINE_UNSUPPORTED', 'MULTILINE_UNSUPPORTED'],
  ...Object.entries(GATEWAY_REFUSAL_REASONS),
]);

/**
 * FR-MSG-004 AC-8: what a paster answers when resolving the target session refused (TARGET_NOT_LIVE, TARGET_NOT_FOUND) —
 * the refusal code, like an input gateway refusal, since nothing was written; null when the target resolved.
 */
export function pasterTargetAnswer(target: Readonly<Record<string, unknown>>): { ok: false; code: string } | null {
  if (target.ok !== false) return null;
  return { ok: false, code: typeof target.code === 'string' && target.code ? target.code : 'PASTE_FAILED' };
}

/** A paster refusal code as a receipt reason; an unknown code, or anything else that is not a write, is a write error. */
function refusalReason(result: unknown): string {
  const code = typeof result === 'object' && result !== null ? (result as { code?: unknown }).code : undefined;
  return (typeof code === 'string' ? PASTER_REFUSAL_REASONS.get(code) : undefined) ?? 'PASTE_FAILED';
}
