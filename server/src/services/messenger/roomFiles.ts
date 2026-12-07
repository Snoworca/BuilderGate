// @req FR-MSG-035 AC-1 AC-7 AC-10 FR-MSG-028 AC-8 AC-9
// The one entry point for reading a room file (contract §12). An index room -> file id -> attachment is built from every log
// and outbox at start and grows on append; files-removed messages mark ids removed in their room. It answers the reference
// port of the file store (with its ready flag) and ensureLocal. The fetcher port gets bytes from another PC (wave 5: fetchFile).
import type { BlobReferences, BlobStore } from './blobStore.js';
import type { Attachment, RoomMessage } from './types.js';

/** @req IR-MSG-001 AC-6: too-large is a file above this PC's maxFileBytes that is not here; it is not fetched. */
export type RoomFileState = 'here' | 'not-here' | 'removed' | 'unavailable' | 'too-large';
/** @req FR-MSG-036 AC-5: what the room view shows; remote is a file on another PC that a fetch has not missed yet. */
export type RoomFileView = RoomFileState | 'remote';

/** @req IR-MSG-001 AC-5 AC-9: what a fetch left, with the code a read is refused with when the fetch itself failed. */
export interface RoomFileFetched {
  state: RoomFileState;
  refusal?: string;
}

export interface RoomFileFetcher {
  fetch(roomId: string, id: string): Promise<RoomFileState | RoomFileFetched>;
}

/** @req FR-MSG-035 AC-10 C-026: until a server-to-server path exists, a file that is not here stays not-here. */
export const NULL_FETCHER: RoomFileFetcher = { fetch: async () => 'not-here' };

export interface RoomFiles extends BlobReferences {
  /** Replaces what the index knows of a room with its log and outbox. */
  indexRoom(roomId: string, log: readonly RoomMessage[], outbox: readonly RoomMessage[]): void;
  append(roomId: string, messages: readonly RoomMessage[]): void;
  /** Every log and outbox is indexed without a read error. */
  markReady(): void;
  attachment(roomId: string, id: string): Attachment | undefined;
  removedIn(roomId: string, id: string): boolean;
  roomsReferring(id: string): string[];
  /** Every file id of a room's index. */
  ids(roomId: string): string[];
  /** The node of the first message that carried the id: the uploader (D-083). */
  uploader(roomId: string, id: string): string | undefined;
  /** What this PC can say without asking another one; ensureLocal asks the fetcher when this is not-here. */
  localState(roomId: string, id: string): RoomFileState;
  ensureLocal(roomId: string, id: string): Promise<RoomFileState>;
  /** @req IR-MSG-001 AC-5 AC-9: ensureLocal with the code of a failed fetch, so a read is refused for what happened. */
  ensure(roomId: string, id: string): Promise<RoomFileFetched>;
  /** @req FR-MSG-036 AC-5: localState for the room view, where not-here reads remote until a fetch found the file on no PC. */
  viewState(roomId: string, id: string): RoomFileView;
}

interface RoomIndex {
  files: Map<string, Attachment>;
  uploaders: Map<string, string>;
  removed: Set<string>;
  /** Ids the last fetch found on no PC. */
  missed: Set<string>;
}

const emptyIndex = (): RoomIndex => ({ files: new Map(), uploaders: new Map(), removed: new Set(), missed: new Set() });

export function createRoomFiles(deps: {
  blobStore: Pick<BlobStore, 'entry' | 'state'>;
  fetcher?: RoomFileFetcher;
  /** @req IR-MSG-001 AC-6: read at each call, so a settings change applies to the next request. */
  maxFileBytes?: () => number;
}): RoomFiles {
  const fetcher = deps.fetcher ?? NULL_FETCHER;
  const maxFileBytes = deps.maxFileBytes ?? (() => Number.POSITIVE_INFINITY);
  const rooms = new Map<string, RoomIndex>();
  let ready = false;

  const add = (index: RoomIndex, messages: readonly RoomMessage[]) => {
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) {
        if (index.files.has(attachment.id)) continue;
        index.files.set(attachment.id, attachment);
        index.uploaders.set(attachment.id, message.from.node);
      }
      if (message.system?.event === 'files-removed') for (const id of message.system.files ?? []) index.removed.add(id);
    }
  };
  const roomIndex = (roomId: string): RoomIndex => {
    let index = rooms.get(roomId);
    if (!index) {
      index = emptyIndex();
      rooms.set(roomId, index);
    }
    return index;
  };

  const localState = (roomId: string, id: string): RoomFileState => {
    const attachment = rooms.get(roomId)?.files.get(id);
    if (!attachment) return 'unavailable';
    if (rooms.get(roomId)!.removed.has(id)) return 'removed';
    if (deps.blobStore.state() === 'unavailable') return 'unavailable';
    if (deps.blobStore.entry(id)) return 'here';
    return attachment.size > maxFileBytes() ? 'too-large' : 'not-here';
  };

  const ensure = async (roomId: string, id: string): Promise<RoomFileFetched> => {
    const local = localState(roomId, id);
    if (local !== 'not-here') return { state: local };
    const answer = await fetcher.fetch(roomId, id);
    const fetched = typeof answer === 'string' ? { state: answer } : answer;
    const missed = rooms.get(roomId)?.missed;
    if (fetched.state === 'not-here' || fetched.state === 'removed') missed?.add(id);
    else if (fetched.state === 'here') missed?.delete(id);
    return fetched;
  };

  return {
    indexRoom(roomId, log, outbox) {
      const index = emptyIndex();
      add(index, log);
      add(index, outbox);
      rooms.set(roomId, index);
    },
    append(roomId, messages) {
      add(roomIndex(roomId), messages);
    },
    markReady() {
      ready = true;
    },
    ready: () => ready,
    isReferenced: (id) => [...rooms.values()].some((index) => index.files.has(id)),
    attachment: (roomId, id) => rooms.get(roomId)?.files.get(id),
    removedIn: (roomId, id) => rooms.get(roomId)?.removed.has(id) === true,
    roomsReferring: (id) => [...rooms].filter(([, index]) => index.files.has(id)).map(([roomId]) => roomId),
    ids: (roomId) => [...(rooms.get(roomId)?.files.keys() ?? [])],
    uploader: (roomId, id) => rooms.get(roomId)?.uploaders.get(id),
    localState,
    ensureLocal: async (roomId, id) => (await ensure(roomId, id)).state,
    ensure,
    viewState(roomId, id) {
      const local = localState(roomId, id);
      if (local !== 'not-here') return local;
      return rooms.get(roomId)?.missed.has(id) ? 'not-here' : 'remote';
    },
  };
}
