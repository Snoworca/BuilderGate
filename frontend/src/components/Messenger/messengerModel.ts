// Pure rules behind the messenger window: folding, delivery labels, badges,
// layout, sender colours, name rules. Kept free of React and of t() so that a
// test can read every decision as a value.
// @req FR-MSG-001 FR-MSG-002 FR-MSG-005 FR-MSG-008 FR-MSG-013 FR-MSG-018

import type { MessageKey } from '../../i18n/i18n.ts';
import { NO_LABELS, personLabel, type MessengerLabels } from './messengerNames.ts';
import type { Contact, ContactRequest, JoinContactPerson, MessageFrom, MessengerState, PendingRow, Receipts, RoomMessage, RoomSession, RoomSummary } from './messengerTypes.ts';

// ---------------------------------------------------------------- folding

/** A run of at least this many agent messages folds (FR-MSG-002 AC-5, mockup ⑥). */
export const FOLD_MIN_RUN = 5;
/** The newest messages of a folded run stay open. */
export const FOLD_KEEP_OPEN = 2;

export type LogItem =
  | { kind: 'message'; message: RoomMessage }
  | { kind: 'fold'; key: string; count: number; firstAt: string; lastAt: string };

const isAgent = (message: RoomMessage) => message.from.kind === 'agent' && message.system === undefined;

// @req FR-MSG-043 AC-3
/** A run opens when any of its messages is in `expanded`, so messages joining it at either end do not fold it again. */
export function foldAgentRuns(messages: RoomMessage[], expanded: ReadonlySet<string>): LogItem[] {
  const out: LogItem[] = [];
  let index = 0;
  while (index < messages.length) {
    if (!isAgent(messages[index])) {
      out.push({ kind: 'message', message: messages[index] });
      index += 1;
      continue;
    }
    let end = index;
    while (end < messages.length && isAgent(messages[end])) end += 1;
    const run = messages.slice(index, end);
    const key = run[0].clientMsgId;
    if (run.length >= FOLD_MIN_RUN && !run.some((message) => expanded.has(message.clientMsgId))) {
      const folded = run.slice(0, run.length - FOLD_KEEP_OPEN);
      out.push({ kind: 'fold', key, count: folded.length, firstAt: folded[0].at, lastAt: folded[folded.length - 1].at });
      for (const message of run.slice(folded.length)) out.push({ kind: 'message', message });
    } else {
      for (const message of run) out.push({ kind: 'message', message });
    }
    index = end;
  }
  return out;
}

// ---------------------------------------------------------------- delivery

export interface Label {
  tone: 'ok' | 'wait' | 'neutral';
  key: MessageKey;
  params?: Record<string, string | number>;
}

export interface DeliveryContext {
  hostOnline: boolean;
  hostNode: string;
}

/** The three states of FR-MSG-002 AC-4: sending, delivered, pasted n/m. */
export function deliveryLabel(message: RoomMessage, context: DeliveryContext): Label | null {
  if (message.from.kind === 'system' || message.system !== undefined) return null;
  if (message.seq === null) {
    return context.hostOnline
      ? { tone: 'wait', key: 'messenger.delivery.sending' }
      : { tone: 'wait', key: 'messenger.delivery.sendingHostOff', params: { host: context.hostNode } };
  }
  if (message.held) return { tone: 'wait', key: 'messenger.delivery.held' };
  const receipts = message.receipts;
  if (receipts === undefined) return { tone: 'neutral', key: 'messenger.delivery.delivered' };
  // A person-only mention pastes nowhere, so there is no state to show.
  if (receipts.targets === 0) return null;
  // Skipped targets leave the count. The headline names the real reason: "no agent" only when
  // that is the reason for every skip (an older server sends no reasons: no agent was the only one).
  const skipped = receipts.skipped ?? 0;
  const noAgentOnly = receipts.skippedReasons === undefined || (receipts.skippedReasons.NO_AGENT ?? 0) >= skipped;
  const failed = skipped > 0 && !noAgentOnly;
  const pasteable = receipts.targets - skipped;
  if (pasteable <= 0) return { tone: 'wait', key: noAgentOnly ? 'messenger.delivery.noAgent' : 'messenger.delivery.notPasted' };
  if (receipts.pasted > 0) {
    return { tone: 'ok', key: 'messenger.delivery.pasted', params: { pasted: Math.min(receipts.pasted, pasteable), total: pasteable } };
  }
  if (failed) return { tone: 'wait', key: 'messenger.delivery.notPasted' };
  if (receipts.delivered <= 0) return { tone: 'wait', key: 'messenger.delivery.sending' };
  if (receipts.delivered < receipts.targets) {
    return { tone: 'wait', key: 'messenger.delivery.waitingCount', params: { count: receipts.targets - receipts.delivered } };
  }
  return { tone: 'neutral', key: 'messenger.delivery.delivered' };
}

// ---------------------------------------------------------------- badges

export interface RoomBadge {
  tone: 'hold' | 'mention' | 'unread';
  text: string;
}

/** A mention count as a number: older servers sent a boolean (true counts as one). */
export function mentionCount(value: number | boolean | undefined): number {
  if (typeof value === 'boolean') return value ? 1 : 0;
  return typeof value === 'number' && value > 0 ? value : 0;
}

export function roomBadge(room: RoomSummary): RoomBadge | null {
  if (room.held) return { tone: 'hold', text: '!' };
  const mentions = mentionCount(room.mention);
  if (mentions > 0) return { tone: 'mention', text: `@${mentions}` };
  if (room.unread > 0) return { tone: 'unread', text: String(room.unread) };
  return null;
}

/**
 * The header button's badge (FR-MSG-013 AC-1). `pending` counts what waits for
 * me to act: invitations, approvals and contact requests (FR-MSG-010 AC-1).
 * A mention keeps it blue; `headerMentionMark` shows it.
 */
export function headerBadge(unread: { total: number; mention: number | boolean }, pending: number): { count: number; tone: 'danger' | 'accent' } | null {
  const count = unread.total + pending;
  if (count <= 0) return null;
  return { count, tone: pending > 0 ? 'danger' : 'accent' };
}

/** @req FR-MSG-013 AC-1: the yellow mark on the header button, apart from the count badge. */
export function headerMentionMark(unread: { total: number; mention: number | boolean }): boolean {
  return mentionCount(unread.mention) > 0;
}

export function sortRooms<T extends { lastAt: string }>(rooms: T[]): T[] {
  const time = (value: string) => {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? -Infinity : parsed;
  };
  return [...rooms].sort((a, b) => time(b.lastAt) - time(a.lastAt));
}

// ---------------------------------------------------------------- layout

/** Narrower than this, the list and the conversation take turns (FR-MSG-013 AC-2). */
export const NARROW_WIDTH = 640;

export type MessengerLayout = 'split' | 'single';

export function messengerLayout(width: number, isMobile: boolean): MessengerLayout {
  return isMobile || width < NARROW_WIDTH ? 'single' : 'split';
}

export function visiblePanes(layout: MessengerLayout, openRoomId: string | null): { list: boolean; room: boolean } {
  if (layout === 'split') return { list: true, room: true };
  return openRoomId === null ? { list: true, room: false } : { list: false, room: true };
}

// ---------------------------------------------------------------- senders

export type WhoTone = 'human' | 'local' | 'remote';

export interface SenderView {
  tone: WhoTone;
  name: string;
  initial: string;
  /** FR-MSG-021 AC-2: the node name, shown faint when the person has a saved name. */
  hint?: string;
}

const initialOf = (name: string) => (Array.from(name.trim())[0] ?? '?').toUpperCase();

/** Who wrote a message, named and coloured as FR-MSG-004 AC-5 and FR-MSG-013 AC-4 say. */
export function senderView(from: MessageFrom, me: string, sessions: RoomSession[], labels: MessengerLabels = NO_LABELS): SenderView {
  const label = from.node === me ? null : personLabel(labels, from.node);
  const hint = label === null ? {} : { hint: from.node };
  const person = label ?? from.node;
  if (from.kind !== 'agent' || from.sessionKey === undefined) {
    return { tone: 'human', name: person, initial: initialOf(person), ...hint };
  }
  const session = sessions.find((candidate) => candidate.node === from.node && candidate.sessionKey === from.sessionKey);
  const sessionName = session?.name ?? from.sessionKey;
  if (from.node === me) return { tone: 'local', name: sessionName, initial: initialOf(sessionName) };
  return { tone: 'remote', name: `${person}::${sessionName}`, initial: initialOf(sessionName), ...hint };
}

/** @req FR-MSG-013 AC-7: the room list's mention rule (server roomService summary()), for one message row. */
export function addressedToMe(message: RoomMessage, me: string, sessions: RoomSession[]): boolean {
  const lower = me.toLowerCase();
  if (message.from.kind === 'system' || message.from.node.toLowerCase() === lower) return false;
  const mine = new Set(sessions.filter((session) => session.node.toLowerCase() === lower).map((session) => session.id));
  return message.to.some((id) => id.toLowerCase() === lower || mine.has(id));
}

/** 「에이전트 없음 · 붙여넣지 않음」 for a room session without an AI agent; null otherwise or when unknown. */
export function sessionAgentNote(session: RoomSession): 'messenger.members.noAgent' | null {
  return session.agent === null ? 'messenger.members.noAgent' : null;
}

/** The display name of a member id (`node` or `node::sessionKey`). */
export function memberLabel(memberId: string, me: string, sessions: RoomSession[]): string {
  const session = sessions.find((candidate) => candidate.id === memberId);
  if (!session) return memberId;
  return session.node === me ? session.name : `${session.node}::${session.name}`;
}

// ---------------------------------------------------------------- names and contacts

const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u;

export type NameErrorKey =
  | 'messenger.name.error.empty'
  | 'messenger.name.error.space'
  | 'messenger.name.error.forbidden'
  | 'messenger.name.error.pattern'
  | 'messenger.name.error.duplicate'
  | 'messenger.name.error.mine';

/** The name rules of contract §1 and mockup ④, with the wording each failure gets. */
export function validatePersonName(raw: string, context: { myName: string; existing: string[] }): NameErrorKey | null {
  const name = raw.trim();
  if (name === '') return 'messenger.name.error.empty';
  if (/\s/.test(name)) return 'messenger.name.error.space';
  if (name.includes('::') || name.includes('@') || name.includes('/')) return 'messenger.name.error.forbidden';
  if (!NAME_PATTERN.test(name)) return 'messenger.name.error.pattern';
  const lower = name.toLowerCase();
  if (context.myName.toLowerCase() === lower) return 'messenger.name.error.mine';
  if (context.existing.some((other) => other.toLowerCase() === lower)) return 'messenger.name.error.duplicate';
  return null;
}

export type ContactInputKind = 'empty' | 'contact-code' | 'invite-code' | 'address' | 'invalid';

export function classifyContactInput(raw: string): ContactInputKind {
  const value = raw.trim();
  if (value === '') return 'empty';
  if (value.startsWith('bgc1.')) return 'contact-code';
  if (value.startsWith('bgi1.')) return 'invite-code';
  // The port may be left out: the server then uses the LAN port (3334).
  const match = /^(?:[A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$/.exec(value);
  if (!match) return 'invalid';
  const port = match[1] === undefined ? 3334 : Number(match[1]);
  return port >= 1 && port <= 65535 ? 'address' : 'invalid';
}

export type ConnectFailureKey =
  | 'messenger.connect.error.codeExpired'
  | 'messenger.connect.error.unreachable'
  | 'messenger.connect.error.fingerprint'
  | 'messenger.connect.error.receivingOff'
  | 'messenger.connect.error.notAllowed'
  | 'messenger.connect.error.remoteMcpLink';

/**
 * The failure wording table of mockup ④, by the server's refusal codes. FR-MSG-008 AC-16: a socket
 * failure is unreachable or offline. Every LAN_OFF the server answers is this PC's own switch
 * (FND-201), so it is left to messenger.error.LAN_OFF; receivingOff is for the other PC's switch (PEER_RECEIVING_OFF, FND-803).
 */
export function connectFailureKey(code: string | undefined): ConnectFailureKey | null {
  switch (code) {
    case 'CODE_INVALID': return 'messenger.connect.error.codeExpired';
    case 'ADDRESS_UNREACHABLE': return 'messenger.connect.error.unreachable';
    case 'TLS_FINGERPRINT_CHANGED': return 'messenger.connect.error.fingerprint';
    case 'LAN_ADDRESS_DENIED': return 'messenger.connect.error.notAllowed';
    case 'PEER_HAS_MCP_LINK': return 'messenger.connect.error.remoteMcpLink';
    case 'PEER_RECEIVING_OFF': return 'messenger.connect.error.receivingOff';
    default: return null;
  }
}

// @req FR-MSG-008 AC-22
/** What a redeemed code says: an invite opened, or a contact link saved and now connecting (it is not connected yet). */
export function codeRedeemedKey(kind: 'contact' | 'invite'): 'messenger.contacts.codeConnecting' | 'messenger.contacts.inviteRedeemed' {
  return kind === 'invite' ? 'messenger.contacts.inviteRedeemed' : 'messenger.contacts.codeConnecting';
}

/**
 * FR-MSG-008 AC-10 (FND-302): an add the server refused because the participant's connection here is its MCP remote link
 * stays in the members panel, which says that link must go first; any other failure falls back to the contacts dialog.
 */
export function participantAddStaysInPanel(reason: unknown): boolean {
  return reason !== null && typeof reason === 'object' && (reason as { code?: unknown }).code === 'PEER_HAS_MCP_LINK';
}

/** FR-MSG-008 AC-10: an offered contact key that meets my own MCP remote link to its sender. */
export function contactRequestNote(request: ContactRequest): 'messenger.request.mcpLinkFirst' | null {
  return request.kind === 'offer' && request.mcpLink === true ? 'messenger.request.mcpLinkFirst' : null;
}

/** FR-MSG-008 AC-17: a contact whose messenger key comes in on the MCP port. */
export function contactPortNote(contact: Contact): 'messenger.contact.viaMcpPort' | null {
  return contact.viaMcpPort === true ? 'messenger.contact.viaMcpPort' : null;
}

// @req SEC-MSG-003 AC-3
/** A contact on an older BuilderGate, connected without TLS: its key crosses the network in plain text. */
export function contactKeyNote(contact: Contact): 'messenger.contact.keyInClear' | null {
  return contact.keyInClear === true ? 'messenger.contact.keyInClear' : null;
}

// ---------------------------------------------------------------- session picker

export interface PickableSession {
  sessionKey: string;
  name?: string;
  alias?: string;
  workspaceId?: string;
  cwd?: string;
  agentKind?: string;
  agentStatus?: string;
}

const AGENT_AT_WORK = new Set(['busy', 'starting']);
const AGENT_ASKING = new Set(['waiting_input']);

export const agentName = (kind: string) => kind.charAt(0).toUpperCase() + kind.slice(1);

/** The status chip of a session row (mockup ③, ⑤): 「Claude 작업 중」 or 「대기」. */
export function agentChip(session: { agentKind?: string; agentStatus?: string }): Label {
  const kind = session.agentKind && session.agentKind !== 'unknown' ? session.agentKind : null;
  if (kind !== null && session.agentStatus !== undefined && AGENT_AT_WORK.has(session.agentStatus)) {
    return { tone: 'ok', key: 'messenger.agent.working', params: { agent: agentName(kind) } };
  }
  if (kind !== null && session.agentStatus !== undefined && AGENT_ASKING.has(session.agentStatus)) {
    return { tone: 'ok', key: 'messenger.agent.waiting', params: { agent: agentName(kind) } };
  }
  return { tone: 'neutral', key: 'messenger.agent.idle' };
}

/** Whether a picker session runs a detected AI agent; room messages are pasted only into those. */
export function sessionHasAgent(session: { agentKind?: string }): boolean {
  return session.agentKind !== undefined && session.agentKind !== '' && session.agentKind !== 'unknown';
}

export const sessionDisplayName = (session: PickableSession) => session.alias || session.name || session.sessionKey;

export interface SessionGroup<T extends PickableSession> {
  workspaceId: string;
  /** '' for sessions outside every known workspace. */
  name: string;
  sessions: T[];
}

/**
 * Sessions grouped by workspace in the sidebar's order. The search follows
 * session.search: every word must appear in the name, folder or workspace name,
 * in any order, ignoring case.
 */
export function groupSessions<T extends PickableSession>(
  sessions: T[],
  workspaces: Array<{ id: string; name: string; sortOrder: number }>,
  query: string,
): SessionGroup<T>[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const ordered = [...workspaces].sort((a, b) => a.sortOrder - b.sortOrder);
  const nameOf = (id: string | undefined) => ordered.find((workspace) => workspace.id === id)?.name ?? '';
  const matches = (session: T) => {
    const haystack = `${sessionDisplayName(session)} ${session.cwd ?? ''} ${nameOf(session.workspaceId)}`.toLowerCase();
    return words.every((word) => haystack.includes(word));
  };
  const groups: SessionGroup<T>[] = ordered.map((workspace) => ({ workspaceId: workspace.id, name: workspace.name, sessions: [] }));
  const loose: SessionGroup<T> = { workspaceId: '', name: '', sessions: [] };
  for (const session of sessions) {
    if (!matches(session)) continue;
    const group = groups.find((candidate) => candidate.workspaceId === session.workspaceId) ?? loose;
    group.sessions.push(session);
  }
  return [...groups, loose].filter((group) => group.sessions.length > 0);
}

// ---------------------------------------------------------------- log

/**
 * Older pages, the latest page, my outbox and the rows this browser shows before the server has them, once per clientMsgId
 * (the first copy wins). Stored rows come by seq, then the outbox, then pending rows in send order.
 * @req FR-MSG-025 AC-4 AC-5
 */
export function mergeRoomMessages(older: RoomMessage[], latest: RoomMessage[], outbox: RoomMessage[], pending: RoomMessage[] = []): RoomMessage[] {
  const seen = new Set<string>();
  const stored: RoomMessage[] = [];
  const unsequenced: RoomMessage[] = [];
  for (const message of [...older, ...latest, ...outbox]) {
    if (seen.has(message.clientMsgId)) continue;
    seen.add(message.clientMsgId);
    (message.seq === null ? unsequenced : stored).push(message);
  }
  stored.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  return [...stored, ...unsequenced, ...pending.filter((message) => !seen.has(message.clientMsgId))];
}

/** @req FR-MSG-025 AC-1: a pending row as a message of the log, from me. */
export function pendingMessage(row: PendingRow, roomId: string, me: string): RoomMessage {
  return {
    seq: null, clientMsgId: row.clientMsgId, roomId, at: row.at, from: { node: me, kind: 'human' }, to: [], text: row.text,
    pending: { state: row.state, ...(row.failure === undefined ? {} : { failure: row.failure }) },
    // @req FR-MSG-033 AC-12: the files show at once, as uploading cards, until the room holds the message.
    ...(row.files === undefined ? {} : {
      attachments: row.files.map((file) => ({
        id: file.id, name: file.name, size: file.body.size, mime: 'application/octet-stream' as const, kind: file.thumb === undefined ? 'file' as const : 'image' as const,
        ...(file.thumb === undefined ? {} : { thumb: file.thumb }),
      })),
    }),
  };
}

// ---------------------------------------------------------------- contact status and skip reasons

export type RelativeUnit = 'minute' | 'hour' | 'day';

/** The value and unit Intl.RelativeTimeFormat is given for a past time (negative = ago). */
export function relativeTimeParts(iso: string, now: Date): { value: number; unit: RelativeUnit } | null {
  const at = Date.parse(iso);
  if (Number.isNaN(at)) return null;
  const minutes = Math.round((at - now.getTime()) / 60_000);
  if (Math.abs(minutes) < 60) return { value: minutes, unit: 'minute' };
  if (Math.abs(minutes) < 60 * 24) return { value: Math.round(minutes / 60), unit: 'hour' };
  return { value: Math.round(minutes / (60 * 24)), unit: 'day' };
}

export type ContactStatusKey =
  | 'messenger.contact.connected'
  | 'messenger.contact.offline'
  | 'messenger.contact.offlineSince'
  | 'messenger.contact.requested'
  | 'messenger.contact.awaitingAcceptance'
  | 'messenger.contact.pendingIn'
  | 'messenger.contact.fingerprintChanged'
  | 'messenger.contact.remoteMcpLink'
  | 'messenger.contact.authFailed'
  | 'messenger.contact.refused'
  | 'messenger.contact.authFailedPlain'
  | 'messenger.contact.keyProofRequired'
  | 'messenger.contact.keyNotSaved'
  | 'messenger.error.LINK_SAVE_FAILED'
  | 'messenger.error.LAN_ADDRESS_DENIED';

/** A contact's state line: an error first, then the state; 「PC 꺼짐 · n시간 전」 only while disconnected. */
export function contactStatus(contact: Contact, now: Date): { key: ContactStatusKey; ago?: { value: number; unit: RelativeUnit } } {
  if (contact.error === 'TLS_FINGERPRINT_CHANGED') return { key: 'messenger.contact.fingerprintChanged' };
  if (contact.error === 'LINK_SAVE_FAILED') return { key: 'messenger.error.LINK_SAVE_FAILED' };
  if (contact.error === 'PEER_HAS_MCP_LINK') return { key: 'messenger.contact.remoteMcpLink' };
  // FR-MSG-008 AC-16: the other PC's allow list refused the link -- the same cause an address add shows.
  if (contact.error === 'LAN_ADDRESS_DENIED') return { key: 'messenger.error.LAN_ADDRESS_DENIED' };
  // FR-MSG-008 AC-21 (#266): these causes are not "PC off"; on a contact link an auth failure means the other PC still holds the old key.
  if (contact.error === 'PEER_AUTH_FAILED') return { key: 'messenger.contact.authFailed' };
  if (contact.error === 'LINK_AUTH_FAILED') return { key: 'messenger.contact.authFailedPlain' };
  if (contact.error === 'CONNECTION_REFUSED') return { key: 'messenger.contact.refused' };
  // @req SEC-MSG-003 AC-4
  if (contact.error === 'KEY_PROOF_REQUIRED') return { key: 'messenger.contact.keyProofRequired' };
  // @req SEC-MSG-003 AC-6
  if (contact.error === 'PEER_KEY_NOT_SAVED') return { key: 'messenger.contact.keyNotSaved' };
  if (contact.awaitingAcceptance === true) return { key: 'messenger.contact.awaitingAcceptance' };
  switch (contact.state) {
    case 'connected': return { key: 'messenger.contact.connected' };
    case 'requested': return { key: 'messenger.contact.requested' };
    case 'pending-in': return { key: 'messenger.contact.pendingIn' };
    default: {
      const ago = contact.lastSeen === undefined ? null : relativeTimeParts(contact.lastSeen, now);
      return ago === null ? { key: 'messenger.contact.offline' } : { key: 'messenger.contact.offlineSince', ago };
    }
  }
}

export type SkipReasonKey = 'messenger.delivery.skippedNoAgent' | 'messenger.delivery.skippedFailed' | 'messenger.delivery.skippedMultiline' | 'messenger.delivery.skippedNotReady'
  | 'messenger.delivery.skippedInputBusy' | 'messenger.delivery.skippedNotInRoom' | 'messenger.delivery.skippedSessionGone'
  | 'messenger.delivery.skippedTargetUncertain' | 'messenger.delivery.skippedInputRefused';

/** Why some targets were not pasted into, one hint per reason (「1개 세션은 에이전트 없음」). */
export function skipReasonHints(receipts: Receipts | undefined): Array<{ key: SkipReasonKey; count: number }> {
  const reasons = receipts?.skippedReasons;
  if (!reasons) return [];
  const hints: Array<{ key: SkipReasonKey; count: number }> = [];
  if ((reasons.NO_AGENT ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedNoAgent', count: reasons.NO_AGENT as number });
  if ((reasons.PASTE_FAILED ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedFailed', count: reasons.PASTE_FAILED as number });
  if ((reasons.MULTILINE_UNSUPPORTED ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedMultiline', count: reasons.MULTILINE_UNSUPPORTED as number });
  if ((reasons.AGENT_NOT_READY ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedNotReady', count: reasons.AGENT_NOT_READY as number });
  if ((reasons.INPUT_BUSY ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedInputBusy', count: reasons.INPUT_BUSY as number });
  if ((reasons.NOT_IN_ROOM ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedNotInRoom', count: reasons.NOT_IN_ROOM as number });
  if ((reasons.SESSION_GONE ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedSessionGone', count: reasons.SESSION_GONE as number });
  if ((reasons.TARGET_UNCERTAIN ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedTargetUncertain', count: reasons.TARGET_UNCERTAIN as number });
  if ((reasons.INPUT_REFUSED ?? 0) > 0) hints.push({ key: 'messenger.delivery.skippedInputRefused', count: reasons.INPUT_REFUSED as number });
  return hints;
}

/** The composer's 'storage PC is off' notice, dropped once the storage PC is reachable again. */
export function composerNotice(notice: 'waiting-host' | null, hostOnline: boolean): 'waiting-host' | null {
  return notice === 'waiting-host' && !hostOnline ? notice : null;
}

// ---------------------------------------------------------------- room names and invitations

/** The room name rule the server applies: 1..60 characters, no control characters, ']' or '|'. */
export function validateRoomName(raw: string): 'messenger.form.nameRequired' | 'messenger.form.nameInvalidChar' | null {
  const name = raw.trim();
  if (name.length < 1 || name.length > 60) return 'messenger.form.nameRequired';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\]|]/.test(name)) return 'messenger.form.nameInvalidChar';
  return null;
}

/** POST /rooms/:id/invite answers waiting-host when the storage PC is off: queued, not sent. */
export function inviteOutcome(result: { ok: true; status?: string }): 'sent' | 'waiting-host' {
  return result.status === 'waiting-host' ? 'waiting-host' : 'sent';
}

// ---------------------------------------------------------------- run count, local paste, Enter, move

/** 「연속 19/20」 for an agent message (mockup ⑥, FR-MSG-005 AC-2). */
export function agentRunLabel(message: RoomMessage): { key: 'messenger.delivery.agentRun'; params: { n: number } } | null {
  if (message.from.kind !== 'agent' || typeof message.agentRun !== 'number') return null;
  return { key: 'messenger.delivery.agentRun', params: { n: message.agentRun } };
}

/** 「붙여넣음 · 이 PC 안」 for a message still waiting for the storage PC (mockup ⑩, FR-MSG-011 AC-1). */
export function localReceiptLabel(message: RoomMessage): Label | null {
  if (message.seq !== null || !message.localReceipt || message.localReceipt.pasted <= 0) return null;
  return { tone: 'ok', key: 'messenger.delivery.pastedHere' };
}

/** The chosen sessions with their 「받은 메시지를 바로 입력」 choice, on unless switched off (FR-MSG-001 AC-1). */
export function sessionSelections(chosen: ReadonlySet<string>, enterOff: ReadonlySet<string>): Array<{ sessionKey: string; enter: boolean }> {
  return [...chosen].map((sessionKey) => ({ sessionKey, enter: !enterOff.has(sessionKey) }));
}

/** The 「보관 PC 옮기기」 suggestion, shown on the storage PC only (FR-MSG-012 AC-1). */
export function moveSuggestion(room: { hostNode: string; moveSuggested?: boolean; offlineHours7d?: number }, me: string): { hours: number } | null {
  if (!room.moveSuggested || room.hostNode.toLowerCase() !== me.toLowerCase()) return null;
  return { hours: room.offlineHours7d ?? 0 };
}

// ---------------------------------------------------------------- join contacts (FR-MSG-018)

// @req FR-MSG-018 AC-8
/** People who became contacts out of everyone listed; settled once nobody is waiting for a card or connecting. */
export function joinContactsTally(people: readonly JoinContactPerson[]): { done: number; total: number; settled: boolean } {
  return {
    done: people.filter((person) => person.state === 'done').length,
    total: people.length,
    settled: people.every((person) => person.state !== 'waiting' && person.state !== 'connecting'),
  };
}

type JoinReasonKey = ConnectFailureKey | 'messenger.joinContacts.declined' | 'messenger.joinContacts.offlineNote';

/**
 * The server's join contacts failures that the user can only retry: no answer (UNREACHABLE), and a refusal of the relayed
 * code (CODE_INVALID, NAME_TAKEN), which the user never sees, so "ask for a new code" is not an action for it (AC-5).
 */
const JOIN_UNREACHABLE_CODES: ReadonlySet<string> = new Set(['UNREACHABLE', 'CODE_INVALID', 'NAME_TAKEN']);

// @req FR-MSG-018 AC-6 AC-7
/** The line under a person who is not a contact: the failure's reason, PC off as continuing, a refusal as declined. */
export function joinContactReason(person: JoinContactPerson): { key: JoinReasonKey; params: Record<string, string> } | null {
  if (person.state === 'offline') return { key: 'messenger.joinContacts.offlineNote', params: {} };
  if (person.state === 'declined') return { key: 'messenger.joinContacts.declined', params: { name: person.node } };
  if (person.state !== 'failed') return null;
  const known = JOIN_UNREACHABLE_CODES.has(person.reason ?? '') ? null : connectFailureKey(person.reason);
  return { key: known ?? 'messenger.connect.error.unreachable', params: { name: person.node } };
}

// @req FR-MSG-018 AC-6 AC-7
/** Only a failed connection is retried by the user; PC off continues by itself and a refusal goes through the contacts dialog. */
export function joinContactRetryable(person: JoinContactPerson): boolean {
  return person.state === 'failed';
}

// @req FR-MSG-018 AC-8
/**
 * The room notice's count: people the dialog listed who are still in the room (`members`) and still not contacts, however
 * they may have become one. Someone who left is not counted, so the notice can reach zero.
 */
export function joinContactsNoticeCount(people: readonly JoinContactPerson[], contacts: readonly Contact[], members: readonly string[]): number {
  const known = new Set(contacts.map((contact) => contact.name.toLowerCase()));
  const present = new Set(members.map((member) => member.toLowerCase()));
  return people.filter((person) => person.state !== 'done' && present.has(person.node.toLowerCase()) && !known.has(person.node.toLowerCase())).length;
}

// @req FR-MSG-018 AC-9
/** At 640px wide or narrower the join contacts dialog is a bottom sheet. */
export function joinContactsSheet(viewportWidth: number): boolean {
  return viewportWidth <= NARROW_WIDTH;
}

// @req FR-MSG-018 AC-15
/** What waits for my answer on the messenger button: invitations, approvals, contact requests and acceptance cards. */
export function messengerPendingCount(state: Pick<MessengerState, 'invites' | 'approvals' | 'requests' | 'joinCards'>): number {
  return state.invites.length + state.approvals.length + state.requests.length + (state.joinCards?.length ?? 0);
}
