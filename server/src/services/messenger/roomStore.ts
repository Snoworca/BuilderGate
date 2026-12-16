// FR-MSG-002 AC-3 (contract §2): the messenger's files under data/messenger/; @req FR-MSG-030 AC-13: the room logs under <logsDir>/rooms. Writes to one file
// are chained so two saves never interleave; nothing here blocks a thread.
import fs from 'node:fs/promises';
import path from 'node:path';
import { publishStoreAtomically } from '../../utils/atomicStoreWrite.js';
import { MESSENGER_SETTINGS_DEFAULTS, readMessengerSettings, type MessengerSettings } from './messengerSettings.js';
import type { ContactLetter, DirectoryRequest, JoinCard, JoinContacts, JoinMode, Room, RoomMessage } from './types.js';

export const DEFAULT_MESSENGER_DIR = './data/messenger';

export interface Ticket {
  roomId: string;
  roomName: string;
  hostNode: string;
  urls: string[];
  fp: string;
  token: string;
}

/** An invitation still to be sent to `invitee` (FR-MSG-010 AC-4: kept until that PC is on). */
export interface PendingInvite {
  invitee: string;
  invitedBy: string;
  message?: string;
  ticket?: Ticket;
  /** Sent through this member, which knows the invitee (after an approval). */
  via?: string;
  /** M-2: asked while the host was away; the ticket is requested when the host link is up. */
  needsTicket?: boolean;
  /** FR-MSG-020 AC-8: an approved directory join request; the requester joins on receipt, with no second acceptance. */
  autoJoin?: boolean;
  /** FR-MSG-020 AC-8: the host's last sequence number when the request came; later messages read as unread. */
  readSeq?: number;
}

export interface RoomMeta {
  readSeq: number;
  /** The last sequence number applied here. */
  mySeq: number;
  hostOfflineSince?: string;
  /** clientMsgIds already pasted here (bounded). */
  pasted: string[];
  /** FR-MSG-004 AC-7: clientMsgIds whose pastes here ended, pasted or not — never pasted again (bounded; absent in older files). */
  settled?: string[];
  /** Local sessions that got the entrance notice. */
  greeted: string[];
  /**
   * @req FR-MSG-010 AC-6: local session key → the keeping PC's number at which that session came into the room. What is numbered
   * up to it is never pasted into the session. A session without an entry (in the room from its start here, or a file written
   * before this was kept) gets every message.
   */
  sessionJoinSeq?: Record<string, number>;
  /** @req FR-MSG-040 AC-4: local session key → cc messages kept for its next bundle (clientMsgId, when kept here). */
  ccPending?: Record<string, Array<{ id: string; at: string }>>;
  /** @req FR-MSG-040 AC-9: local sessions that take cc at once; kept on this PC only, never sent to the keeping PC. */
  ccImmediate?: string[];
  pendingInvites: PendingInvite[];
  /** This server left, or was removed from, the room. */
  left?: boolean;
  /** FR-MSG-023: left while the storage PC could not be reached; it is told when it can be reached again. */
  leavePending?: boolean;
  /** FR-MSG-002 AC-4: receipts the host did not get (it was off); sent again after a sync. */
  pendingReceipts?: Array<{ seq: number; pasted: string[]; skipped: string[]; skippedReasons?: Record<string, string> }>;
  /** FR-MSG-012 AC-1 (host): times members saw this host unreachable, last 7 days. */
  offlineReports?: Array<{ from: string; to: string }>;
  /** Set on the old host after a transfer, for members that still sync here. */
  movedTo?: { host: string; tickets: Record<string, Ticket> };
  /** FR-MSG-020 AC-12 (host): the directory entry last announced for this room; absent when none is out. */
  announced?: string;
  /**
   * FR-MSG-020 AC-9 (host): people removed from the room, refused a directory join and not announced it until invited
   * again. Kept here, not in the room members see; a move hands it to the new storage PC.
   */
  refused?: string[];
  /** FR-MSG-020 AC-16 (host): requesters whose directory join request was refused, until they ask again. */
  refusedRequests?: string[];
  /** FR-MSG-020 AC-14: joined from the directory, the person-only notice not closed yet. */
  joinNotice?: boolean;
  /** FR-MSG-018 (newcomer): the join contacts dialog's answer and each participant's progress; absent for a room joined before it. */
  joinContacts?: JoinContacts;
  /** FR-MSG-018 (host): letters between newcomers and participants, waiting for their recipient's sync. */
  contactMail?: ContactLetter[];
  /** FR-MSG-018 AC-3 (participant): newcomers waiting for my acceptance card in this room. */
  joinCards?: JoinCard[];
  /** FR-MSG-018 AC-11 (participant): newcomers I accepted while my receiving was off; answered with a code once it is on. */
  contactLanOff?: string[];
  /** FR-MSG-018 AC-3, AC-6: answers the storage PC could not take yet (it was off); sent again when it is reachable. */
  contactOutbox?: AnswerLetter[];
  /**
   * FR-MSG-017 AC-4, after a rebuild from the log. On the host: members whose own sessions are taken
   * from their first sync. On a member: [host] until the first room from the host, whose sessions of
   * this PC are then marked greeted (they were greeted before the rebuild).
   */
  rebuiltFrom?: string[];
}

/** FR-MSG-018: a participant's answer to a newcomer, for the storage PC to pass on; a kept acceptance gets a new code (`freshCode`). */
export type AnswerLetter = { kind: 'answer'; to: string; answer: 'accepted' | 'declined' | 'lan-off'; code?: string; freshCode?: true };

export interface RoomRecord {
  room: Room;
  meta: RoomMeta;
}

/** FR-MSG-020 AC-8, AC-14: how a room joined from the directory starts here. */
export interface JoinedRoomOptions {
  /** Messages after this time read as unread; by default the whole log reads as read. */
  readAfter?: string;
  /** Messages after this host sequence number read as unread; wins over `readAfter`, which depends on this server's clock. */
  readSeq?: number;
  /** Show the person-only notice until it is closed. */
  joinNotice?: boolean;
  /** FR-MSG-018 AC-1: the join contacts dialog was answered before the join request: add the participants, or join without. */
  contacts?: 'add' | 'skip';
}

export interface Invite {
  id: string;
  room: { id: string; name: string; hostNode: string; people: string[]; sessions: string[] };
  invitedBy: string;
  message?: string;
  at: string;
  ticket?: Ticket;
  /** M-3: declined while the host was away; sent when a link to the host exists, then removed. */
  declined?: boolean;
  /**
   * Accepted, waiting for the link to the host to join. FR-MSG-020 AC-8, AC-14: an approved directory request also keeps
   * where its unread messages start (`readSeq`, else `readAfter`) and its person-only notice, so the retry keeps them.
   */
  accepting?: { sessions: string[]; personOnly: boolean; enter?: boolean } & JoinedRoomOptions;
}

export interface Approval {
  id: string;
  roomId: string;
  invitee: string;
  invitedBy: string;
  message?: string;
  at: string;
  /** On the creator's server: a copy of an approval the host keeps (FR-MSG-009 AC-3). */
  remote?: boolean;
  /** On the host: whether the creator's server has the card (false while it is off). */
  notified?: boolean;
  /**
   * FR-MSG-020 AC-8 (host): the room's last sequence number when the approval was asked. The host's own count, so the
   * requester's unread count does not depend on its wall clock. Absent in older files.
   */
  seq?: number;
}

/** FR-MSG-002 AC-4: per sequence number. `nodes`/`sessions` are kept on the host only. */
export interface ReceiptEntry {
  targets: number;
  delivered: number;
  pasted: number;
  skipped?: number;
  /** Count per reason (NO_AGENT, PASTE_FAILED). */
  skippedReasons?: Record<string, number>;
  nodes?: string[];
  sessions?: string[];
  /** Host only: session id → why it was not pasted. */
  skippedBy?: Record<string, string>;
}

/** FR-MSG-020 AC-6, AC-19: a public room a contact's storage PC announced, as kept here. */
export interface DirectoryEntry {
  roomId: string;
  name: string;
  hostNode: string;
  people: number;
  joinMode: JoinMode;
  /** When it was announced or last changed here (AC-17). */
  announcedAt: string;
  /** The user opened the messenger window since it was announced (AC-20). */
  seen: boolean;
  /** This server's directory join request, as the storage PC last told (AC-15, AC-16). */
  request?: DirectoryRequest;
  /** When this server asked to join; messages after it count as unread once approved (AC-8). */
  requestedAt?: string;
}

/** FR-MSG-020 AC-19: a directory.json entry with the fields this server reads; anything else is a damaged entry. */
function isStoredDirectoryEntry(value: unknown): value is DirectoryEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.roomId === 'string' && entry.roomId !== '' && typeof entry.hostNode === 'string' && entry.hostNode !== ''
    && typeof entry.name === 'string' && typeof entry.people === 'number' && (entry.joinMode === 'open' || entry.joinMode === 'approve');
}

export interface MessengerState {
  rooms: RoomRecord[];
  invites: Invite[];
  approvals: Approval[];
}

export interface RoomStore {
  /** @req FR-MSG-030 AC-15: settingsUnreadable when settings.json exists and neither it nor its .bak can be read. */
  load(): Promise<MessengerState & { settings: MessengerSettings; settingsUnreadable: boolean }>;
  saveState(state: MessengerState): Promise<void>;
  /** @req FR-MSG-026 AC-3: the whole file, written by RoomService.patchSettings only. */
  saveSettings(settings: MessengerSettings): Promise<void>;
  readLog(roomId: string): Promise<RoomMessage[]>;
  appendLog(roomId: string, messages: RoomMessage[]): Promise<void>;
  writeLog(roomId: string, messages: RoomMessage[]): Promise<void>;
  readOutbox(roomId: string): Promise<RoomMessage[]>;
  writeOutbox(roomId: string, messages: RoomMessage[]): Promise<void>;
  readReceipts(roomId: string): Promise<Record<string, ReceiptEntry>>;
  writeReceipts(roomId: string, receipts: Record<string, ReceiptEntry>): Promise<void>;
  /** FR-MSG-020 AC-19: the received public-room directory (directory.json). */
  readDirectory(): Promise<DirectoryEntry[]>;
  writeDirectory(entries: DirectoryEntry[]): Promise<void>;
  /** FR-MSG-017 AC-4: ids of the rooms that have a log, whether or not rooms.json lists them. */
  listLogRooms(): Promise<string[]>;
  /** @req FR-MSG-030 AC-13: logs, outboxes and receipts live under <logsRoot>/rooms from now on. */
  setLogsRoot(dir: string): void;
  /** @req FR-MSG-030 AC-4: a room-file write that starts now waits on its room chain until openLogs(). */
  closeLogs(): void;
  openLogs(): void;
  /** Resolves when every room-file write that was running has settled. */
  logsSettled(): Promise<void>;
}

const ROOM_ID = /^rm_[A-Za-z0-9]{1,64}$/;

function checkRoomId(roomId: string): void {
  if (!ROOM_ID.test(roomId)) throw new Error(`ROOM_ID_INVALID: ${roomId}`);
}

/**
 * @req FR-MSG-030 AC-4: the gate of a move. While closed, a room-file write waits for it; writes already past it are
 * counted so the move can wait for them. No lock: the gate promise is replaced by reference.
 */
function createLogsGate() {
  let gate: { opened: Promise<void>; open: () => void } | null = null;
  const running = new Set<Promise<unknown>>();
  return {
    close() {
      if (gate) return;
      let open!: () => void;
      const opened = new Promise<void>((resolve) => { open = resolve; });
      gate = { opened, open };
    },
    open() {
      const current = gate;
      gate = null;
      current?.open();
    },
    async pass<T>(work: () => Promise<T>): Promise<T> {
      while (gate) await gate.opened;
      const run = work();
      running.add(run);
      try {
        return await run;
      } finally {
        running.delete(run);
      }
    },
    async settled() {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
  };
}

export function createFileRoomStore(dir: string = DEFAULT_MESSENGER_DIR, options: { logsRoot?: string } = {}): RoomStore {
  const root = path.resolve(dir);
  // @req FR-MSG-030 AC-13: the conversation directory; rooms.json and the other state files stay in root.
  let logsRoot = path.resolve(options.logsRoot ?? dir);
  const logsGate = createLogsGate();
  const chains = new Map<string, Promise<unknown>>();
  const unreadable = new Set<string>();
  /** @req FR-MSG-030 AC-15: state files that existed and could be read neither from themselves nor from their .bak. */
  const lostFiles = new Set<string>();
  const serial = <T>(file: string, work: () => Promise<T>): Promise<T> => {
    const next = (chains.get(file) ?? Promise.resolve()).then(work, work);
    chains.set(file, next.catch(() => undefined));
    return next;
  };
  const roomName = (roomId: string, suffix: string) => {
    checkRoomId(roomId);
    return `${roomId}${suffix}`;
  };
  const roomFile = (roomId: string, suffix: string) => path.join(logsRoot, 'rooms', roomName(roomId, suffix));
  /** A write of one room file, on that file's chain, behind the gate of a move; the path is taken after the gate. */
  const roomWrite = (roomId: string, suffix: string, work: (file: string) => Promise<void>) => {
    const name = roomName(roomId, suffix);
    return serial(`room:${name}`, () => logsGate.pass(() => work(path.join(logsRoot, 'rooms', name))));
  };
  const readJson = async <T>(file: string, fallback: T): Promise<T> => {
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text === null) return fallback;
    try {
      return JSON.parse(text) as T;
    } catch {
      console.warn(`[Messenger] Ignoring unreadable ${path.basename(file)}`);
      return fallback;
    }
  };
  /**
   * @req FR-MSG-030 AC-15: a file kept aside as unreadable stays lost at a later start while neither the file nor its .bak
   * was written since, so a restart never takes the defaults for it.
   */
  const keptAsUnreadable = async (file: string): Promise<boolean> => {
    const prefix = `${path.basename(file)}.corrupt-`;
    const names = await fs.readdir(path.dirname(file)).catch(() => [] as string[]);
    return names.some((name) => name.startsWith(prefix));
  };
  /** FR-MSG-017 AC-3: an unreadable state file is kept as <name>.corrupt-<time> and the .bak is read instead. */
  const readState = async <T>(file: string, fallback: T): Promise<T> => {
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text !== null) {
      try {
        const value = JSON.parse(text) as T;
        // @req FR-MSG-030 AC-15 AC-16: a file repaired on disk is readable again, so trying again can succeed.
        unreadable.delete(file);
        lostFiles.delete(file);
        return value;
      } catch {
        unreadable.add(file);
        const kept = `${file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`;
        await serial(file, () => fs.rename(file, kept)).catch(() => undefined);
        console.warn(`[Messenger] ${path.basename(file)} was unreadable; kept it as ${path.basename(kept)} and reading ${path.basename(file)}.bak`);
      }
    }
    const backup = await fs.readFile(`${file}.bak`, 'utf8').catch(() => null);
    if (backup === null) {
      if (text !== null || await keptAsUnreadable(file)) lostFiles.add(file);
      return fallback;
    }
    try {
      const value = JSON.parse(backup) as T;
      // @req FR-MSG-030 AC-15 AC-16: the .bak was read, so the state is not lost any more.
      lostFiles.delete(file);
      if (text !== null) console.warn(`[Messenger] Restored ${path.basename(file)} from ${path.basename(file)}.bak`);
      return value;
    } catch {
      console.warn(`[Messenger] ${path.basename(file)}.bak is unreadable too; starting ${path.basename(file)} empty`);
      if (text !== null || await keptAsUnreadable(file)) lostFiles.add(file);
      return fallback;
    }
  };
  const readLines = async (file: string): Promise<RoomMessage[]> => {
    // FR-MSG-017 AC-5: a power failure can leave NUL bytes where an append was going.
    const text = (await fs.readFile(file, 'utf8').catch(() => '')).replace(/\0+/g, '');
    const messages: RoomMessage[] = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line) as RoomMessage);
      } catch {
        console.warn(`[Messenger] Skipping a broken line in ${path.basename(file)}`);
      }
    }
    return messages;
  };
  const toLines = (messages: RoomMessage[]) => messages.map((message) => `${JSON.stringify(message)}\n`).join('');
  const publish = (file: string, contents: string) => serial(file, () => publishStoreAtomically(file, contents, { writeBackup: false, ensureDirectory: true }));
  const publishRoom = (roomId: string, suffix: string, contents: string) =>
    roomWrite(roomId, suffix, (file) => publishStoreAtomically(file, contents, { writeBackup: false, ensureDirectory: true }));
  /**
   * FR-MSG-017 AC-2: the three state files keep the previous save as .bak — except right after a
   * load found the file unreadable: if moving it aside failed (Windows refuses a rename of an open
   * file), backing it up would replace the good .bak with the broken bytes.
   */
  const publishState = (file: string, contents: string) => serial(file, async () => {
    const writeBackup = !unreadable.has(file);
    await publishStoreAtomically(file, contents, { writeBackup, ensureDirectory: true });
    unreadable.delete(file);
    lostFiles.delete(file);
  });

  return {
    async load() {
      const state = await readState<Partial<MessengerState>>(path.join(root, 'rooms.json'), {});
      const invites = await readState<Partial<MessengerState>>(path.join(root, 'invites.json'), {});
      // @req FR-MSG-026 AC-1 AC-8 FR-MSG-017 AC-6: every key, from the file or its .bak, read by the settings owner.
      const settingsFile = path.join(root, 'settings.json');
      const settings = await readState<unknown>(settingsFile, {});
      return {
        rooms: Array.isArray(state.rooms) ? state.rooms : [],
        invites: Array.isArray(invites.invites) ? invites.invites : [],
        approvals: Array.isArray(invites.approvals) ? invites.approvals : [],
        settings: readMessengerSettings(settings),
        settingsUnreadable: lostFiles.has(settingsFile),
      };
    },
    async saveState(state) {
      await Promise.all([
        publishState(path.join(root, 'rooms.json'), JSON.stringify({ rooms: state.rooms }, null, 2)),
        publishState(path.join(root, 'invites.json'), JSON.stringify({ invites: state.invites, approvals: state.approvals }, null, 2)),
      ]);
    },
    saveSettings: (settings) => publishState(path.join(root, 'settings.json'), JSON.stringify(settings, null, 2)),
    readLog: async (roomId) => readLines(roomFile(roomId, '.jsonl')),
    appendLog: async (roomId, messages) => roomWrite(roomId, '.jsonl', async (file) => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.appendFile(file, toLines(messages), 'utf8');
    }),
    writeLog: async (roomId, messages) => publishRoom(roomId, '.jsonl', toLines(messages)),
    readOutbox: async (roomId) => readLines(roomFile(roomId, '.outbox.jsonl')),
    writeOutbox: async (roomId, messages) => {
      if (messages.length > 0) return publishRoom(roomId, '.outbox.jsonl', toLines(messages));
      await roomWrite(roomId, '.outbox.jsonl', (file) => fs.rm(file, { force: true }));
    },
    readReceipts: async (roomId) => readJson<Record<string, ReceiptEntry>>(roomFile(roomId, '.receipts.json'), {}),
    writeReceipts: async (roomId, receipts) => publishRoom(roomId, '.receipts.json', JSON.stringify(receipts)),
    readDirectory: async () => {
      const stored = await readJson<{ entries?: unknown }>(path.join(root, 'directory.json'), {});
      // A damaged entry (no room id or storage PC) is dropped here: every directory lookup reads those fields as strings.
      return Array.isArray(stored.entries) ? stored.entries.filter(isStoredDirectoryEntry) : [];
    },
    writeDirectory: (entries) => publish(path.join(root, 'directory.json'), JSON.stringify({ entries }, null, 2)),
    listLogRooms: async () => {
      const names = await fs.readdir(path.join(logsRoot, 'rooms')).catch(() => [] as string[]);
      return names.filter((name) => name.endsWith('.jsonl') && !name.endsWith('.outbox.jsonl'))
        .map((name) => name.slice(0, -'.jsonl'.length))
        .filter((roomId) => ROOM_ID.test(roomId))
        .sort();
    },
    setLogsRoot: (next) => { logsRoot = path.resolve(next); },
    closeLogs: () => logsGate.close(),
    openLogs: () => logsGate.open(),
    logsSettled: () => logsGate.settled(),
  };
}

/** For tests: the same contract, kept in memory (values are copied in and out). */
export function createMemoryRoomStore(): RoomStore {
  const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  let state: MessengerState = { rooms: [], invites: [], approvals: [] };
  let settings: MessengerSettings = MESSENGER_SETTINGS_DEFAULTS;
  const logs = new Map<string, RoomMessage[]>();
  const outboxes = new Map<string, RoomMessage[]>();
  const receipts = new Map<string, Record<string, ReceiptEntry>>();
  let directory: DirectoryEntry[] = [];
  const logsGate = createLogsGate();
  return {
    load: async () => ({ ...copy(state), settings: readMessengerSettings(copy(settings)), settingsUnreadable: false }),
    saveState: async (next) => { state = copy(next); },
    saveSettings: async (next) => { settings = copy(next); },
    readLog: async (roomId) => copy(logs.get(roomId) ?? []),
    appendLog: async (roomId, messages) => {
      checkRoomId(roomId);
      const added = copy(messages);
      await logsGate.pass(async () => { logs.set(roomId, [...(logs.get(roomId) ?? []), ...added]); });
    },
    writeLog: (roomId, messages) => logsGate.pass(async () => { logs.set(roomId, copy(messages)); }),
    readOutbox: async (roomId) => copy(outboxes.get(roomId) ?? []),
    writeOutbox: (roomId, messages) => logsGate.pass(async () => { outboxes.set(roomId, copy(messages)); }),
    readReceipts: async (roomId) => copy(receipts.get(roomId) ?? {}),
    writeReceipts: (roomId, value) => logsGate.pass(async () => { receipts.set(roomId, copy(value)); }),
    readDirectory: async () => copy(directory),
    writeDirectory: async (entries) => { directory = copy(entries); },
    listLogRooms: async () => [...logs.keys()].sort(),
    setLogsRoot: () => undefined,
    closeLogs: () => logsGate.close(),
    openLogs: () => logsGate.open(),
    logsSettled: () => logsGate.settled(),
  };
}
