// FR-TGS-002, FR-TGS-003, FR-TGS-005: the messages of working with sessions from Telegram. They go as plain text with
// entities, never as markup, so nothing in a session name or a report can become a link, a button or a heading.
import { createHash } from 'node:crypto';
import { sanitizeTerminalText } from '../decision/decisionTerminalText.js';
import { defuseSenderTag } from '../senderTag.js';
import { MB, RECEIVED_FILE_MAX, type FileRefusal, type SessionFile } from './telegramSessionFiles.js';
import type { SessionText } from './telegramSessionStore.js';
import type { ChatSessionState, SessionTextFailure, TelegramSessionTexts } from './telegramSessionText.js';

export const TELEGRAM_REPORT_TOOL = 'buildergate.telegram.send';
/** Telegram counts UTF-16 units, as a string does. */
export const TELEGRAM_TEXT_MAX = 4096;
/** So many allowed sessions are shown as buttons at once. */
export const SESSIONS_AT_ONCE = 8;
const NAME_MAX = 48;
const BUTTON_NAME_MAX = 32;
const FILE_NAME_MAX = 200;
const PLACEHOLDER_MAX = 64;
const WORKSPACES_MAX = 80;
const LIST_MAX = 3500;

export interface ChatSession {
  sessionKey: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  role: 'lead' | 'coordinator' | null;
  state: ChatSessionState;
  allowed: boolean;
}

export interface TelegramButton { text: string; callback_data: string }
interface Entity { type: 'bold' | 'expandable_blockquote'; offset: number; length: number }
export interface PlainMessage { text: string; entities: Entity[]; buttons: TelegramButton[][] }

type Line = string | { text: string; as: Entity['type'] };

function compose(lines: readonly Line[], buttons: TelegramButton[][] = []): PlainMessage {
  let text = '';
  const entities: Entity[] = [];
  for (const line of lines) {
    const words = typeof line === 'string' ? line : line.text;
    if (words === '') continue;
    if (text !== '') text += '\n';
    if (typeof line !== 'string') entities.push({ type: line.as, offset: text.length, length: words.length });
    text += words;
  }
  return { text, entities, buttons };
}

/** At most max UTF-16 units, never half a character. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const kept = text.slice(0, max - 1);
  return `${/[\ud800-\udbff]$/.test(kept) ? kept.slice(0, -1) : kept}…`;
}

/** Marks that turn the direction of a line, with which a name could be made to read as another. */
const DIRECTION_MARKS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const CROWN = '👑';

const plain = (text: string): string => sanitizeTerminalText(text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ')).replace(DIRECTION_MARKS, '');
/** The crown is the server's mark of the lead, so no name or report carries one. */
const nameOf = (name: string, max = NAME_MAX): string => cut(plain(name).replaceAll(CROWN, '').replace(/\s+/g, ' ').trim() || '?', max);

/** Without the crown: for the name of a report, which its agent could not have written. */
export const sessionPath = ({ workspaceName, name }: Pick<ChatSession, 'workspaceName' | 'name'>): string => `${nameOf(workspaceName)} / ${nameOf(name)}`;
export const sessionLabel = (session: Pick<ChatSession, 'workspaceName' | 'name' | 'role'>): string => `${sessionPath(session)}${session.role === 'lead' ? ` ${CROWN}` : ''}`;
export const shortName = ({ name }: Pick<ChatSession, 'name'>): string => nameOf(name);

/** A button holds 64 bytes, so a session or a workspace goes by the start of its hash. */
export const refOf = (key: string): string => createHash('sha256').update(key).digest('hex').slice(0, 12);

export const BUTTON_PREFIX = 'ts:';
const button = (text: string, ...parts: Array<string | number>): TelegramButton => ({ text, callback_data: BUTTON_PREFIX + parts.join(':') });

const buttonName = ({ role, name }: ChatSession, duplicate: boolean, workspaceName: string): string =>
  `${role === 'lead' ? `${CROWN} ` : ''}${nameOf(name, BUTTON_NAME_MAX)}${duplicate ? ` (${nameOf(workspaceName, 16)})` : ''}`;

function sessionButtons(sessions: readonly ChatSession[], texts: TelegramSessionTexts, ...action: Array<string | number>): TelegramButton[][] {
  return sessions.map((session) => {
    const duplicate = sessions.some((other) => other !== session && other.name === session.name);
    return [button(`${buttonName(session, duplicate, session.workspaceName)} · ${texts.state[session.state]}`, ...action, refOf(session.sessionKey))];
  });
}

interface WorkspaceGroup { id: string; name: string; sessions: ChatSession[] }

function workspacesOf(sessions: readonly ChatSession[]): WorkspaceGroup[] {
  const groups = new Map<string, WorkspaceGroup>();
  for (const session of sessions) {
    const group = groups.get(session.workspaceId) ?? { id: session.workspaceId, name: session.workspaceName, sessions: [] };
    group.sessions.push(session);
    groups.set(group.id, group);
  }
  return [...groups.values()];
}

const allowedOf = (sessions: readonly ChatSession[]): ChatSession[] => sessions.filter(({ allowed }) => allowed);
const workspaceTitle = ({ name, sessions }: WorkspaceGroup, texts: TelegramSessionTexts): string => texts.workspaceCount(nameOf(name), allowedOf(sessions).length, sessions.length);

export const stateAndRole = ({ state, role }: ChatSession, texts: TelegramSessionTexts): string => [texts.state[state], ...(role ? [texts.role[role]] : [])].join(' · ');

/** The names of the sessions that are not allowed, folded; a session without a button is only text. */
function notAllowedLines(sessions: readonly ChatSession[], texts: TelegramSessionTexts, label: (session: ChatSession) => string, room: number): Line[] {
  const names = sessions.filter(({ allowed }) => !allowed).map(label);
  if (names.length === 0) return [];
  let shown = names.length;
  while (shown > 0 && names.slice(0, shown).join('\n').length > room) shown -= 1;
  const rest = names.length - shown;
  return [{ text: [texts.notAllowedSessions(names.length), ...names.slice(0, shown), ...(rest > 0 ? [texts.more(rest)] : [])].join('\n'), as: 'expandable_blockquote' }];
}

function sessionLines(sessions: readonly ChatSession[], texts: TelegramSessionTexts, label: (session: ChatSession) => string): Line[] {
  return allowedOf(sessions).flatMap((session): Line[] => [{ text: label(session), as: 'bold' }, stateAndRole(session, texts)]);
}

// @req FR-TGS-003 AC-1 AC-2 AC-3
/** The session list; workspace is the ref of the workspace that is open in it. */
export function renderSessionList(
  sessions: readonly ChatSession[], view: { receiver: TextReceiver; recent: string | null; time: string; workspace: string | null }, texts: TelegramSessionTexts,
): PlainMessage {
  const allowed = allowedOf(sessions);
  const opened = view.workspace === null ? undefined : workspacesOf(sessions).find(({ id }) => refOf(id) === view.workspace);
  if (opened) {
    const lines = [{ text: workspaceTitle(opened, texts), as: 'bold' as const }, ...sessionLines(opened.sessions, texts, shortName)];
    return compose([...lines, ...notAllowedLines(opened.sessions, texts, shortName, LIST_MAX - compose(lines).text.length)], [
      ...sessionButtons(allowedOf(opened.sessions), texts, 'pick'), [button(texts.back, 'home'), button(texts.refresh, 'ws', refOf(opened.id))],
    ]);
  }
  const head: Line[] = [{ text: texts.sessionsCount(sessions.length, allowed.length), as: 'bold' }, receiverLine(view.receiver, texts, sessionPath), texts.asOf(view.time), allowed.length === 0 ? texts.noneAllowed : ''];
  const refresh = [button(texts.refresh, 'home')];
  if (allowed.length <= SESSIONS_AT_ONCE) {
    const lines = [...head, ...sessionLines(sessions, texts, sessionLabel)];
    return compose([...lines, ...notAllowedLines(sessions, texts, sessionLabel, LIST_MAX - compose(lines).text.length)], [...sessionButtons(allowed, texts, 'pick'), refresh]);
  }
  const lead = allowed.filter(({ role }) => role === 'lead');
  const recent = allowed.filter(({ sessionKey, role }) => sessionKey === view.recent && role !== 'lead');
  return compose(head, [
    ...sessionButtons(lead, texts, 'pick'),
    ...sessionButtons(recent, texts, 'pick').map(([{ text, callback_data }]) => [{ text: texts.recent(text), callback_data }]),
    ...workspacesOf(sessions).slice(0, WORKSPACES_MAX).map((group) => [button(workspaceTitle(group, texts), 'ws', refOf(group.id))]),
    refresh,
  ]);
}

/** Failures after which the same session may still take the text. */
const RETRYABLE: ReadonlySet<SessionTextFailure> = new Set(['NO_AGENT', 'AGENT_UNSURE', 'PASTE_NOT_ACCEPTED', 'INPUT_BUSY', 'NOT_READY', 'FILES_OFF', 'FILES_REFUSED', 'UNKNOWN']);
/** Failures after which there is nothing left to send. */
const USED_UP: ReadonlySet<SessionTextFailure> = new Set(['OFF', 'ENTER_NOT_PRESSED']);
type Sendable = Pick<SessionText, 'state' | 'failure' | 'files'>;
/** A file over the limit of Telegram is over it for every session and every time. */
const holdsTooLarge = ({ files }: Pick<SessionText, 'files'>): boolean => files.some(({ refused }) => refused === 'TOO_LARGE');
/** Sends it to the session it was meant for, as it is now. */
export const canRetry = (text: Sendable): boolean => text.state === 'stale' || (text.state === 'failed' && text.failure !== null && RETRYABLE.has(text.failure) && !holdsTooLarge(text));
/** Sends it to another session. */
export const canMove = (text: Sendable): boolean => text.state === 'asking' || (text.state === 'failed' && text.failure !== null && !USED_UP.has(text.failure) && !holdsTooLarge(text));
// @req FR-TGS-006 AC-4
/** The files of an album that can go in without the refused ones; none when nothing was refused. */
export const receivedOnly = ({ state, failure, files }: Sendable): SessionFile[] => (state === 'failed' && failure === 'FILES_REFUSED' ? files.filter(({ refused }) => refused === null) : []);

/** The sessions a text can be sent to instead. */
export const otherSessions = (text: Pick<SessionText, 'sessionKey'>, sessions: readonly ChatSession[]): ChatSession[] =>
  allowedOf(sessions).filter(({ sessionKey }) => sessionKey !== text.sessionKey);

function choiceButtons(text: SessionText, sessions: readonly ChatSession[], texts: TelegramSessionTexts): TelegramButton[][] {
  const others = otherSessions(text, sessions);
  const groups = workspacesOf(others);
  const opened = groups.find(({ id }) => refOf(id) === text.choosing);
  const back = opened || text.state !== 'asking' ? [[button(texts.back, 'back', text.id)]] : [];
  if (opened) return [...sessionButtons(opened.sessions, texts, 'to', text.id), ...back];
  if (others.length <= SESSIONS_AT_ONCE) return [...sessionButtons(others, texts, 'to', text.id), ...back];
  return [...groups.slice(0, WORKSPACES_MAX).map(({ id, name }) => [button(nameOf(name), 'other', text.id, refOf(id))]), ...back];
}

export function failureReason(text: SessionText, texts: TelegramSessionTexts): string {
  if (text.failure === 'SESSION_GONE' && text.waited) return texts.goneWhileWaiting;
  if (text.failure === 'SESSION_GONE' && text.viaReply) return texts.goneNotRedirected;
  if (text.failure === 'FILES_REFUSED') return filesRefused(text.files, texts);
  if (text.failure === 'FILES_OFF') return filesAreOff(text.text !== '', texts);
  return texts.failure[text.failure ?? 'UNKNOWN'];
}

// @req FR-TGS-006 AC-5
export const filesAreOff = (hasCaption: boolean, texts: TelegramSessionTexts): string => `${texts.failure.FILES_OFF}${hasCaption ? ` ${texts.captionNotSent}` : ''}`;

// @req FR-TGS-006 AC-4
/** Which files, and why; files refused for the same reason stand together. */
function filesRefused(files: readonly SessionFile[], texts: TelegramSessionTexts): string {
  const refused = files.filter((file) => file.refused !== null);
  const reasons = [...new Set(refused.map((file) => file.refused as FileRefusal))];
  const nameLine = ({ name, size, refused: why }: SessionFile) => nameOf(name) + (why === 'TOO_LARGE' && size !== null && size > RECEIVED_FILE_MAX ? ` · ${Math.ceil(size / MB)} MB` : '');
  return [
    ...(files.length > 1 ? [texts.albumRefused(refused.length, files.length)] : []),
    ...reasons.flatMap((reason) => [...refused.filter((file) => file.refused === reason).map(nameLine), texts.fileRefusal[reason]]),
  ].join('\n');
}

function countOf(files: readonly SessionFile[], texts: TelegramSessionTexts): string {
  const photos = files.filter(({ kind }) => kind === 'photo').length;
  return texts.filesCount(photos, files.length - photos);
}

/** A file of an earlier version may name a hold there is no more. */
const holdReason = ({ hold }: SessionText, texts: TelegramSessionTexts): string => (hold && texts.hold[hold]) ?? texts.goingIn;

// @req FR-TGS-002 AC-1 AC-2 AC-3 AC-5
// @req FR-TGS-001 AC-2 AC-3 AC-4 AC-5 AC-7
// @req FR-TGS-006 AC-1 AC-3 AC-4
/** The status message of one text. */
export function renderSessionText(text: SessionText, view: { sessions: readonly ChatSession[]; chosen: string | null; now: number }, texts: TelegramSessionTexts): PlainMessage {
  const chosen = view.sessions.find(({ sessionKey }) => sessionKey === view.chosen);
  const notes = [
    text.viaReply && chosen && chosen.sessionKey !== text.sessionKey ? texts.repliedHere(shortName(chosen)) : '',
    text.notAnswerOf === null ? '' : texts.notAnswerOf(text.notAnswerOf),
  ];
  const hasFiles = text.files.length > 0;
  const count = countOf(text.files, texts);
  const withCount = (words: string): string => (hasFiles ? `${count} · ${words}` : words);
  if (text.state === 'asking') {
    const none = allowedOf(view.sessions).length === 0;
    return compose([{ text: texts.notSentYet, as: 'bold' }, count, none ? texts.noneAllowed : whichSession(text.viaReply, hasFiles, texts), notes[1]],
      [...choiceButtons(text, view.sessions, texts), [button(texts.dontSend, 'no', text.id)]]);
  }
  if (text.state === 'stale') {
    return compose([texts.receivedAgo(Math.floor((view.now - text.sentAt) / 60_000), hasFiles), { text: text.label, as: 'bold' }, count, texts.staleQuestion, notes[1]], [[button(texts.insertNow, 'retry', text.id), button(texts.dontInsert, 'no', text.id)]]);
  }
  const label: Line = { text: text.label, as: 'bold' };
  if (text.state === 'delivered') return compose([texts.delivered, label, hasFiles ? withCount(texts.filesSaved) : '', text.whileWorking ? texts.readsLater : '', ...notes]);
  if (text.state === 'cancelled') return compose([texts.cancelled, label]);
  if (text.state !== 'failed') return compose([texts.waiting, label, withCount(holdReason(text, texts)), ...notes], [[button(texts.dontSend, 'no', text.id)]]);
  const lead = text.failure === 'SESSION_GONE' && text.viaReply && otherSessions(text, view.sessions).some(({ role }) => role === 'lead');
  const received = receivedOnly(text).length;
  const without = received > 0 ? [[button(texts.onlyReceived(received), 'only', text.id), button(texts.dontSend, 'no', text.id)]] : [];
  const ways = [
    ...(canRetry(text) ? [button(texts.retry, 'retry', text.id)] : []),
    ...(lead ? [button(texts.toLead, 'lead', text.id)] : []),
    ...(canMove(text) ? [button(texts.toOther, 'other', text.id)] : []),
  ];
  return compose([texts.failed, label, failureReason(text, texts), ...notes], text.choosing !== null ? choiceButtons(text, view.sessions, texts) : [...without, ...(ways.length > 0 ? [ways] : [])]);
}

const whichSession = (viaReply: boolean, hasFiles: boolean, texts: TelegramSessionTexts): string =>
  (viaReply ? (hasFiles ? texts.replyUnknownForFile : texts.replyUnknown) : hasFiles ? texts.noLeadForFile : texts.noLead);

/** For a message that is not taken at all; label names the session that would have got it. */
export const renderNotTaken = (label: string, reason: string, texts: TelegramSessionTexts): PlainMessage => compose([texts.failed, { text: label, as: 'bold' }, reason]);

// @req FR-TGS-003 AC-4
/** The buttons under the input field and its hint, which say who gets the next text. */
export function inputKeyboard(receiver: TextReceiver, texts: TelegramSessionTexts): Record<string, unknown> {
  const { chosen } = receiver;
  return {
    keyboard: [[{ text: texts.pickButton }, ...(chosen ? [{ text: texts.leadButton }] : [])]],
    resize_keyboard: true, is_persistent: true, input_field_placeholder: cut(receiverLine(receiver, texts, shortName), PLACEHOLDER_MAX),
  };
}

/** Who gets a text that is not a reply: the picked session, else the lead. */
export interface TextReceiver { chosen: ChatSession | undefined; lead: ChatSession | undefined }

const receiverLine = ({ chosen, lead }: TextReceiver, texts: TelegramSessionTexts, label: (session: ChatSession) => string): string =>
  (chosen ? texts.receiver(label(chosen)) : lead?.allowed ? texts.receiverLead(label(lead)) : texts.receiverNone);

/** Why a text that is no reply gets to no session; null when the lead session gets it. */
export const whyNotLead = (lead: ChatSession | undefined, texts: TelegramSessionTexts): string | null => (!lead ? texts.noLeadNow : lead.allowed ? null : texts.leadNotAllowed);

/** Who gets the next text, when no session is picked. */
export const renderReceiver = (receiver: TextReceiver, texts: TelegramSessionTexts): PlainMessage =>
  renderNotice(receiverLine(receiver, texts, sessionPath), whyNotLead(receiver.lead, texts) ?? '');

export const renderNotice = (head: string, ...lines: string[]): PlainMessage => compose([{ text: head, as: 'bold' }, ...lines]);

/** What of a report is seen without unfolding it. */
const OPEN_CHARS = 700;
const OPEN_LINES = 12;

/** Where the part that stays open ends: after a whole line when there is one. */
function openEnd(text: string): number {
  const lines = text.split('\n').slice(0, OPEN_LINES).join('\n');
  if (lines.length <= OPEN_CHARS) return lines.length;
  const lineEnd = lines.lastIndexOf('\n', OPEN_CHARS);
  if (lineEnd > 0) return lineEnd;
  return /[\ud800-\udbff]/.test(lines[OPEN_CHARS - 1]) ? OPEN_CHARS - 1 : OPEN_CHARS;
}

/** An invisible word joiner keeps a word like /lead from being a command that a tap sends. */
const TAPPABLE_COMMAND = /(^|[^\w/])\/(?=[a-z0-9_])/gim;

// @req FR-TGS-005 AC-1 AC-4 AC-5 AC-7
/** A report under the name the server knows its session by; null when it holds no text. */
export function renderReport(session: ChatSession, source: string, texts: TelegramSessionTexts): { message: PlainMessage; shortened: boolean } | null {
  const body = plain(source).replaceAll(CROWN, '').trim().replace(TAPPABLE_COMMAND, '$1/\u2060');
  if (body === '') return null;
  const name = sessionPath(session);
  const room = TELEGRAM_TEXT_MAX - name.length - 2;
  const shortened = body.length > room;
  const kept = shortened ? cut(body, room - texts.cut.length - 1) : body;
  const end = openEnd(kept);
  const message = compose([
    { text: name, as: 'bold' }, kept.slice(0, end), { text: kept.slice(end).replace(/^\n+/, ''), as: 'expandable_blockquote' }, shortened ? texts.cut : '',
  ], [[button(texts.talkHere, 'talk', refOf(session.sessionKey))]]);
  return { message, shortened };
}

// @req FR-TGS-007 AC-2
/** What stands under a file: the name the server knows its session by. */
export function fileCaption(session: ChatSession): Record<string, unknown> {
  const name = sessionPath(session);
  return { caption: name, caption_entities: [{ type: 'bold', offset: 0, length: name.length }] };
}

// @req FR-TGS-002 AC-8
// @req FR-TGS-006 AC-2
// @req FR-TGS-007 AC-2
/** The text as it is typed; the line above it also keeps a leading ! or / from acting as a command. Null when nothing is left. */
export function typedText({ text, id, files, answersFile }: Pick<SessionText, 'text' | 'id' | 'files' | 'answersFile'>, texts: TelegramSessionTexts): string | null {
  const body = defuseSenderTag(plain(text).trim());
  const paths = files.flatMap(({ path, shown }) => (path === null ? [] : [plain(shown ?? path)]));
  if (body === '' && paths.length === 0) return null;
  return [
    paths.length > 0 ? texts.typedFilesHead : texts.typedHead, ...(answersFile === null ? [] : [texts.typedAnswersFile(nameOf(answersFile, FILE_NAME_MAX))]), ...(body === '' ? [] : [body]), ...(paths.length > 0 ? [texts.typedPaths, ...paths] : []),
    texts.typedFoot(TELEGRAM_REPORT_TOOL, String(id)),
  ].join('\n');
}
