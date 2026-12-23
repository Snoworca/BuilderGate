// FR-MSG-042, FR-MSG-043: which messages concern this PC, what the filter leaves on screen, how the loaded log is kept
// while it slides, and where the log scrolls after a run opens or earlier messages arrive.
import test from 'node:test';
import assert from 'node:assert/strict';
import { foldAgentRuns } from '../../src/components/Messenger/messengerModel.ts';
import { arrowRecipients, onlyMine, relatedToMe } from '../../src/components/Messenger/messengerMine.ts';
import { EMPTY_ROOM_LOG, withLatest, withOlder } from '../../src/components/Messenger/roomLog.ts';
import { revealScrollTop } from '../../src/components/Messenger/logAnchor.ts';
import type { RoomDetail, RoomMessage, RoomSession } from '../../src/components/Messenger/messengerTypes.ts';

const session = (node: string, sessionKey: string, name: string): RoomSession => ({ id: `${node}::${sessionKey}`, node, sessionKey, name, enter: false, pasteAll: false });
const sessions = [session('uhds', 's1', 'FE 총괄'), session('kim', 's2', '서버 총괄')];
const msg = (seq: number, node: string, extra: Partial<RoomMessage> = {}): RoomMessage => ({
  seq, clientMsgId: `m${seq}`, roomId: 'rm', at: '2026-12-23T09:00:00Z', from: { node, kind: 'agent', sessionKey: 's' }, to: [], text: 'body', ...extra,
});
const mine = (message: RoomMessage) => relatedToMe(message, 'uhds', sessions);

test('FR-MSG-042 AC-2: every message this PC sent is mine, whoever it went to', () => {
  assert.equal(mine(msg(1, 'uhds', { from: { node: 'uhds', kind: 'human' } })), true);
  assert.equal(mine(msg(1, 'UHDS', { to: ['kim::s2'] })), true);
  assert.equal(mine(msg(1, 'kim')), false);
  assert.equal(mine(msg(1, 'uhds', { from: { node: 'uhds', kind: 'system' }, system: { event: 'joined', actor: 'uhds' } })), false);
});

test('FR-MSG-042 AC-3: a mention of this PC or any of its sessions is mine, a session that left the room included', () => {
  assert.equal(mine(msg(1, 'kim', { to: ['uhds'] })), true);
  assert.equal(mine(msg(1, 'kim', { to: ['uhds::s1'] })), true);
  assert.equal(mine(msg(1, 'kim', { to: ['uhds::gone'] })), true);
  assert.equal(mine(msg(1, 'kim', { to: ['lee::s9'] })), false);
  assert.equal(mine(msg(1, 'kim', { to: ['uhds2::s1'] })), false);
});

test('FR-MSG-042 AC-4: the names after the arrow of the opening tag are read, mentions before it skipped', () => {
  assert.deepEqual(arrowRecipients('[서버 총괄 → FE 총괄] 확인 부탁드립니다'), ['FE 총괄']);
  assert.deepEqual(arrowRecipients('@uhds::"FE 총괄" [총괄 -> FE 총괄 · 노드 지휘] text'), ['FE 총괄', '노드 지휘']);
  assert.deepEqual(arrowRecipients('**[A → B, C]** text'), ['B', 'C']);
  assert.deepEqual(arrowRecipients('값을 A → FE 총괄 로 바꿨습니다'), []);
  assert.deepEqual(arrowRecipients('본문\n[A → FE 총괄]'), []);
  assert.deepEqual(arrowRecipients('@'.repeat(5000)), []);
});

test('FR-MSG-042 AC-4: an arrow naming this PC or one of its room sessions is mine without a mention', () => {
  const says = (text: string) => mine(msg(1, 'kim', { text }));
  assert.equal(says('[총괄 → FE 총괄] x'), true);
  assert.equal(says('[총괄 → fe  총괄(uhds)] x'), true);
  assert.equal(says('[총괄 → 노드 지휘 · ✳ FE 총괄] x'), true);
  assert.equal(says('[총괄 → uhds 님] x'), true);
  assert.equal(says('[총괄 → 서버 총괄 · FE 총괄께] x'), true);
  assert.equal(says('[총괄 → @uhds::"다른 이름"] x'), true);
  assert.equal(says('[총괄 → @lee::"FE 총괄"] x'), false, 'the same name on another PC');
  assert.equal(says('[총괄 → 서버 총괄] x'), false, 'a session of another PC');
  assert.equal(says('[FE 총괄 → 노드 지휘] x'), false, 'the sender side does not count');
});

test('FR-MSG-042 AC-4: brackets and separators inside names do not cut the tag, and an unclosed tag is none', () => {
  const named = [...sessions, session('uhds', 's3', '2240 · dynport'), session('uhds', 's4', '[노마디안] og-flow 1')];
  const says = (text: string) => relatedToMe(msg(1, 'kim', { text }), 'uhds', named);
  assert.equal(says('[서버 총괄(kim) → FE 총괄] x'), true);
  assert.equal(says('[총괄 → 2240 · dynport] x'), true);
  assert.equal(says('[총괄 → [노마디안] og-flow 1] x'), true);
  assert.equal(says('[A → B 확인했습니다, uhds, 진행'), false);
  assert.equal(says('(A → B) 확인했습니다, uhds, 진행'), false);
});

test('FR-MSG-042 AC-5: the filter keeps folds and drops the messages on screen that are not mine', () => {
  const list = [1, 2, 3, 4, 5, 6, 7].map((n) => msg(n, 'kim', n % 2 === 0 ? { to: ['uhds'] } : {}));
  const show = (expanded: string[]) => onlyMine(foldAgentRuns(list, new Set(expanded)), 'uhds', sessions).map((item) => (item.kind === 'fold' ? `fold:${item.count}` : item.message.seq));
  assert.deepEqual(show([]), ['fold:5', 6]);
  assert.deepEqual(show(['m1']), [2, 4, 6]);
});

test('FR-MSG-043 AC-3: an opened run stays open when messages join it at either end', () => {
  const run = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, 'kim'));
  const expanded = new Set(['m10']);
  assert.equal(foldAgentRuns(run(10, 20), expanded).some((item) => item.kind === 'fold'), false);
  assert.equal(foldAgentRuns(run(1, 25), expanded).some((item) => item.kind === 'fold'), false);
});

const detailOf = (from: number, to: number): RoomDetail => ({
  room: {} as RoomDetail['room'], host: { node: 'kim', online: true }, outbox: [],
  messages: Array.from({ length: to - from + 1 }, (_, i) => msg(from + i, 'kim')),
});
const seqs = (messages: RoomMessage[]) => messages.map((message) => message.seq);

test('FR-MSG-043 AC-4: messages pushed out of the latest page stay in the log', () => {
  const first = withLatest(EMPTY_ROOM_LOG, detailOf(11, 60), 50);
  assert.equal(first.hasOlder, true);
  const older = withOlder(first, 11, detailOf(1, 10).messages, 50);
  assert.equal(older.hasOlder, false);
  const slid = withLatest(older, detailOf(14, 63), 50);
  assert.deepEqual(seqs(slid.older), Array.from({ length: 13 }, (_, i) => i + 1));
  assert.equal(slid.hasOlder, false, 'nothing earlier is left to load');
});

test('FR-MSG-043 AC-4: a gap keeps only the latest page and offers the earlier ones again', () => {
  const first = withLatest(EMPTY_ROOM_LOG, detailOf(1, 50), 50);
  const jumped = withLatest(first, detailOf(101, 150), 50);
  assert.deepEqual(jumped.older, []);
  assert.equal(jumped.hasOlder, true);
});

test('FR-MSG-043 AC-4: a page asked for before the log changed is not joined to it', () => {
  const first = withLatest(EMPTY_ROOM_LOG, detailOf(51, 100), 50);
  const once = withOlder(first, 51, detailOf(1, 50).messages, 50);
  assert.equal(withOlder(once, 51, detailOf(1, 50).messages, 50), once);
});

test('FR-MSG-043 AC-1: the message below stays put when the one before it fits above, else moves just enough to show it', () => {
  // tops are measured from the start of the log's content
  assert.equal(revealScrollTop({ anchorTop: 1000, offset: 200, previous: { top: 900 }, viewHeight: 400 }), 800);
  assert.equal(revealScrollTop({ anchorTop: 1000, offset: 40, previous: { top: 900 }, viewHeight: 400 }), 900, 'moved down until it shows whole');
  assert.equal(revealScrollTop({ anchorTop: 1000, offset: 40, previous: { top: 100 }, viewHeight: 400 }), 648, 'too tall: its end shows, with the start of the message below');
  assert.equal(revealScrollTop({ anchorTop: 1000, offset: 40, previous: null, viewHeight: 400 }), 960);
});
