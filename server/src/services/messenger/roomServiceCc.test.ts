// FR-MSG-040: recipients split into "to" (pasted at once) and "cc" (kept, pasted later as one bundle line).
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { callRoomPeerTool } from './roomPeerTools.js';
import { MCP_ROOM_TOOL_DESCRIPTIONS, MCP_ROOM_TOOL_SCHEMAS } from '../McpRoomTools.js';
import { bundleSummary, formatPrefix, keptAsCc } from './delivery.js';
import type { Room } from './types.js';

type Rec = Record<string, unknown>;

async function pair() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }, { sessionKey: 'a2', name: 'lead' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1', 'a2'], people: ['bob'] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const accepted = await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  alice.pastes.length = 0;
  bob.pastes.length = 0;
  return { net, alice, bob, roomId };
}

function texts(server: FakeServer, sessionKey: string): string[] {
  return server.pastes.filter((p) => p.sessionKey === sessionKey).map((p) => p.text);
}

async function log(server: FakeServer, roomId: string): Promise<Rec[]> {
  return (await server.svc.getRoom(roomId, {}) as Rec).messages as Rec[];
}

test('FR-MSG-040 AC-1 AC-4 AC-12: an agent cc is kept, not pasted; the message carries to and cc; the receipt says CC_DEFERRED', async () => {
  const { net, alice, bob, roomId } = await pair();
  const sent = await bob.svc.postFromSession('b1', '결제팀', '배포 끝났습니다', [], undefined, ['@alice::worker']) as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), []);
  assert.deepEqual(texts(alice, 'a2'), []);
  const last = (await log(alice, roomId)).at(-1)!;
  assert.deepEqual(last.to, ['alice::a1']);
  assert.deepEqual(last.cc, ['alice::a1']);
  const receipts = last.receipts as Rec;
  assert.deepEqual(receipts.skippedReasons, { CC_DEFERRED: 1 });
  const rooms = alice.svc.roomsForSession('a1');
  assert.equal(rooms[0]!.pendingCc, 1);
});

test('FR-MSG-040 AC-5 AC-7: the next "to" paste brings the kept cc after it as one bundle line', async () => {
  const { net, alice, bob, roomId } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '[서버 총괄 → 노드 지휘 · 우겸비서] 병합 정지 풀림\n둘째 줄', [], undefined, ['@alice::worker']);
  await net.idle();
  const ccSeq = (await log(alice, roomId)).at(-1)!.seq;
  await bob.svc.postFromSession('b1', '결제팀', '확인 부탁 @alice::worker');
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), [
    '[BG-ROOM:결제팀 | bob::api → @worker] 확인 부탁 @alice::worker',
    `[BG-ROOM:결제팀 | 참조 1건] #${ccSeq} bob::api: 병합 정지 풀림 — 전문은 buildergate.room.history 로 읽으세요`,
  ]);
  assert.equal(alice.svc.roomsForSession('a1')[0]!.pendingCc, 0);
  await bob.svc.postFromSession('b1', '결제팀', '하나 더 @alice::worker');
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 3, 'the bundle is pasted once');
});

test('FR-MSG-040 AC-7: the summary skips leading [ … ] heads and cuts the body at 120 characters', () => {
  assert.equal(bundleSummary('[a] [b → c] 본문입니다\n둘째'), '본문입니다');
  assert.equal(bundleSummary('[머리말만]'), '[머리말만]');
  assert.equal(bundleSummary(`[h] ${'x'.repeat(130)}`), 'x'.repeat(120));
  assert.equal(bundleSummary('머리말 없음'), '머리말 없음');
});

test('FR-MSG-040 AC-6: the kept cc goes alone once it is older than the delay (30 minutes by default, 5 to 120)', async () => {
  const { net, alice, bob } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '참고만 하세요', [], undefined, ['@alice::worker']);
  await net.idle();
  net.clock += 29 * 60_000;
  await alice.svc.tick();
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), []);
  net.clock += 2 * 60_000;
  await alice.svc.tick();
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 1);
  assert.match(texts(alice, 'a1')[0]!, /^\[BG-ROOM:결제팀 \| 참조 1건\] #\d+ bob::api: 참고만 하세요 — /u);

  assert.equal((await alice.svc.patchSettings({ ccMaxDelayMinutes: 4 }) as Rec).ok, false);
  assert.equal((await alice.svc.patchSettings({ ccMaxDelayMinutes: 121 }) as Rec).ok, false);
  assert.equal((await alice.svc.patchSettings({ ccMaxDelayMinutes: 5 }) as Rec).ok, true);
  await bob.svc.postFromSession('b1', '결제팀', '두 번째 참고', [], undefined, ['@alice::worker']);
  await net.idle();
  net.clock += 6 * 60_000;
  await alice.svc.tick();
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 2);
});

test('FR-MSG-040 AC-9: "cc at once" is a local setting of the receiving PC; the keeping PC never hears of it', async () => {
  const { net, alice, bob, roomId } = await pair();
  // bob's session, on a PC that does not keep the room.
  const set = await bob.svc.updateSession(roomId, 'b1', { ccImmediate: true }) as Rec;
  assert.equal(set.ok, true, JSON.stringify(set));
  await net.idle();
  const onAlice = (await alice.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.ok(!JSON.stringify(onAlice.sessions).includes('ccImmediate'));
  const onBob = (await bob.svc.getRoom(roomId, {}) as Rec).room as Rec;
  assert.equal((onBob.sessions as Rec[]).find((s) => s.sessionKey === 'b1')!.ccImmediate, true);
  await alice.svc.postFromSession('a1', '결제팀', '참고', [], undefined, ['@bob::api']);
  await net.idle();
  assert.equal(texts(bob, 'b1').length, 1);
  assert.match(texts(bob, 'b1')[0]!, /참고$/u);
});

test('FR-MSG-040 AC-10: a person\'s message is pasted at once even as cc', async () => {
  const { net, alice, bob } = await pair();
  const sent = await alice.svc.postFromUi((alice.svc.state().rooms[0] as unknown as Rec).id as string, '참고로 보세요', { cc: ['@bob::api'] }) as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await net.idle();
  assert.equal(texts(bob, 'b1').length, 1);
});

test('FR-MSG-040 AC-2: to and cc on one target is "to"; a text @mention and cc on one target is "cc"', async () => {
  const { net, alice, bob, roomId } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '둘 다', ['@alice::worker'], undefined, ['@alice::worker']);
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 1);
  assert.deepEqual((await log(alice, roomId)).at(-1)!.cc ?? [], []);
  await bob.svc.postFromSession('b1', '결제팀', '@alice::worker 참고만', [], undefined, ['@alice::worker']);
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 1);
  assert.deepEqual((await log(alice, roomId)).at(-1)!.cc, ['alice::a1']);
});

test('FR-MSG-040 AC-8: room.history says forYou and takes what it returned out of the kept cc', async () => {
  const { net, alice, bob } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '참고', [], undefined, ['@alice::worker']);
  await bob.svc.postFromSession('b1', '결제팀', '확인 @alice::lead');
  await net.idle();
  const history = alice.svc.historyForSession('a1', '결제팀', { limit: 2 }) as Rec;
  const messages = history.messages as Rec[];
  assert.equal(messages[0]!.forYou, 'cc');
  assert.equal(messages[1]!.forYou, undefined);
  assert.equal(alice.svc.roomsForSession('a1')[0]!.pendingCc, 0);
  await bob.svc.postFromSession('b1', '결제팀', '이제 수신 @alice::worker');
  await net.idle();
  assert.deepEqual(texts(alice, 'a1').map((t) => t.includes('참조 ')), [false]);
});

test('FR-MSG-040 AC-11: kept cc does not count toward the backlog summary', async () => {
  const { net, alice, bob } = await pair();
  for (let i = 0; i < 6; i += 1) await bob.svc.postFromSession('b1', '결제팀', `참고 ${i}`, [], undefined, ['@alice::worker']);
  await net.idle();
  assert.deepEqual(texts(alice, 'a1'), []);
  await bob.svc.postFromSession('b1', '결제팀', '수신 하나 @alice::worker');
  await net.idle();
  const got = texts(alice, 'a1');
  assert.equal(got.length, 2);
  assert.match(got[0]!, /수신 하나/u);
  assert.match(got[1]!, /^\[BG-ROOM:결제팀 \| 참조 6건\] /u);
});

test('FR-MSG-040 AC-13: a message whose cc an older PC lost is pasted at once; the keeping PC keeps only cc inside to', async () => {
  const { net, alice, bob, roomId } = await pair();
  // As an older keeping PC forwards it: to names the session, cc is gone.
  await bob.svc.postFromSession('b1', '결제팀', '옛 PC 경유 @alice::worker');
  await net.idle();
  assert.equal(texts(alice, 'a1').length, 1);
  // A member post as a newer member sends it: cc outside to is dropped by the keeping PC.
  const posted = await callRoomPeerTool(alice.svc, 'buildergate.room.peer.post', {
    roomId,
    message: { clientMsgId: 'cm_cccompat00001', at: new Date(net.clock).toISOString(), from: { node: 'bob', sessionKey: 'b1', kind: 'agent' },
      to: ['alice::a1'], cc: ['alice::a1', 'alice::a2'], text: '호환' },
  }, { type: 'mcp-peer', peer: 'bob' }) as Rec;
  assert.equal(posted.ok, true, JSON.stringify(posted));
  await net.idle();
  assert.deepEqual((await log(alice, roomId)).at(-1)!.cc, ['alice::a1']);
});

test('FR-MSG-040 AC-14: cc counts as unread, not as a mention', async () => {
  const { net, alice, bob } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '참고', [], undefined, ['@alice::worker']);
  await net.idle();
  const room = alice.svc.state().rooms[0] as unknown as Rec;
  assert.equal(room.unread, 1);
  assert.equal(room.mention, 0);
});

test('FR-MSG-040 AC-4: kept cc survives a restart (saved in the room state)', async () => {
  const { net, alice, bob, roomId } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '참고', [], undefined, ['@alice::worker']);
  await net.idle();
  const loaded = await alice.store.load();
  const meta = loaded.rooms.find((record) => record.room.id === roomId)!.meta as unknown as Rec;
  assert.deepEqual(Object.keys(meta.ccPending as Rec), ['a1']);
});

test('FR-MSG-040 AC-15: room.send tells agents to use cc only for notices that may wait', () => {
  const schema = MCP_ROOM_TOOL_SCHEMAS['buildergate.room.send'] as { properties: Record<string, { description?: string }> };
  assert.ok(schema.properties.cc, 'cc argument');
  for (const text of [MCP_ROOM_TOOL_DESCRIPTIONS['buildergate.room.send'], schema.properties.cc!.description ?? '']) {
    assert.match(text, /may wait/u);
    assert.match(text, /merge stop/u);
  }
  assert.match(MCP_ROOM_TOOL_DESCRIPTIONS['buildergate.room.send'], /cc alone reaches only the cc sessions/u);
});

test('FR-MSG-040 AC-16: the head of a pasted message shows cc apart', () => {
  const room: Room = {
    id: 'rm_1', name: '결제팀', hostNode: 'alice', createdBy: 'alice', createdAt: '2026-11-07T00:00:00.000Z',
    settings: { invitePolicy: 'auto', holdLimit: 20 }, people: [],
    sessions: [
      { id: 'alice::s1', node: 'alice', sessionKey: 's1', name: 'worker', enter: true, pasteAll: false },
      { id: 'alice::s2', node: 'alice', sessionKey: 's2', name: 'lead', enter: true, pasteAll: false },
    ],
    agentRun: 0, held: false, lastSeq: 0,
  };
  const message = { seq: 1, clientMsgId: 'm1', roomId: 'rm_1', at: '2026-11-07T00:00:00.000Z', from: { node: 'bob', kind: 'human' as const },
    to: ['alice::s1', 'alice::s2'], cc: ['alice::s2'], text: 'x' };
  assert.equal(formatPrefix(room, message, 'alice'), '[BG-ROOM:결제팀 | bob → @worker (참조 @lead)] ');
});

test('FR-MSG-040 AC-5: the kept cc stays kept until its bundle is written — a refused bundle keeps it, also over a restart', async () => {
  const { net, alice, bob, roomId } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '참고', [], undefined, ['@alice::worker']);
  await net.idle();
  alice.refusePaste.set('a1', 'AGENT_NOT_READY');
  await bob.svc.postFromSession('b1', '결제팀', '수신 @alice::worker');
  await net.idle();
  assert.equal(alice.svc.roomsForSession('a1')[0]!.pendingCc, 1, 'not written: still kept');
  const saved = (await alice.store.load()).rooms.find((record) => record.room.id === roomId)!.meta as unknown as Rec;
  assert.equal(((saved.ccPending as Rec).a1 as unknown[]).length, 1, 'kept on disk, so a restart keeps it');
  alice.refusePaste.delete('a1');
  await alice.svc.tick();
  await net.idle();
  assert.equal(alice.svc.roomsForSession('a1')[0]!.pendingCc, 0);
  assert.equal(texts(alice, 'a1').filter((text) => text.includes('| 참조 1건]')).length, 1, 'the bundle once');
});

test('FR-MSG-040 AC-8: a whole-room message says forYou "to"', async () => {
  const { net, alice, bob } = await pair();
  await bob.svc.postFromSession('b1', '결제팀', '모두 보세요');
  await net.idle();
  const messages = (alice.svc.historyForSession('a1', '결제팀', { limit: 1 }) as Rec).messages as Rec[];
  assert.equal(messages[0]!.forYou, 'to');
});

test('FR-MSG-040 AC-13: a cc that is not a list of strings (another PC) is read as no cc, not a crash', () => {
  const room: Room = {
    id: 'rm_1', name: '결제팀', hostNode: 'alice', createdBy: 'alice', createdAt: '2026-11-07T00:00:00.000Z',
    settings: { invitePolicy: 'auto', holdLimit: 20 }, people: [],
    sessions: [{ id: 'alice::s1', node: 'alice', sessionKey: 's1', name: 'worker', enter: true, pasteAll: false }],
    agentRun: 0, held: false, lastSeq: 0,
  };
  const message = { seq: 1, clientMsgId: 'm1', roomId: 'rm_1', at: '2026-11-07T00:00:00.000Z', from: { node: 'bob', sessionKey: 'b1', kind: 'agent' as const },
    to: ['alice::s1'], cc: 5 as unknown as string[], text: 'x' };
  assert.equal(keptAsCc(message, 'alice::s1', true), false);
  assert.equal(formatPrefix(room, message, 'alice'), '[BG-ROOM:결제팀 | bob::b1 → @worker] ');
});
