// @req FR-MSG-035 AC-1 AC-7 AC-10 FR-MSG-028 AC-8 AC-9
// The one entry point for reading a room file (contract §12). An index room -> file id -> attachment is built from every log
// and outbox at start and grows on append; files-removed messages mark ids removed in their room. It answers the reference
// port of the file store (with its ready flag) and ensureLocal. The fetcher port gets bytes from another PC; wave 4 has none.
import type { BlobReferences, BlobStore } from './blobStore.js';
import type { Attachment, RoomMessage } from './types.js';

export type RoomFileState = 'here' | 'not-here' | 'removed' | 'unavailable';

export interface RoomFileFetcher {
  fetch(roomId: string, id: string): Promise<'here' | 'not-here'>;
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
  /** What this PC can say without asking another one; ensureLocal asks the fetcher when this is not-here. */
  localState(roomId: string, id: string): RoomFileState;
  ensureLocal(roomId: string, id: string): Promise<RoomFileState>;
}

interface RoomIndex {
  files: Map<string, Attachment>;
  removed: Set<string>;
}

export function createRoomFiles(deps: { blobStore: Pick<BlobStore, 'entry' | 'state'>; fetcher?: RoomFileFetcher }): RoomFiles {
  const fetcher = deps.fetcher ?? NULL_FETCHER;
  const rooms = new Map<string, RoomIndex>();
  let ready = false;

  const add = (index: RoomIndex, messages: readonly RoomMessage[]) => {
    for (const message of messages) {
      for (const attachment of message.attachments ?? []) if (!index.files.has(attachment.id)) index.files.set(attachment.id, attachment);
      if (message.system?.event === 'files-removed') for (const id of message.system.files ?? []) index.removed.add(id);
    }
  };
  const roomIndex = (roomId: string): RoomIndex => {
    let index = rooms.get(roomId);
    if (!index) {
      index = { files: new Map(), removed: new Set() };
      rooms.set(roomId, index);
    }
    return index;
  };

  const localState = (roomId: string, id: string): RoomFileState => {
    const index = rooms.get(roomId);
    if (!index?.files.has(id)) return 'unavailable';
    if (index.removed.has(id)) return 'removed';
    if (deps.blobStore.state() === 'unavailable') return 'unavailable';
    return deps.blobStore.entry(id) ? 'here' : 'not-here';
  };

  return {
    indexRoom(roomId, log, outbox) {
      const index: RoomIndex = { files: new Map(), removed: new Set() };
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
    localState,
    async ensureLocal(roomId, id) {
      const local = localState(roomId, id);
      return local === 'not-here' ? fetcher.fetch(roomId, id) : local;
    },
  };
}
