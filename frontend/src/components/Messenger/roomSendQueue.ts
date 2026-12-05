// The web client's send queue (FR-MSG-025): a submitted message is a pending row at once, the rows of one room go out
// one after another in the order typed, and a failed one stays as a row that can be sent again or removed.
// Pure: the request, the id maker and the clock are injected.
// @req FR-MSG-025
import type { PendingRow, SendFailure } from './messengerTypes.ts';

export interface RoomSendQueueOptions<R> {
  send: (roomId: string, text: string, clientMsgId: string) => Promise<R>;
  makeId: () => string;
  /** Called after the rows of `roomId` changed. */
  onChange: (roomId: string) => void;
  now?: () => Date;
}

export interface RoomSendQueue<R> {
  /** Adds the pending row synchronously, then sends it after the room's earlier rows; resolves to the answer, or null on failure. */
  submit(roomId: string, text: string): Promise<R | null>;
  /** Sends a failed row again with its clientMsgId and text; null when there is no such failed row or it fails again. */
  retry(roomId: string, clientMsgId: string): Promise<R | null>;
  remove(roomId: string, clientMsgId: string): void;
  /** Drops the rows whose message the room now holds (stored or in the outbox). */
  forget(roomId: string, stored: ReadonlySet<string>): void;
  /** The same array until the room's rows change. */
  rows(roomId: string): readonly PendingRow[];
}

const NO_ROWS: readonly PendingRow[] = Object.freeze([]);
const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** @req FR-MSG-024 AC-7: an id the server accepts (cm_ and 20 letters or digits). */
export function newClientMsgId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return `cm_${Array.from(bytes, (byte) => ID_CHARS[byte % ID_CHARS.length]).join('')}`;
}

function sendFailure(code: unknown, message: string): SendFailure {
  return { ...(typeof code === 'string' ? { code } : {}), message };
}

function failureOf(reason: unknown): SendFailure {
  return sendFailure((reason as { code?: unknown } | null)?.code, reason instanceof Error ? reason.message : '');
}

function refusal(answer: unknown): SendFailure | null {
  const record = answer as { ok?: unknown; code?: unknown } | null;
  if (record === null || typeof record !== 'object' || record.ok !== false) return null;
  return sendFailure(record.code, '');
}

export function createRoomSendQueue<R>(options: RoomSendQueueOptions<R>): RoomSendQueue<R> {
  const now = options.now ?? (() => new Date());
  // Each room's rows are replaced by reference, never changed in place, so a reader keeps a consistent snapshot.
  const rowsByRoom = new Map<string, readonly PendingRow[]>();
  // @req FR-MSG-025 AC-3: one promise chain per room; other rooms never wait on it.
  const chains = new Map<string, Promise<unknown>>();

  const rows = (roomId: string) => rowsByRoom.get(roomId) ?? NO_ROWS;
  const setRows = (roomId: string, next: readonly PendingRow[]) => {
    if (next.length === 0) rowsByRoom.delete(roomId);
    else rowsByRoom.set(roomId, next);
    options.onChange(roomId);
  };
  const update = (roomId: string, clientMsgId: string, change: (row: PendingRow) => PendingRow) => {
    setRows(roomId, rows(roomId).map((row) => (row.clientMsgId === clientMsgId ? change(row) : row)));
  };

  // @req FR-MSG-025 AC-7: a failure only marks its own row; the chain goes on with the next one.
  const attempt = async (roomId: string, row: PendingRow): Promise<R | null> => {
    let failure: SendFailure | null;
    let answer: R | null = null;
    try {
      answer = await options.send(roomId, row.text, row.clientMsgId);
      failure = refusal(answer);
    } catch (reason) {
      failure = failureOf(reason);
    }
    if (failure === null) return answer;
    update(roomId, row.clientMsgId, (current) => ({ ...current, state: 'failed', failure: failure! }));
    return null;
  };

  const enqueue = (roomId: string, row: PendingRow): Promise<R | null> => {
    const run = (chains.get(roomId) ?? Promise.resolve()).then(() => attempt(roomId, row));
    chains.set(roomId, run);
    return run;
  };

  return {
    submit(roomId, text) {
      const row: PendingRow = { clientMsgId: options.makeId(), text, at: now().toISOString(), state: 'sending' };
      setRows(roomId, [...rows(roomId), row]);
      return enqueue(roomId, row);
    },
    retry(roomId, clientMsgId) {
      const row = rows(roomId).find((candidate) => candidate.clientMsgId === clientMsgId && candidate.state === 'failed');
      if (row === undefined) return Promise.resolve(null);
      const again: PendingRow = { clientMsgId: row.clientMsgId, text: row.text, at: row.at, state: 'sending' };
      update(roomId, clientMsgId, () => again);
      return enqueue(roomId, again);
    },
    remove(roomId, clientMsgId) {
      setRows(roomId, rows(roomId).filter((row) => row.clientMsgId !== clientMsgId));
    },
    forget(roomId, stored) {
      const current = rows(roomId);
      const kept = current.filter((row) => !stored.has(row.clientMsgId));
      if (kept.length !== current.length) setRows(roomId, kept);
    },
    rows,
  };
}
