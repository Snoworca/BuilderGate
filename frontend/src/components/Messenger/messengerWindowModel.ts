// The messenger window's small decisions as values: when the open room is gone, which room opens
// on its own, how a burst of broadcasts merges, which Enter is an IME one, the tab dot, the LAN port.
// @req FR-MSG-013 FR-MSG-014 FR-MSG-020
import { messengerLayout, sortRooms } from './messengerModel.ts';
import type { DirectoryEntry, LanStatus, RoomVisibility } from './messengerTypes.ts';
import { formatMcpControlListInput, MCP_ANY_ADDRESS, parseMcpControlListInput } from '../McpControlManager/mcpControlDialogModel.ts';
import { clampDialogRect } from '../dialog/dialogGeometry.ts';
import type { DialogRect, DialogSize } from '../dialog/types.ts';

/** The open room left the list (I left, or was removed). Unknown while the list has not loaded. */
/**
 * The name of the open room when it vanished from the list without my leaving it (I was removed or
 * the room ended), so the window can say why it closed; null otherwise.
 */
export function removedRoomNotice(
  previousRooms: Array<{ id: string; name: string }>,
  roomIds: string[] | null,
  openRoomId: string | null,
  leftByMe: boolean,
): string | null {
  if (leftByMe || !openRoomGone(roomIds, openRoomId)) return null;
  return previousRooms.find((room) => room.id === openRoomId)?.name ?? null;
}

export function openRoomGone(roomIds: string[] | null, openRoomId: string | null): boolean {
  return roomIds !== null && openRoomId !== null && !roomIds.includes(openRoomId);
}

/**
 * The room the split layout opens by itself: the newest, once the width is measured and only
 * when nothing is open. A guessed width would open a room on a window that shows one pane.
 */
export function autoOpenRoomId(
  width: number | null,
  isMobile: boolean,
  openRoomId: string | null,
  rooms: Array<{ id: string; lastAt: string }>,
): string | null {
  if (width === null || openRoomId !== null) return null;
  if (messengerLayout(width, isMobile) !== 'split') return null;
  return sortRooms(rooms)[0]?.id ?? null;
}

/**
 * The room a burst of `messenger:changed` broadcasts names. `null` is "no broadcast yet";
 * `undefined` is "anything may have changed".
 */
export function mergeChangedRoom(pending: string | undefined | null, roomId: string | undefined): string | undefined {
  if (pending === null) return roomId;
  return pending === roomId ? roomId : undefined;
}

/** Chrome marks a composing Enter with isComposing; Safari ends a Hangul composition with keyCode 229. */
export function isImeEnter(event: { isComposing: boolean; keyCode: number }): boolean {
  return event.isComposing || event.keyCode === 229;
}

/** What the room dot on a tab or grid tile says, or null for a session in no room. */
export function roomDotLabelInput(sessionRooms: Record<string, string[]> | undefined, sessionKey: string | undefined): { count: number; rooms: string } | null {
  if (!sessionRooms || sessionKey === undefined) return null;
  const rooms = sessionRooms[sessionKey] ?? [];
  return rooms.length === 0 ? null : { count: rooms.length, rooms: rooms.join(', ') };
}

/** The LAN port field: empty keeps the current port. */
export function parseLanPort(text: string): { ok: true; port: number | undefined } | { ok: false } {
  const value = text.trim();
  if (value === '') return { ok: true, port: undefined };
  if (!/^\d{1,5}$/.test(value)) return { ok: false };
  const port = Number(value);
  return port >= 1 && port <= 65535 ? { ok: true, port } : { ok: false };
}

export type LanProtocol = 'http' | 'https';
export type LanWarning = 'plainHttp' | 'anyAddress';

/** FR-MSG-014 AC-5: what the company-network settings warn about, in the order they show. */
export function lanWarnings(draft: { protocol: LanProtocol; allowListText: string }): LanWarning[] {
  const warnings: LanWarning[] = [];
  if (draft.protocol === 'http') warnings.push('plainHttp');
  if (parseMcpControlListInput(draft.allowListText).includes(MCP_ANY_ADDRESS)) warnings.push('anyAddress');
  return warnings;
}

/** FR-MSG-014 AC-4: the allow list as the textarea shows it, one entry per line. */
export function lanAllowListText(allowList: readonly string[]): string {
  return formatMcpControlListInput([...allowList]);
}

/** FR-MSG-014 AC-3/AC-4: the protocol and list that differ from the saved ones, or null when nothing does. */
export function lanSettingsChanges(
  saved: { protocol: LanProtocol; allowList: readonly string[] },
  protocol: LanProtocol,
  allowListText: string,
): { protocol?: LanProtocol; allowList?: string[] } | null {
  const allowList = parseMcpControlListInput(allowListText);
  const listChanged = allowList.length !== saved.allowList.length || allowList.some((entry, index) => entry !== saved.allowList[index]);
  const changes = {
    ...(protocol === saved.protocol ? {} : { protocol }),
    ...(listChanged ? { allowList } : {}),
  };
  return Object.keys(changes).length === 0 ? null : changes;
}

/**
 * FR-MSG-014 AC-3/AC-4: the PATCH /lan body. The on/off switch and the port send only themselves, so
 * an unapplied (or invalid) protocol or list never blocks turning receiving off; Apply settings sends both.
 */
export function lanPatchBody(input: {
  receiving: boolean;
  port: number | undefined;
  changes: { protocol?: LanProtocol; allowList?: string[] } | null;
  withSettings: boolean;
}): { receiving: boolean; port?: number; protocol?: LanProtocol; allowList?: string[] } {
  return {
    receiving: input.receiving,
    ...(input.port === undefined ? {} : { port: input.port }),
    ...(input.withSettings && input.changes !== null ? input.changes : {}),
  };
}

/**
 * FR-MSG-014 AC-6: company-network receiving is open, turned on but not open (the server names the
 * cause and keeps trying), or off.
 */
export function lanMode(lan: { receiving: boolean; error?: string }): 'receiving' | 'failing' | 'off' {
  if (lan.receiving) return 'receiving';
  return lan.error === undefined ? 'off' : 'failing';
}

/**
 * FR-MSG-014 AC-9: the firewall note under an open listener. Receiving that is on by default (nothing
 * saved yet) says Windows may ask to allow it; a listener that is not open gives the firewall nothing to ask.
 */
export function lanFirewallNoteKey(lan: LanStatus): 'messenger.lan.defaultOnFirewall' | 'messenger.lan.firewallHint' | null {
  if (!lan.receiving) return null;
  return lan.receivingByDefault === true ? 'messenger.lan.defaultOnFirewall' : 'messenger.lan.firewallHint';
}

/** FR-MSG-014 AC-8: the port the port-purpose line names, or null while it is unknown (the line is hidden). */
export function knownLanPort(lan: LanStatus): string | null {
  return lan.port === undefined ? null : String(lan.port);
}

/** How the contacts dialog shows an action: busy and cleared messages, then a change or a failure. */
export interface DialogActionUi {
  begin(): void;
  changed(): void;
  failed(reason: unknown): void;
  end(): void;
}

/**
 * Runs a dialog action. The action calls `begin` once it goes ahead (an action that does not is begun
 * when it settles); one that answers false -- a declined confirmation -- leaves the dialog as it was:
 * no message cleared, no change reported (FR-MSG-014 AC-1, R2-FND-004).
 */
export async function runDialogAction(action: (begin: () => void) => Promise<boolean | void>, ui: DialogActionUi): Promise<void> {
  let begun = false;
  const begin = () => {
    if (begun) return;
    begun = true;
    ui.begin();
  };
  try {
    if (await action(begin) === false) return;
    begin();
    ui.changed();
  } catch (reason) {
    begin();
    ui.failed(reason);
  } finally {
    if (begun) ui.end();
  }
}

/** D3: my connection code is shown only while company-network connections are accepted. */
export function visibleConnectionCode(code: string | null, receiving: boolean): string | null {
  return receiving ? code : null;
}

export const MESSENGER_MIN_SIZE: DialogSize = { width: 300, height: 360 };

/** D6: the window rect fitted to the viewport, so no edge (the bottom included) leaves the screen. */
export function fitMessengerWindow(rect: DialogRect, viewport: DialogSize): DialogRect {
  return clampDialogRect(rect, viewport, MESSENGER_MIN_SIZE);
}

/**
 * FR-MSG-013 AC-2: the rect to keep after a move or resize. The window is drawn fitted to the
 * viewport; a move of that fitted rect keeps the size the user chose, so widening the browser again
 * brings it back. A change of size is the user's new size.
 */
export function nextPlacedRect(
  placed: { x: number; y: number; width: number; height: number },
  rendered: { width: number; height: number },
  next: { x: number; y: number; width: number; height: number },
): { x: number; y: number; width: number; height: number } {
  const moved = next.width === rendered.width && next.height === rendered.height;
  return moved ? { x: next.x, y: next.y, width: placed.width, height: placed.height } : { ...next };
}

// ---------------------------------------------------------------------------------------------
// FR-MSG-020: the public-room group of the room list.

/** Past this many public rooms the rest wait behind Show all (AC-21). */
export const PUBLIC_GROUP_LIMIT = 5;
export const PUBLIC_GROUP_COLLAPSED_KEY = 'messenger.publicGroup.collapsed';

// @req FR-MSG-020 AC-7 AC-17 AC-21
/**
 * The not-joined public rooms to list, found by name when `query` is not empty: newest announced or updated first,
 * rooms whose storage PC is off last.
 */
export function publicRoomRows(directory: readonly DirectoryEntry[] | undefined, joinedIds: readonly string[], query: string): DirectoryEntry[] {
  const joined = new Set(joinedIds);
  const q = query.trim().toLowerCase();
  return (directory ?? [])
    .filter((entry) => !joined.has(entry.roomId) && (q === '' || entry.name.toLowerCase().includes(q)))
    .sort((a, b) => Number(b.hostOnline) - Number(a.hostOnline) || b.announcedAt.localeCompare(a.announcedAt));
}

// @req FR-MSG-020 AC-5 AC-7
/** A row's identity: two storage PCs may list the same room id, so the storage PC (in any case) is part of it. */
export function publicRowKey(entry: Pick<DirectoryEntry, 'roomId' | 'hostNode'>): string {
  return `${entry.hostNode.toLowerCase()}/${entry.roomId}`;
}

// @req FR-MSG-020 AC-20
/** A row is new when its entry says so, or when its key (see publicRowKey) arrived while this window was open. */
export function isNewPublicRow(entry: DirectoryEntry, newPublicKeys: ReadonlySet<string>): boolean {
  return entry.isNew || newPublicKeys.has(publicRowKey(entry));
}

// @req FR-MSG-020 AC-21
/** The rows the group shows, and how many more Show all would add. */
export function visiblePublicRows(rows: readonly DirectoryEntry[], showAll: boolean): { rows: DirectoryEntry[]; more: number } {
  if (showAll || rows.length <= PUBLIC_GROUP_LIMIT) return { rows: [...rows], more: 0 };
  return { rows: rows.slice(0, PUBLIC_GROUP_LIMIT), more: rows.length - PUBLIC_GROUP_LIMIT };
}

type CollapsedStorage = { getItem(key: string): string | null; setItem(key: string, value: string): void };

// @req FR-MSG-020 AC-21
/** Whether the user folded the public group last time; a storage that is missing or refuses reads as open. */
export function readPublicGroupCollapsed(storage: Pick<CollapsedStorage, 'getItem'> | null): boolean {
  if (storage === null) return false;
  try {
    return storage.getItem(PUBLIC_GROUP_COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

// @req FR-MSG-020 AC-21
export function writePublicGroupCollapsed(storage: Pick<CollapsedStorage, 'setItem'> | null, collapsed: boolean): void {
  if (storage === null) return;
  try {
    storage.setItem(PUBLIC_GROUP_COLLAPSED_KEY, collapsed ? '1' : '0');
  } catch {
    // Private windows may refuse storage; the group then opens unfolded next time.
  }
}

export type PublicRowAction = 'join' | 'request' | 'joining' | 'waiting' | 'waitingHostOff' | 'hostOff';

// @req FR-MSG-020 AC-7 AC-10 AC-15 AC-26
/** What the row button says: a waiting request wins (cancellable only while the storage PC is on), then an offline storage PC. */
export function publicRowAction(entry: DirectoryEntry, joining: boolean): PublicRowAction {
  if (entry.request === 'pending') return entry.hostOnline ? 'waiting' : 'waitingHostOff';
  if (!entry.hostOnline) return 'hostOff';
  if (joining) return 'joining';
  return entry.joinMode === 'approve' ? 'request' : 'join';
}

export type JoinFailure = 'hostOffline' | 'gone';
export type PublicRowNote = 'hostOff' | 'cancelHostOff' | 'joinFailed' | 'rejected' | 'gone' | null;

// @req FR-MSG-020 AC-18 AC-21
/** A failed join the row explains in one line instead of a dialog, or null for an error shown as one. */
export function joinFailure(code: string | undefined): JoinFailure | null {
  if (code === 'HOST_OFFLINE' || code === 'PEER_DISCONNECTED' || code === 'PEER_NOT_FOUND' || code === 'PEER_CALL_TIMEOUT') return 'hostOffline';
  if (code === 'ROOM_NOT_PUBLIC' || code === 'ROOM_NOT_FOUND') return 'gone';
  return null;
}

// @req FR-MSG-020 AC-16 AC-18 AC-26
/** The one line under a row: no longer public, a retry note, why it is off (once clicked), or a refused request. */
export function publicRowNote(entry: DirectoryEntry, ui: { clickedOff: boolean; failure: JoinFailure | null }): PublicRowNote {
  if (ui.failure === 'gone') return 'gone';
  if (ui.failure === 'hostOffline') return 'joinFailed';
  if (ui.clickedOff && !entry.hostOnline) return entry.request === 'pending' ? 'cancelHostOff' : 'hostOff';
  return entry.request === 'refused' ? 'rejected' : null;
}

// @req FR-MSG-020 AC-20 AC-21
/** A folded public group marks that a room in it is new. */
export function newPublicRoomDot(rows: readonly DirectoryEntry[]): boolean {
  return rows.some((entry) => entry.isNew);
}

export type RoomListEmpty = 'joinedEmpty' | 'noContacts' | 'noRooms' | null;

// @req FR-MSG-020 AC-21
/** The empty-state sentence of the room list, shown only when no room is joined. */
export function roomListEmptyState(joinedCount: number, publicCount: number, contactCount: number): RoomListEmpty {
  if (joinedCount > 0) return null;
  if (publicCount > 0) return 'joinedEmpty';
  return contactCount === 0 ? 'noContacts' : 'noRooms';
}

// @req FR-MSG-020 AC-1 AC-21
export function roomVisibility(settings: { visibility?: RoomVisibility } | undefined): RoomVisibility {
  return settings?.visibility ?? 'hidden';
}

// @req FR-MSG-020 AC-14
export function joinNoticeVisible(summary: { joinNotice?: boolean } | undefined): boolean {
  return summary?.joinNotice === true;
}

// @req FR-MSG-020 AC-13
/** What moving the storage PC tells the mover about who will see the room in the list. */
export function transferHintKey(visibility: RoomVisibility): 'messenger.settings.transferPublicHint' | null {
  return visibility === 'public' ? 'messenger.settings.transferPublicHint' : null;
}
