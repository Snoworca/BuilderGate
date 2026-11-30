import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
type Rec = Record<string, unknown>;
const MINUTE = 60_000;
const count = (s: FakeServer, k: string, t: string) => s.pastes.filter((p) => p.sessionKey === k && p.text.includes(t)).length;

async function trio() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }, { sessionKey: 'b2', name: 'helper' }]);
  net.befriend('alice', 'bob');
  return { net, alice, bob };
}
async function roomWithBob(net: FakeNetwork, alice: FakeServer, bob: FakeServer) {
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const invite = bob.svc.state().invites[0]!;
  const acc = await bob.svc.acceptInvite(invite.id, { sessions: ['b1', 'b2'], personOnly: false }) as Rec;
  assert.equal(acc.ok, true, JSON.stringify(acc));
  await net.idle();
  return roomId;
}

test('R3-003 normal: transfer to bob, restart bob within 30 min -> no double paste', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  for (let i = 0; i < 3; i += 1) await alice.svc.postFromUi(roomId, `이전글${i}`);
  await net.idle();
  const before = ['b1', 'b2'].map((k) => [0, 1, 2].map((i) => count(bob, k, `이전글${i}`)));
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  net.clock += MINUTE;
  const bob2 = await net.add('bob', bob.sessions, bob.store);
  await bob2.svc.postFromUi(roomId, '재시작 트리거');
  await alice.svc.postFromUi(roomId, '앨리스 트리거');
  await net.idle();
  const after = ['b1', 'b2'].map((k) => [0, 1, 2].map((i) => count(bob2, k, `이전글${i}`)));
  console.log('R3-003 normal before', JSON.stringify(before), 'after restart', JSON.stringify(after), 'bob2 pastes', JSON.stringify(bob2.pastes.map((p) => [p.sessionKey, p.text.slice(0, 40)])));
  assert.deepEqual(after, [[0, 0, 0], [0, 0, 0]]);
});

test('R3-003 gap: bob misses a deliver, then adopt, restart within 30 min', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.dropTools.add('buildergate.room.peer.deliver');
  net.dropTools.add('buildergate.room.peer.sync');
  await alice.svc.postFromUi(roomId, '놓친글');
  await net.idle();
  net.dropTools.delete('buildergate.room.peer.deliver');
  net.dropTools.delete('buildergate.room.peer.sync');
  const beforeAdopt = ['b1', 'b2'].map((k) => count(bob, k, '놓친글'));
  const hadIt = ((await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).some((m) => m.text === '놓친글');
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  const afterAdopt = ['b1', 'b2'].map((k) => count(bob, k, '놓친글'));
  net.clock += MINUTE;
  const bob2 = await net.add('bob', bob.sessions, bob.store);
  await bob2.svc.postFromUi(roomId, '재시작 트리거');
  await net.idle();
  const afterRestart = ['b1', 'b2'].map((k) => count(bob2, k, '놓친글'));
  console.log('R3-003 gap: bob had msg before adopt', hadIt, 'pastes before adopt', beforeAdopt, 'after adopt (no restart)', afterAdopt, 'after restart', afterRestart, 'alice a1', count(alice, 'a1', '놓친글'));
});

test('R3-004: message posted between join answer and fetchHistory', async () => {
  const { net, alice, bob } = await trio();
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const orig = alice.svc.peerSync.bind(alice.svc);
  let fired = false;
  (alice.svc as unknown as { peerSync: typeof orig }).peerSync = async (from: string, args: Rec) => {
    if (!fired && from === 'bob') { fired = true; await alice.svc.postFromUi(roomId, '경합글'); }
    return orig(from, args);
  };
  const invite = bob.svc.state().invites[0]!;
  const acc = await bob.svc.acceptInvite(invite.id, { sessions: ['b1', 'b2'], personOnly: false }) as Rec;
  assert.equal(acc.ok, true);
  await net.idle();
  await alice.svc.postFromUi(roomId, '다음글');
  await net.idle();
  const log = ((await bob.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).map((m) => m.text);
  const res = { fired, inBobLog: log.includes('경합글'), b1: count(bob, 'b1', '경합글'), b2: count(bob, 'b2', '경합글'), b1next: count(bob, 'b1', '다음글') };
  net.clock += MINUTE;
  const bob2 = await net.add('bob', bob.sessions, bob.store);
  await alice.svc.postFromUi(roomId, '재시작 뒤 글');
  await net.idle();
  console.log('R3-004', JSON.stringify(res), 'after restart b1', count(bob2, 'b1', '경합글'));
  assert.equal(res.b1, 1, 'race message never pasted into b1');
});

test('R3-002: oversized settled from continueRoom; does the next settle evict entries older than 30 min?', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  for (let i = 0; i < 2100; i += 1) await alice.svc.postFromUi(roomId, `m${i}`);
  await net.idle();
  const continued = await alice.svc.continueRoom(roomId) as Rec;
  const newId = (continued.room as Rec).id as string;
  await net.idle();
  const size = async () => (await alice.store.load()).rooms.find((x) => x.room.id === newId)!.meta.settled?.length;
  const s0 = await size();
  alice.pastes.length = 0;
  await alice.svc.postFromUi(newId, '30분 안 새 글');
  await net.idle();
  const s1 = await size();
  net.clock += 31 * MINUTE;
  await alice.svc.postFromUi(newId, '31분 뒤 새 글');
  await net.idle();
  const s2 = await size();
  const restarted = await net.add('alice', alice.sessions, alice.store);
  await restarted.svc.postFromUi(newId, '재시작 뒤');
  await net.idle();
  const repasted = restarted.pastes.filter((p) => /\bm\d+\b/.test(p.text)).length;
  console.log('R3-002 settled sizes: after continue', s0, 'after settle <30min', s1, 'after settle >30min', s2, 'pastes of new posts', alice.pastes.length, 'old copied re-pasted after restart', repasted, 'restarted pastes', restarted.pastes.length);
  assert.ok((s2 ?? 0) <= 2000);
  assert.equal(repasted, 0);
});
