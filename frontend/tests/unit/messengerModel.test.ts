import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  addressedToMe,
  classifyContactInput,
  headerMentionMark,
  connectFailureKey,
  deliveryLabel,
  foldAgentRuns,
  headerBadge,
  messengerLayout,
  roomBadge,
  senderView,
  sortRooms,
  validatePersonName,
  visiblePanes,
} from '../../src/components/Messenger/messengerModel.ts';
import type { RoomMessage } from '../../src/components/Messenger/messengerTypes.ts';

const msg = (seq: number | null, kind: 'human' | 'agent' | 'system', extra: Partial<RoomMessage> = {}): RoomMessage => ({
  seq,
  clientMsgId: `c${seq ?? 'x'}-${kind}`,
  roomId: 'rm_1',
  at: `2026-11-05T0${(seq ?? 0) % 10}:00:00.000Z`,
  from: { node: 'a', kind, ...(kind === 'agent' ? { sessionKey: 's' } : {}) },
  to: [],
  text: 't',
  ...extra,
});

// FR-MSG-002 AC-5 — a long run of agent messages folds, the last two stay open.
test('FR-MSG-002 AC-5: runs of five or more agent messages fold all but the last two', () => {
  const list = [msg(1, 'human'), ...[2, 3, 4, 5, 6, 7].map((n) => msg(n, 'agent')), msg(8, 'human')];
  const items = foldAgentRuns(list, new Set());
  assert.deepEqual(items.map((item) => item.kind === 'fold' ? `fold:${item.count}` : `m:${item.message.seq}`), [
    'm:1', 'fold:4', 'm:6', 'm:7', 'm:8',
  ]);
  const fold = items[1];
  assert.ok(fold.kind === 'fold');
  assert.equal(fold.firstAt, list[1].at);
  assert.equal(fold.lastAt, list[4].at);
});

test('FR-MSG-002 AC-5: a short run is not folded and an expanded fold opens', () => {
  const short = [msg(1, 'agent'), msg(2, 'agent'), msg(3, 'agent'), msg(4, 'agent')];
  assert.equal(foldAgentRuns(short, new Set()).every((item) => item.kind === 'message'), true);
  const long = [1, 2, 3, 4, 5].map((n) => msg(n, 'agent'));
  const folded = foldAgentRuns(long, new Set());
  assert.equal(folded[0].kind, 'fold');
  const key = folded[0].kind === 'fold' ? folded[0].key : '';
  assert.equal(foldAgentRuns(long, new Set([key])).every((item) => item.kind === 'message'), true);
});

test('FR-MSG-002 AC-5: a system line breaks a run', () => {
  const list = [msg(1, 'agent'), msg(2, 'agent'), msg(3, 'system'), msg(4, 'agent'), msg(5, 'agent'), msg(6, 'agent')];
  assert.equal(foldAgentRuns(list, new Set()).some((item) => item.kind === 'fold'), false);
});

// FR-MSG-002 AC-4, FR-MSG-011 — three delivery states.
test('FR-MSG-002 AC-4: unsequenced is sending (with the host named when it is off)', () => {
  assert.deepEqual(deliveryLabel(msg(null, 'human'), { hostOnline: true, hostNode: 'h' }), { tone: 'wait', key: 'messenger.delivery.sending' });
  assert.deepEqual(deliveryLabel(msg(null, 'human'), { hostOnline: false, hostNode: 'h' }), { tone: 'wait', key: 'messenger.delivery.sendingHostOff', params: { host: 'h' } });
});

test('FR-MSG-002 AC-4: receipts decide delivered vs pasted n/m; no session target shows nothing', () => {
  const ctx = { hostOnline: true, hostNode: 'h' };
  // M-4: nothing delivered is still sending; some not delivered is 대기 n; any paste is 붙여넣음 a/b.
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 0, pasted: 0 } }), ctx), { tone: 'wait', key: 'messenger.delivery.sending' });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 2, pasted: 0 } }), ctx), { tone: 'wait', key: 'messenger.delivery.waitingCount', params: { count: 1 } });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 3, pasted: 0 } }), ctx), { tone: 'neutral', key: 'messenger.delivery.delivered' });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 3, pasted: 1 } }), ctx), { tone: 'ok', key: 'messenger.delivery.pasted', params: { pasted: 1, total: 3 } });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 3, pasted: 3 } }), ctx), { tone: 'ok', key: 'messenger.delivery.pasted', params: { pasted: 3, total: 3 } });
  assert.equal(deliveryLabel(msg(3, 'human', { receipts: { targets: 0, delivered: 0, pasted: 0 } }), ctx), null);
  assert.deepEqual(deliveryLabel(msg(3, 'human'), ctx), { tone: 'neutral', key: 'messenger.delivery.delivered' });
});

test('FR-MSG-005: a held message is not pasted, whatever its receipts say', () => {
  assert.deepEqual(
    deliveryLabel(msg(3, 'agent', { held: true, receipts: { targets: 2, delivered: 2, pasted: 0 } }), { hostOnline: true, hostNode: 'h' }),
    { tone: 'wait', key: 'messenger.delivery.held' },
  );
  assert.equal(deliveryLabel(msg(3, 'system'), { hostOnline: true, hostNode: 'h' }), null);
});

// FR-MSG-001 AC-2, FR-MSG-005 AC-3, FR-MSG-013 AC-1 — badges.
const summary = (over: object) => ({
  id: 'r', name: 'n', hostNode: 'h', isHost: true, hostOnline: true, lastAt: '', lastText: '', lastFrom: '',
  unread: 0, mention: 0, held: false, invitedPending: [], ...over,
});

test('FR-MSG-005 AC-3: a held room shows ! before any count', () => {
  assert.deepEqual(roomBadge(summary({ held: true, unread: 4, mention: 1 })), { tone: 'hold', text: '!' });
  assert.deepEqual(roomBadge(summary({ unread: 4, mention: 1 })), { tone: 'mention', text: '@1' });
  assert.deepEqual(roomBadge(summary({ unread: 4 })), { tone: 'unread', text: '4' });
  assert.equal(roomBadge(summary({})), null);
});

test('FR-MSG-013 AC-1: the header badge counts unread plus things waiting for me; red only on a request, a mention stays blue', () => {
  assert.deepEqual(headerBadge({ total: 3, mention: 1 }, 0), { count: 3, tone: 'accent' });
  assert.deepEqual(headerBadge({ total: 3, mention: 0 }, 0), { count: 3, tone: 'accent' });
  assert.deepEqual(headerBadge({ total: 0, mention: 0 }, 1), { count: 1, tone: 'danger' });
  assert.equal(headerBadge({ total: 0, mention: 0 }, 0), null);
});

test('FR-MSG-001 AC-2: rooms sort by last message time, newest first', () => {
  const rooms = [summary({ id: 'a', lastAt: '2026-11-05T01:00:00Z' }), summary({ id: 'b', lastAt: '2026-11-05T03:00:00Z' }), summary({ id: 'c', lastAt: '' })];
  assert.deepEqual(sortRooms(rooms).map((room) => room.id), ['b', 'a', 'c']);
});

// FR-MSG-013 AC-2 — narrow layout.
test('FR-MSG-013 AC-2: below 640px or on a phone the window shows one pane at a time', () => {
  assert.equal(messengerLayout(900, false), 'split');
  assert.equal(messengerLayout(639, false), 'single');
  assert.equal(messengerLayout(900, true), 'single');
  assert.deepEqual(visiblePanes('split', null), { list: true, room: true });
  assert.deepEqual(visiblePanes('single', null), { list: true, room: false });
  assert.deepEqual(visiblePanes('single', 'rm_1'), { list: false, room: true });
});

// FR-MSG-013 AC-4, FR-MSG-004 AC-5 — who said it and in which colour.
test('FR-MSG-013 AC-4: a person is human, my session is local, another PC\'s session is remote', () => {
  const sessions = [{ id: 'me::k', node: 'me', sessionKey: 'k', name: 'api-server', enter: true, pasteAll: false }, { id: 'kim::f', node: 'kim', sessionKey: 'f', name: 'frontend-auth', enter: true, pasteAll: false }];
  assert.deepEqual(senderView({ node: 'kim', kind: 'human' }, 'me', sessions), { tone: 'human', name: 'kim', initial: 'K' });
  assert.deepEqual(senderView({ node: 'me', kind: 'agent', sessionKey: 'k' }, 'me', sessions), { tone: 'local', name: 'api-server', initial: 'A' });
  assert.deepEqual(senderView({ node: 'kim', kind: 'agent', sessionKey: 'f' }, 'me', sessions), { tone: 'remote', name: 'kim::frontend-auth', initial: 'F' });
  assert.deepEqual(senderView({ node: 'kim', kind: 'agent', sessionKey: 'gone' }, 'me', sessions), { tone: 'remote', name: 'kim::gone', initial: 'G' });
});

// FR-MSG-008 AC-1 — name rules, mockup ④.
test('FR-MSG-008 AC-1: names reject whitespace, ::, @ and /, my name and case-only duplicates', () => {
  const ctx = { myName: '홍길동_팀장', existing: ['김철수_대리'] };
  assert.equal(validatePersonName('이영희_과장', ctx), null);
  assert.equal(validatePersonName('이 지수', ctx), 'messenger.name.error.space');
  assert.equal(validatePersonName('이영희::과장', ctx), 'messenger.name.error.forbidden');
  assert.equal(validatePersonName('a@b', ctx), 'messenger.name.error.forbidden');
  assert.equal(validatePersonName('a/b', ctx), 'messenger.name.error.forbidden');
  assert.equal(validatePersonName('김철수_대리', ctx), 'messenger.name.error.duplicate');
  assert.equal(validatePersonName('홍길동_팀장', ctx), 'messenger.name.error.mine');
  assert.equal(validatePersonName('', ctx), 'messenger.name.error.empty');
  assert.equal(validatePersonName('_x', ctx), 'messenger.name.error.pattern');
  assert.equal(validatePersonName('a'.repeat(33), ctx), 'messenger.name.error.pattern');
  assert.equal(validatePersonName('ABC', { myName: 'x', existing: ['abc'] }), 'messenger.name.error.duplicate');
});

test('FR-MSG-008 AC-3/AC-4: one input takes an address, a connection code or an invite code', () => {
  assert.equal(classifyContactInput(''), 'empty');
  assert.equal(classifyContactInput('  bgc1.eyJ2IjoxfQ '), 'contact-code');
  assert.equal(classifyContactInput('bgi1.eyJ2IjoxfQ'), 'invite-code');
  assert.equal(classifyContactInput('10.0.1.100:3000'), 'address');
  assert.equal(classifyContactInput('pc-kim.local:2002'), 'address');
  // Without a port the server uses the LAN port 3334.
  assert.equal(classifyContactInput('10.0.1.100'), 'address');
  assert.equal(classifyContactInput('pc-kim.local'), 'address');
  assert.equal(classifyContactInput('10.0.1.100:99999'), 'invalid');
  assert.equal(classifyContactInput('hello world'), 'invalid');
});

test('FR-MSG-008 AC-5: connection failures (server codes) map to mockup ④ wording', () => {
  assert.equal(connectFailureKey('CODE_INVALID'), 'messenger.connect.error.codeExpired');
  assert.equal(connectFailureKey('ADDRESS_UNREACHABLE'), 'messenger.connect.error.unreachable');
  assert.equal(connectFailureKey('TLS_FINGERPRINT_CHANGED'), 'messenger.connect.error.fingerprint');
  assert.equal(connectFailureKey('CODE_EXPIRED'), null);
  assert.equal(connectFailureKey('SOMETHING_ELSE'), null);
});

// Mockup ③/⑤ — the session picker: grouped by workspace, searched like session.search, with a status chip.
import { agentChip, groupSessions } from '../../src/components/Messenger/messengerModel.ts';

test('mockup ③: an agent at work is "<Agent> working", anything else is idle', () => {
  assert.deepEqual(agentChip({ agentKind: 'claude', agentStatus: 'busy' }), { tone: 'ok', key: 'messenger.agent.working', params: { agent: 'Claude' } });
  assert.deepEqual(agentChip({ agentKind: 'codex', agentStatus: 'waiting_input' }), { tone: 'ok', key: 'messenger.agent.waiting', params: { agent: 'Codex' } });
  assert.deepEqual(agentChip({ agentStatus: 'ready' }), { tone: 'neutral', key: 'messenger.agent.idle' });
  assert.deepEqual(agentChip({}), { tone: 'neutral', key: 'messenger.agent.idle' });
});

test('mockup ③: sessions group by workspace in workspace order; search words match in any order', () => {
  const workspaces = [{ id: 'w2', name: 'AgentKernelX', sortOrder: 2 }, { id: 'w1', name: 'ProjectMaster', sortOrder: 1 }];
  const sessions = [
    { sessionKey: 'a', name: 'api-server', workspaceId: 'w1', cwd: 'C:\\work\\ProjectMaster\\server' },
    { sessionKey: 'b', name: '터미널2', workspaceId: 'w1', cwd: 'C:\\work\\ProjectMaster' },
    { sessionKey: 'c', name: 'remote ext', workspaceId: 'w2', cwd: '/home/beom/AgentKernelX' },
    { sessionKey: 'd', name: 'orphan', cwd: '/tmp' },
  ];
  assert.deepEqual(groupSessions(sessions, workspaces, '').map((group) => [group.name, group.sessions.map((s) => s.sessionKey)]), [
    ['ProjectMaster', ['a', 'b']],
    ['AgentKernelX', ['c']],
    ['', ['d']],
  ]);
  assert.deepEqual(groupSessions(sessions, workspaces, 'server projectmaster').map((group) => group.sessions.map((s) => s.sessionKey)), [['a']]);
  assert.deepEqual(groupSessions(sessions, workspaces, 'agentkernelx').map((group) => group.sessions.map((s) => s.sessionKey)), [['c']]);
});

// FR-MSG-002 AC-2, FR-MSG-011 AC-2 — the log is older pages, the latest page and my outbox, deduped by clientMsgId.
import { mergeRoomMessages } from '../../src/components/Messenger/messengerModel.ts';

test('FR-MSG-002 AC-2: pages and the outbox merge once per clientMsgId, sequenced copy first', () => {
  const a = msg(1, 'human');
  const b = msg(2, 'human');
  const pending = { ...msg(null, 'human'), clientMsgId: 'out-1' };
  const sequencedPending = { ...msg(3, 'human'), clientMsgId: 'out-1' };
  assert.deepEqual(mergeRoomMessages([a], [a, b, sequencedPending], [pending]).map((m) => [m.clientMsgId, m.seq]), [
    [a.clientMsgId, 1], [b.clientMsgId, 2], ['out-1', 3],
  ]);
  assert.deepEqual(mergeRoomMessages([], [a], [pending]).map((m) => m.seq), [1, null]);
});

// FR-MSG-025 AC-4/AC-5: the rows shown at once merge with the stored ones without a duplicate.
import { pendingMessage } from '../../src/components/Messenger/messengerModel.ts';

// @req FR-MSG-025 AC-4 AC-5
test('FR-MSG-025 AC-5: stored rows by seq, then the outbox, then pending rows in send order', () => {
  const pending = (id: string, text: string) => pendingMessage({ clientMsgId: id, text, at: '2026-12-06T09:00:00Z', state: 'sending' }, 'room', 'me');
  const merged = mergeRoomMessages([msg(2, 'human')], [msg(1, 'human'), msg(3, 'human')], [{ ...msg(null, 'human'), clientMsgId: 'out-1' }],
    [pending('cm_p1', 'a'), pending('cm_p2', 'b')]);
  assert.deepEqual(merged.map((m) => [m.clientMsgId, m.seq]), [
    [msg(1, 'human').clientMsgId, 1], [msg(2, 'human').clientMsgId, 2], [msg(3, 'human').clientMsgId, 3], ['out-1', null], ['cm_p1', null], ['cm_p2', null],
  ]);
  assert.deepEqual(merged.at(-1)!.from, { node: 'me', kind: 'human' });
  assert.deepEqual(merged.at(-1)!.pending, { state: 'sending' });
});

// @req FR-MSG-025 AC-4
test('FR-MSG-025 AC-4: a pending row is dropped once a stored or outbox row has its clientMsgId', () => {
  const pending = (id: string) => pendingMessage({ clientMsgId: id, text: 'x', at: '2026-12-06T09:00:00Z', state: 'sending' }, 'room', 'me');
  const stored = { ...msg(4, 'human'), clientMsgId: 'cm_stored01' };
  const queued = { ...msg(null, 'human'), clientMsgId: 'cm_queued01' };
  const merged = mergeRoomMessages([], [stored], [queued], [pending('cm_stored01'), pending('cm_queued01'), pending('cm_new00001')]);
  assert.deepEqual(merged.map((m) => [m.clientMsgId, m.pending === undefined]), [['cm_stored01', true], ['cm_queued01', true], ['cm_new00001', false]]);
});

// Security decision: room messages are pasted only into sessions with a detected AI agent.
import { sessionAgentNote, sessionHasAgent } from '../../src/components/Messenger/messengerModel.ts';

test('no-agent: receipts whose every target was skipped say so; partly skipped counts only the pasteable', () => {
  const ctx = { hostOnline: true, hostNode: 'h' };
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 2, delivered: 2, pasted: 0, skipped: 2 } }), ctx), { tone: 'wait', key: 'messenger.delivery.noAgent' });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 2, delivered: 2, pasted: 1, skipped: 1 } }), ctx), { tone: 'ok', key: 'messenger.delivery.pasted', params: { pasted: 1, total: 1 } });
  assert.deepEqual(deliveryLabel(msg(3, 'human', { receipts: { targets: 3, delivered: 3, pasted: 0, skipped: 1 } }), ctx), { tone: 'neutral', key: 'messenger.delivery.delivered' });
});

test('no-agent: a room session with agent null is marked; a session with an agent or an older server is not', () => {
  const base = { id: 'n::k', node: 'n', sessionKey: 'k', name: 'x', enter: true, pasteAll: false };
  assert.equal(sessionAgentNote({ ...base, agent: null }), 'messenger.members.noAgent');
  assert.equal(sessionAgentNote({ ...base, agent: { kind: 'claude', status: 'busy' } }), null);
  assert.equal(sessionAgentNote(base), null);
});

test('no-agent: a picker session has an agent when its kind is known', () => {
  assert.equal(sessionHasAgent({ agentKind: 'codex' }), true);
  assert.equal(sessionHasAgent({ agentKind: 'unknown' }), false);
  assert.equal(sessionHasAgent({}), false);
});

// H-4: mention counts are numbers; a boolean true from an older server counts as one.
test('H-4: room and header badges read a numeric mention, and true as 1', () => {
  assert.deepEqual(roomBadge(summary({ unread: 2, mention: 3 })), { tone: 'mention', text: '@3' });
  assert.deepEqual(roomBadge(summary({ unread: 2, mention: true })), { tone: 'mention', text: '@1' });
  assert.deepEqual(roomBadge(summary({ unread: 2, mention: false })), { tone: 'unread', text: '2' });
  assert.deepEqual(headerBadge({ total: 2, mention: true }, 0), { count: 2, tone: 'accent' });
  assert.deepEqual(headerBadge({ total: 2, mention: false }, 0), { count: 2, tone: 'accent' });
});

// Contact.lastSeen: 「PC 꺼짐 · n시간 전」 only for a disconnected contact with a lastSeen.
import { contactStatus, relativeTimeParts, skipReasonHints } from '../../src/components/Messenger/messengerModel.ts';

test('lastSeen: relative time picks minutes, hours or days', () => {
  const now = new Date('2026-11-07T12:00:00Z');
  assert.deepEqual(relativeTimeParts('2026-11-07T11:50:00Z', now), { value: -10, unit: 'minute' });
  assert.deepEqual(relativeTimeParts('2026-11-07T09:00:00Z', now), { value: -3, unit: 'hour' });
  assert.deepEqual(relativeTimeParts('2026-11-05T12:00:00Z', now), { value: -2, unit: 'day' });
  assert.equal(relativeTimeParts('nope', now), null);
});

test('lastSeen: shown only when disconnected; errors and other states win', () => {
  const now = new Date('2026-11-07T12:00:00Z');
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', lastSeen: '2026-11-07T09:00:00Z' }, now), { key: 'messenger.contact.offlineSince', ago: { value: -3, unit: 'hour' } });
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected' }, now), { key: 'messenger.contact.offline' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'connected', lastSeen: '2026-11-07T09:00:00Z' }, now), { key: 'messenger.contact.connected' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'requested' }, now), { key: 'messenger.contact.requested' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'pending-in' }, now), { key: 'messenger.contact.pendingIn' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'TLS_FINGERPRINT_CHANGED', lastSeen: '2026-11-07T09:00:00Z' }, now), { key: 'messenger.contact.fingerprintChanged' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'connected', error: 'LINK_SAVE_FAILED' }, now), { key: 'messenger.error.LINK_SAVE_FAILED' });
});

test('receipts: skippedReasons become small hints, one per reason with a count', () => {
  assert.deepEqual(skipReasonHints({ targets: 3, delivered: 3, pasted: 1, skipped: 2, skippedReasons: { NO_AGENT: 1, PASTE_FAILED: 1 } }), [
    { key: 'messenger.delivery.skippedNoAgent', count: 1 },
    { key: 'messenger.delivery.skippedFailed', count: 1 },
  ]);
  assert.deepEqual(skipReasonHints({ targets: 1, delivered: 1, pasted: 1, skippedReasons: { NO_AGENT: 0 } }), []);
  assert.deepEqual(skipReasonHints(undefined), []);
});

// Room names: the server refuses control characters, ']' and '|' (NAME_INVALID_CHAR); 1..60 chars.
import { inviteOutcome, validateRoomName } from '../../src/components/Messenger/messengerModel.ts';

test('room name: 1..60 characters without control characters, ] or |', () => {
  assert.equal(validateRoomName('로그인 API 변경'), null);
  assert.equal(validateRoomName('  '), 'messenger.form.nameRequired');
  assert.equal(validateRoomName('a'.repeat(61)), 'messenger.form.nameRequired');
  assert.equal(validateRoomName('a]b'), 'messenger.form.nameInvalidChar');
  assert.equal(validateRoomName('a|b'), 'messenger.form.nameInvalidChar');
  assert.equal(validateRoomName('a\u0007b'), 'messenger.form.nameInvalidChar');
  assert.equal(validateRoomName('a\nb'), 'messenger.form.nameInvalidChar');
});

test('invite: waiting-host is not a success; anything else is', () => {
  assert.equal(inviteOutcome({ ok: true, status: 'waiting-host' }), 'waiting-host');
  assert.equal(inviteOutcome({ ok: true }), 'sent');
});

// D7: the headline names the real reason; hints add the counts.
test('D7: all skipped for no agent says no agent; any other failure says not pasted', () => {
  const ctx = { hostOnline: true, hostNode: 'h' };
  const label = (receipts: Parameters<typeof skipReasonHints>[0]) => deliveryLabel(msg(3, 'human', { receipts }), ctx);
  assert.deepEqual(label({ targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 } }), { tone: 'wait', key: 'messenger.delivery.noAgent' });
  assert.deepEqual(label({ targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { PASTE_FAILED: 1 } }), { tone: 'wait', key: 'messenger.delivery.notPasted' });
  assert.deepEqual(label({ targets: 2, delivered: 2, pasted: 0, skipped: 2, skippedReasons: { NO_AGENT: 1, MULTILINE_UNSUPPORTED: 1 } }), { tone: 'wait', key: 'messenger.delivery.notPasted' });
  // Only one pasteable session, and it failed: still "not pasted", not "delivered".
  assert.deepEqual(label({ targets: 2, delivered: 2, pasted: 0, skipped: 1, skippedReasons: { PASTE_FAILED: 1 } }), { tone: 'wait', key: 'messenger.delivery.notPasted' });
  // A failure beside a paste keeps the paste count headline.
  assert.deepEqual(label({ targets: 3, delivered: 3, pasted: 1, skipped: 2, skippedReasons: { NO_AGENT: 1, PASTE_FAILED: 1 } }), { tone: 'ok', key: 'messenger.delivery.pasted', params: { pasted: 1, total: 1 } });
});

test('D7: a multi-line refusal has its own hint', () => {
  assert.deepEqual(skipReasonHints({ targets: 2, delivered: 2, pasted: 0, skipped: 2, skippedReasons: { MULTILINE_UNSUPPORTED: 1, PASTE_FAILED: 1 } }), [
    { key: 'messenger.delivery.skippedFailed', count: 1 },
    { key: 'messenger.delivery.skippedMultiline', count: 1 },
  ]);
});

// Low batch: run count, local paste of an outbox message, per-session Enter, move suggestion.
import { agentRunLabel, localReceiptLabel, moveSuggestion, sessionSelections } from '../../src/components/Messenger/messengerModel.ts';

test('FR-MSG-016 AC-2: an agent message shows 연속 n with no limit; others and messages without a count show nothing', () => {
  assert.deepEqual(agentRunLabel(msg(5, 'agent', { agentRun: 19 })), { key: 'messenger.delivery.agentRun', params: { n: 19 } });
  assert.equal(agentRunLabel(msg(5, 'human', { agentRun: 0 })), null);
  assert.equal(agentRunLabel(msg(5, 'agent')), null);
});

test('FR-MSG-011 AC-1: an unsequenced message already pasted on this PC says so', () => {
  assert.deepEqual(localReceiptLabel(msg(null, 'agent', { localReceipt: { pasted: 1 } })), { tone: 'ok', key: 'messenger.delivery.pastedHere' });
  assert.equal(localReceiptLabel(msg(null, 'agent', { localReceipt: { pasted: 0, skipped: 1 } })), null);
  assert.equal(localReceiptLabel(msg(null, 'agent')), null);
  assert.equal(localReceiptLabel(msg(4, 'agent', { localReceipt: { pasted: 1 } })), null);
});

test('FR-MSG-001 AC-1: chosen sessions go out with their Enter choice, on unless switched off', () => {
  assert.deepEqual(sessionSelections(new Set(['a', 'b']), new Set(['b', 'z'])), [{ sessionKey: 'a', enter: true }, { sessionKey: 'b', enter: false }]);
  assert.deepEqual(sessionSelections(new Set(), new Set(['b'])), []);
});

test('FR-MSG-012 AC-1: the move suggestion shows on the storage PC only, with the hours it was off', () => {
  const room = { hostNode: 'hong', moveSuggested: true, offlineHours7d: 31 };
  assert.deepEqual(moveSuggestion(room, 'hong'), { hours: 31 });
  assert.equal(moveSuggestion(room, 'kim'), null);
  assert.equal(moveSuggestion({ ...room, moveSuggested: false }, 'hong'), null);
  assert.deepEqual(moveSuggestion({ hostNode: 'hong', moveSuggested: true }, 'hong'), { hours: 0 });
});

import { composerNotice } from '../../src/components/Messenger/messengerModel.ts';

test('FR-MSG-004 AC-2: a session whose screen is not a ready agent TUI gets its own hint', () => {
  assert.deepEqual(skipReasonHints({ targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { AGENT_NOT_READY: 1 } }), [
    { key: 'messenger.delivery.skippedNotReady', count: 1 },
  ]);
});

test('FR-MSG-004 AC-8: a session whose input gateway was busy gets its own hint instead of a bare paste failure', () => {
  assert.deepEqual(skipReasonHints({ targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { INPUT_BUSY: 1 } }), [
    { key: 'messenger.delivery.skippedInputBusy', count: 1 },
  ]);
});

test('FR-MSG-004 AC-8: a session removed from the room before its paste gets its own hint', () => {
  assert.deepEqual(skipReasonHints({ targets: 2, delivered: 1, pasted: 1, skipped: 1, skippedReasons: { NOT_IN_ROOM: 1 } }), [
    { key: 'messenger.delivery.skippedNotInRoom', count: 1 },
  ]);
});

test('FR-MSG-004 AC-8: an input gateway refusal shows its own hint — session gone, target uncertain, input refused', () => {
  assert.deepEqual(skipReasonHints({ targets: 4, delivered: 4, pasted: 1, skipped: 3, skippedReasons: { SESSION_GONE: 1, TARGET_UNCERTAIN: 1, INPUT_REFUSED: 1 } }), [
    { key: 'messenger.delivery.skippedSessionGone', count: 1 },
    { key: 'messenger.delivery.skippedTargetUncertain', count: 1 },
    { key: 'messenger.delivery.skippedInputRefused', count: 1 },
  ]);
});

test('FR-MSG-011 AC-3: the composer waiting-host notice goes away once the storage PC is back', () => {
  assert.equal(composerNotice('waiting-host', false), 'waiting-host');
  assert.equal(composerNotice('waiting-host', true), null);
  assert.equal(composerNotice(null, false), null);
});

// FR-MSG-008 AC-10..AC-17 (#277, #272)
import { contactPortNote, contactRequestNote } from '../../src/components/Messenger/messengerModel.ts';

test('FR-MSG-008 AC-16: a failed connection names its cause: receiving off only for LAN_OFF, the allow list, unreachable or offline, the certificate', () => {
  assert.equal(connectFailureKey('LAN_OFF'), null, 'FND-201: every LAN_OFF the server answers is this PC\'s own switch, worded by messenger.error.LAN_OFF');
  assert.equal(connectFailureKey('LAN_ADDRESS_DENIED'), 'messenger.connect.error.notAllowed');
  assert.equal(connectFailureKey('ADDRESS_UNREACHABLE'), 'messenger.connect.error.unreachable');
  assert.equal(connectFailureKey('TLS_FINGERPRINT_CHANGED'), 'messenger.connect.error.fingerprint');
});

test('FR-MSG-008 AC-11/AC-14: a code refused for, and a contact row blocked by, the other side\'s MCP remote link say it must be removed first', () => {
  assert.equal(connectFailureKey('PEER_HAS_MCP_LINK'), 'messenger.connect.error.remoteMcpLink');
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'PEER_HAS_MCP_LINK' }, new Date()), { key: 'messenger.contact.remoteMcpLink' });
});

test('FR-MSG-008 AC-10: an offered contact key that meets my MCP remote link says that link must be removed first', () => {
  assert.equal(contactRequestNote({ id: 'o1', fromNode: 'k', at: '', kind: 'offer', mcpLink: true }), 'messenger.request.mcpLinkFirst');
  assert.equal(contactRequestNote({ id: 'o1', fromNode: 'k', at: '', kind: 'offer' }), null);
  assert.equal(contactRequestNote({ id: 'r1', fromNode: 'k', at: '' }), null);
});

test('FR-MSG-008 AC-17: a contact that connects through the MCP port is marked on its row', () => {
  assert.equal(contactPortNote({ name: 'k', state: 'connected', viaMcpPort: true }), 'messenger.contact.viaMcpPort');
  assert.equal(contactPortNote({ name: 'k', state: 'connected' }), null);
});

test('FR-MSG-008 AC-10 (FND-004): a contact whose offer the other side has not accepted yet says it waits for them, in both catalogs', async () => {
  const { readFileSync } = await import('node:fs');
  assert.deepEqual(contactStatus({ name: 'k', state: 'requested', awaitingAcceptance: true }, new Date()), { key: 'messenger.contact.awaitingAcceptance' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'requested' }, new Date()), { key: 'messenger.contact.requested' }, 'an address request keeps its own line');
  for (const lang of ['en', 'ko']) {
    const catalog = JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
    assert.equal(typeof catalog['messenger.contact.awaitingAcceptance'], 'string', lang);
  }
});

test('FR-MSG-008 AC-16 (FND-201): a LAN_OFF from my own connection code, re-pairing code or invite ticket is worded as my switch, not the other PC\'s', async () => {
  const { messengerErrorKey } = await import('../../src/components/Messenger/messengerErrors.ts');
  assert.notEqual(connectFailureKey('LAN_OFF'), 'messenger.connect.error.receivingOff');
  assert.equal(connectFailureKey('LAN_OFF'), null, 'no add-form name is put into the wording');
  assert.equal(messengerErrorKey('LAN_OFF'), 'messenger.error.LAN_OFF');
});

test('FR-MSG-008 AC-16/AC-17 (FND-201): "Copy new connection code" is disabled while receiving is off, like "Make code"', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/components/Messenger/ContactsDialog.tsx', import.meta.url), 'utf8');
  const button = source.split('\n').find((line) => line.includes('copyNewCode(contact.name)'));
  assert.ok(button, 'the row button exists');
  assert.match(button!, /disabled=\{busy \|\| !lan\.receiving\}/u);
});

test('FR-MSG-008 AC-10 (FND-211): the members panel "Add to contacts" button is disabled while its request is in flight', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/components/Messenger/MembersPanel.tsx', import.meta.url), 'utf8');
  const button = source.split('\n').find((line) => line.includes('onAddContact(person.node)'));
  assert.ok(button, 'the row button exists');
  assert.match(button!, /disabled=\{busy\}/u);
  assert.match(button!, /run\(\(\) => onAddContact\(person\.node\)\)/u, 'the click holds busy until the request settles');
  assert.match(source, /onAddContact: \(node: string\) => Promise<void>;/u, 'the handler reports when the request settles');
});

test('FR-MSG-008 AC-10 (FND-302): an add refused PEER_HAS_MCP_LINK stays in the members panel, which says the other side must remove its MCP remote link first; other failures open the contacts dialog', async () => {
  const { participantAddStaysInPanel } = await import('../../src/components/Messenger/messengerModel.ts');
  assert.equal(participantAddStaysInPanel({ code: 'PEER_HAS_MCP_LINK' }), true);
  assert.equal(participantAddStaysInPanel({ code: 'PEER_CALL_TIMEOUT' }), false);
  assert.equal(participantAddStaysInPanel(new Error('network')), false);
  assert.equal(participantAddStaysInPanel(null), false);
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/components/Messenger/MessengerWindow.tsx', import.meta.url), 'utf8');
  assert.match(source, /if \(participantAddStaysInPanel\(reason\)\) throw reason;/u, 'the panel shows that refusal');
  const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
  assert.match(en['messenger.error.PEER_HAS_MCP_LINK']!, /remove it first/u);
});

test('FR-MSG-008 AC-10: the waiting line speaks of a contact request, not an offer, in both catalogs', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = (lang: string) => JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  assert.match(catalog('en')['messenger.contact.awaitingAcceptance']!, /contact request/u);
  assert.doesNotMatch(catalog('en')['messenger.contact.awaitingAcceptance']!, /offer/u);
  assert.match(catalog('ko')['messenger.contact.awaitingAcceptance']!, /연락처 요청/u);
});

test('FR-MSG-008 AC-10 (FND-701): a contact row blocked by my MCP remote link only says that link must be removed first; there is no "remove MCP link and connect" button or option', async () => {
  const { readFileSync } = await import('node:fs');
  const dialog = readFileSync(new URL('../../src/components/Messenger/ContactsDialog.tsx', import.meta.url), 'utf8');
  assert.match(dialog, /t\('messenger\.request\.mcpLinkFirst', \{ name: contact\.name \}\)/u, 'the note stays');
  assert.doesNotMatch(dialog, /removeMcpLink/u);
  const api = readFileSync(new URL('../../src/services/api.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(api, /removeMcpLink/u, 'accepting a request takes no option');
  for (const lang of ['en', 'ko']) {
    const catalog = JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
    assert.equal(catalog['messenger.request.removeMcpLinkAndConnect'], undefined, `${lang}: no button text`);
    assert.doesNotMatch(catalog['messenger.error.MCP_LINK_FIRST'] ?? '', /Remove MCP link and connect|MCP 링크 지우고 연결/u, `${lang}: the error names no removed button`);
  }
});

test('FR-MSG-008 AC-10 AC-16 (FND-803): the other PC\'s receiving off (PEER_RECEIVING_OFF) is worded as its switch; my own LAN_OFF stays null', () => {
  assert.equal(connectFailureKey('PEER_RECEIVING_OFF'), 'messenger.connect.error.receivingOff');
  assert.equal(connectFailureKey('LAN_OFF'), null);
});

test('FR-MSG-008 AC-16: a contact whose link the other PC allow list refused says so, not "PC off"', () => {
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'LAN_ADDRESS_DENIED', lastSeen: '2026-11-07T09:00:00Z' }, new Date('2026-11-07T12:00:00Z')), { key: 'messenger.error.LAN_ADDRESS_DENIED' });
});

// FR-MSG-018: the join contacts dialog's rules.
const joinPerson = (node: string, state: 'waiting' | 'offline' | 'connecting' | 'done' | 'failed' | 'declined', reason?: string) => ({
  node, state, since: '2026-11-28T10:00:00Z', ...(reason ? { reason } : {}),
});

test('FR-MSG-018 AC-8: the progress counts finished people, and is settled once nobody is waiting or connecting', async () => {
  const { joinContactsTally } = await import('../../src/components/Messenger/messengerModel.ts');
  assert.deepEqual(joinContactsTally([joinPerson('hong', 'done'), joinPerson('kim', 'connecting'), joinPerson('choi', 'connecting'), joinPerson('jung', 'waiting')]),
    { done: 1, total: 4, settled: false });
  assert.deepEqual(joinContactsTally([joinPerson('hong', 'done'), joinPerson('kim', 'failed', 'LAN_ADDRESS_DENIED'), joinPerson('jung', 'offline')]),
    { done: 1, total: 3, settled: true }, 'PC off is not something to wait for in the dialog');
});

test('FR-MSG-018 AC-6, AC-7: each failure is worded with its reason, PC off as continuing, a refusal as declined, and only a failure can be retried', async () => {
  const { joinContactReason, joinContactRetryable } = await import('../../src/components/Messenger/messengerModel.ts');
  assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', 'LAN_ADDRESS_DENIED')), { key: 'messenger.connect.error.notAllowed', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', 'TLS_FINGERPRINT_CHANGED')), { key: 'messenger.connect.error.fingerprint', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', 'PEER_RECEIVING_OFF')), { key: 'messenger.connect.error.receivingOff', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', 'UNREACHABLE')), { key: 'messenger.connect.error.unreachable', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', 'SOMETHING_NEW')), { key: 'messenger.connect.error.unreachable', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('kim', 'declined')), { key: 'messenger.joinContacts.declined', params: { name: 'kim' } });
  assert.deepEqual(joinContactReason(joinPerson('jung', 'offline')), { key: 'messenger.joinContacts.offlineNote', params: {} });
  assert.equal(joinContactReason(joinPerson('hong', 'done')), null);
  assert.equal(joinContactReason(joinPerson('hong', 'waiting')), null);
  assert.deepEqual(['waiting', 'offline', 'connecting', 'done', 'failed', 'declined'].filter((state) => joinContactRetryable(joinPerson('x', state as 'failed'))), ['failed']);
});

test('FR-MSG-018 AC-5, AC-7: a refusal of the hidden relayed code reads as unreachable with Retry, never as "ask for a new code"', async () => {
  const { joinContactReason } = await import('../../src/components/Messenger/messengerModel.ts');
  for (const code of ['UNREACHABLE', 'CODE_INVALID', 'NAME_TAKEN']) {
    assert.deepEqual(joinContactReason(joinPerson('kim', 'failed', code)), { key: 'messenger.connect.error.unreachable', params: { name: 'kim' } }, code);
  }
});

test('FR-MSG-018 AC-8: the room notice counts people who are still not contacts, and reaches zero as they become contacts', async () => {
  const { joinContactsNoticeCount } = await import('../../src/components/Messenger/messengerModel.ts');
  const people = [joinPerson('hong', 'done'), joinPerson('kim', 'failed', 'UNREACHABLE'), joinPerson('jung', 'offline')];
  const everyone = ['hong', 'kim', 'jung', 'park'];
  assert.equal(joinContactsNoticeCount(people, [], everyone), 2);
  assert.equal(joinContactsNoticeCount(people, [{ name: 'KIM', state: 'connected' }], everyone), 1, 'a contact made another way counts as done');
  assert.equal(joinContactsNoticeCount(people, [{ name: 'kim', state: 'connected' }, { name: 'jung', state: 'disconnected' }], everyone), 0);
});

test('FR-MSG-018 AC-8: the room notice does not count listed people who have left the room', async () => {
  const { joinContactsNoticeCount } = await import('../../src/components/Messenger/messengerModel.ts');
  const people = [joinPerson('hong', 'done'), joinPerson('kim', 'failed', 'UNREACHABLE'), joinPerson('jung', 'offline')];
  assert.equal(joinContactsNoticeCount(people, [{ name: 'hong', state: 'connected' }], ['hong', 'park']), 0, 'kim and jung left: nobody in the room is still not a contact');
  assert.equal(joinContactsNoticeCount(people, [], ['hong', 'park', 'JUNG']), 1, 'jung is still here, compared without case');
});

test('FR-MSG-018 AC-9: the dialog opens as a bottom sheet at 640px wide or narrower', async () => {
  const { joinContactsSheet } = await import('../../src/components/Messenger/messengerModel.ts');
  assert.equal(joinContactsSheet(640), true);
  assert.equal(joinContactsSheet(390), true);
  assert.equal(joinContactsSheet(641), false);
});

test('FR-MSG-018 AC-15: acceptance cards count toward the messenger button badge like contact requests', async () => {
  const { messengerPendingCount } = await import('../../src/components/Messenger/messengerModel.ts');
  assert.equal(messengerPendingCount({ invites: [{} as never], approvals: [], requests: [{} as never], joinCards: [{ newcomer: 'park', roomId: 'a', roomName: 'A', at: '' }] }), 3);
  assert.equal(messengerPendingCount({ invites: [], approvals: [], requests: [] }), 0, 'an older server sends no cards');
});

test('FR-MSG-018 AC-17: every join contacts text is in both catalogs under the same key', async () => {
  const { readFileSync } = await import('node:fs');
  const catalog = (lang: string) => JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  const en = Object.keys(catalog('en')).filter((key) => key.startsWith('messenger.joinContacts.'));
  const ko = new Set(Object.keys(catalog('ko')).filter((key) => key.startsWith('messenger.joinContacts.')).map((key) => key.replace(/\.(one|other)$/u, '')));
  assert.ok(en.length >= 20, `the dialog's texts are catalogued (${en.length})`);
  for (const key of en) assert.ok(ko.has(key.replace(/\.(one|other)$/u, '')), `ko has ${key}`);
  for (const lang of ['en', 'ko']) {
    for (const [key, value] of Object.entries(catalog(lang))) {
      if (key.startsWith('messenger.joinContacts.')) assert.doesNotMatch(value, /MCP/u, `${lang} ${key}: the contact scope is not MCP tools`);
    }
  }
});

import { codeRedeemedKey } from '../../src/components/Messenger/messengerModel.ts';
import { readFileSync as readCatalogFile } from 'node:fs';

const koMessages = JSON.parse(readCatalogFile(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;

test('FR-MSG-008 AC-21 (#266): an auth failure, a refusal and a timeout each have their own line; the auth line says to re-add on both PCs', () => {
  const now = new Date('2026-11-07T12:00:00Z');
  const seen = '2026-11-07T09:00:00Z';
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'PEER_AUTH_FAILED', lastSeen: seen }, now), { key: 'messenger.contact.authFailed' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'CONNECTION_REFUSED', lastSeen: seen }, now), { key: 'messenger.contact.refused' });
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'LINK_AUTH_FAILED', lastSeen: seen }, now), { key: 'messenger.contact.authFailedPlain' });
  assert.match(koMessages['messenger.contact.authFailed'] ?? '', /상대 PC에서도/);
  assert.doesNotMatch(koMessages['messenger.contact.authFailedPlain'] ?? '상대 PC에서도', /상대 PC에서도/, 'only a messenger contact link gets the re-add hint');
});

test('FR-MSG-008 AC-22 (#266): a pasted connection code says it is connecting, not connected', () => {
  assert.equal(codeRedeemedKey('contact'), 'messenger.contacts.codeConnecting');
  assert.equal(codeRedeemedKey('invite'), 'messenger.contacts.inviteRedeemed');
  assert.match(koMessages['messenger.contacts.codeConnecting'] ?? '', /연결하는 중/);
});

// FR-MSG-013 AC-7 (#447) — the same rule as the room list's mention count (roomService summary()).
test('FR-MSG-013 AC-7: a message naming me or one of my sessions in the room is addressed to me', () => {
  const sessions = [
    { id: 'Me::s1', node: 'Me', sessionKey: 's1', name: 'build', enter: true, pasteAll: false },
    { id: 'bob::s2', node: 'bob', sessionKey: 's2', name: 'api', enter: true, pasteAll: false },
  ];
  const from = { node: 'bob', kind: 'human' as const };
  assert.equal(addressedToMe(msg(1, 'human', { from, to: ['me'] }), 'Me', sessions), true);
  assert.equal(addressedToMe(msg(2, 'human', { from, to: ['Me::s1'] }), 'Me', sessions), true);
  assert.equal(addressedToMe(msg(3, 'agent', { from: { node: 'bob', kind: 'agent', sessionKey: 's2' }, to: ['bob::s2', 'Me::s1'] }), 'Me', sessions), true);
});

test('FR-MSG-013 AC-7: a whole-room message, a message to others, my own message and a system line are not', () => {
  const sessions = [
    { id: 'Me::s1', node: 'Me', sessionKey: 's1', name: 'build', enter: true, pasteAll: false },
    { id: 'bob::s2', node: 'bob', sessionKey: 's2', name: 'api', enter: true, pasteAll: false },
  ];
  const from = { node: 'bob', kind: 'human' as const };
  assert.equal(addressedToMe(msg(1, 'human', { from, to: [] }), 'Me', sessions), false);
  assert.equal(addressedToMe(msg(2, 'human', { from, to: ['bob::s2', 'carol'] }), 'Me', sessions), false);
  assert.equal(addressedToMe(msg(3, 'human', { from, to: ['Me::gone'] }), 'Me', sessions), false);
  assert.equal(addressedToMe(msg(4, 'human', { from: { node: 'me', kind: 'human' }, to: ['Me', 'Me::s1'] }), 'Me', sessions), false);
  assert.equal(addressedToMe(msg(5, 'system', { from: { node: 'bob', kind: 'system' }, to: ['Me'] }), 'Me', sessions), false);
});

// FR-MSG-013 AC-1 (#447) — the yellow mark beside the blue count, apart from it.
test('FR-MSG-013 AC-1: the header shows the yellow mark while an unread message names me', () => {
  assert.equal(headerMentionMark({ total: 3, mention: 1 }), true);
  assert.equal(headerMentionMark({ total: 3, mention: true }), true);
  assert.equal(headerMentionMark({ total: 3, mention: 0 }), false);
  assert.equal(headerMentionMark({ total: 3, mention: false }), false);
  assert.equal(headerMentionMark({ total: 0, mention: 0 }), false);
});

// FR-MSG-001 AC-2, FR-MSG-003 AC-4 (#447) — the room list's @N badge is yellow like the header mark and the highlighted rows.
test('FR-MSG-001 AC-2: the room list mention badge is yellow with dark text, not red', async () => {
  const { readFileSync } = await import('node:fs');
  const css = readFileSync(new URL('../../src/components/Messenger/Messenger.css', import.meta.url), 'utf8');
  const rule = css.match(/\.msgr-room-u-mention\s*\{([^}]*)\}/)?.[1] ?? '';
  assert.match(rule, /background:\s*var\(--msgr-for-me-bar\)/);
  assert.match(rule, /color:\s*var\(--msgr-on-for-me\)/);
  assert.doesNotMatch(rule, /danger/);
});

import { contactKeyNote } from '../../src/components/Messenger/messengerModel.ts';

const enMessages = JSON.parse(readCatalogFile(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;

test('SEC-MSG-003 AC-3: a contact whose key travels in the clear says so on its row, and what to do', () => {
  assert.equal(contactKeyNote({ name: 'k', state: 'connected', keyInClear: true }), 'messenger.contact.keyInClear');
  assert.equal(contactKeyNote({ name: 'k', state: 'connected' }), null);
  assert.match(enMessages['messenger.contact.keyInClear'] ?? '', /unencrypted.*[Uu]pdate/);
  assert.match(koMessages['messenger.contact.keyInClear'] ?? '', /암호화 없이.*업데이트/);
});

test('SEC-MSG-003 AC-4: a contact that asks for its key in the clear again has its own line', () => {
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'KEY_PROOF_REQUIRED', lastSeen: '2026-11-07T09:00:00Z' }, new Date('2026-11-07T12:00:00Z')), { key: 'messenger.contact.keyProofRequired' });
  assert.ok(enMessages['messenger.contact.keyProofRequired']);
  assert.ok(koMessages['messenger.contact.keyProofRequired']);
});

test('SEC-MSG-003 AC-5: the http note says that message content is not encrypted, that https is the way out, and that contacts are made again', () => {
  const en = enMessages['messenger.lan.warning.plainHttp'] ?? '';
  const ko = koMessages['messenger.lan.warning.plainHttp'] ?? '';
  for (const [text, parts] of [[en, [/messages and files/i, /change/i, /HTTPS/, /Apply settings/, /add.*again/]], [ko, [/메시지.*파일/, /바꿀/, /HTTPS/, /설정 적용/, /다시 추가/]]] as const) {
    for (const part of parts) assert.match(text, part);
  }
});

test('SEC-MSG-003 AC-6: a contact whose new key the other PC cannot save says so, and what to check there', () => {
  assert.deepEqual(contactStatus({ name: 'k', state: 'disconnected', error: 'PEER_KEY_NOT_SAVED', lastSeen: '2026-11-07T09:00:00Z' }, new Date('2026-11-07T12:00:00Z')), { key: 'messenger.contact.keyNotSaved' });
  assert.match(enMessages['messenger.contact.keyNotSaved'] ?? '', /save.*disk/i);
  assert.match(koMessages['messenger.contact.keyNotSaved'] ?? '', /저장.*디스크/);
});
