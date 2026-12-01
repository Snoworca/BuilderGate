// FR-MSG-023: leaving a room whose storage PC cannot be reached ends here at once; the storage PC is told
// when it can be reached again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';

type Rec = Record<string, unknown>;

async function trio() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'tester' }]);
  net.befriend('alice', 'bob');
  net.befriend('bob', 'carol');
  return { net, alice, bob, carol };
}

async function roomWithBob(net: FakeNetwork, alice: FakeServer, bob: FakeServer) {
  const created = await alice.svc.createRoom({ name: '결제팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const accepted = await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  return roomId;
}

async function hostRoom(alice: FakeServer, roomId: string) {
  const view = await alice.svc.getRoom(roomId, {}) as Rec;
  return {
    people: ((view.room as Rec).people as Rec[]).map((p) => p.node),
    left: (view.messages as Rec[]).filter((m) => (m.system as Rec | undefined)?.event === 'left').length,
  };
}

const leaveCalls = (net: FakeNetwork, from: string) =>
  net.calls.filter((c) => c.from === from && c.tool === 'buildergate.room.peer.member' && c.args.op === 'leave').length;

// @req FR-MSG-023 AC-1 AC-2 AC-3
test('FR-MSG-023 AC-1..AC-3: leaving while the storage PC is off ends here at once; the storage PC is told once when it is back', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  assert.deepEqual(await bob.svc.leave(roomId), { ok: true });
  assert.equal(bob.svc.state().rooms.length, 0, 'the room is gone from the list');
  await bob.svc.tick();
  await net.idle();

  net.online.add('alice');
  bob.pastes.length = 0;
  // A message the storage PC pushes before it hears of the leave is not pasted here.
  assert.equal((await alice.svc.postFromUi(roomId, '@bob::api 아직 있나요') as Rec).ok, true);
  await net.idle();
  assert.deepEqual(bob.pastes, []);
  assert.deepEqual((await hostRoom(alice, roomId)).people, ['alice', 'bob'], 'the storage PC has not heard yet');

  await bob.svc.tick();
  await net.idle();
  assert.deepEqual(await hostRoom(alice, roomId), { people: ['alice'], left: 1 });
  const told = leaveCalls(net, 'bob');
  await bob.svc.tick();
  await net.idle();
  assert.equal(leaveCalls(net, 'bob'), told, 'the leave is not sent again once it went through');
  assert.equal((await hostRoom(alice, roomId)).left, 1);
  assert.equal(bob.svc.state().rooms.length, 0);
  assert.deepEqual(bob.pastes, []);
});

// @req FR-MSG-023 AC-3
test('FR-MSG-023 AC-3: the link coming up tells the storage PC without waiting for the next tick', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  assert.equal((await bob.svc.leave(roomId) as Rec).ok, true);
  net.online.add('alice');
  bob.svc.onLinkConnected('alice');
  await net.idle();
  assert.deepEqual(await hostRoom(alice, roomId), { people: ['alice'], left: 1 });
});

// @req FR-MSG-023 AC-4
test('FR-MSG-023 AC-4: the room link to a storage PC that is not a contact is kept until the leave is told', async () => {
  const { net, alice, bob, carol } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.equal((await bob.svc.invite(roomId, { people: ['carol'] }) as Rec).ok, true);
  await net.idle();
  assert.equal((await carol.svc.acceptInvite(carol.svc.state().invites[0]!.id, { sessions: ['c1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  net.link('alice', 'carol');
  net.online.delete('alice');
  assert.equal((await carol.svc.leave(roomId) as Rec).ok, true);
  assert.deepEqual(carol.dropped, [], 'the link stays: the leave still has to go over it');
  net.online.add('alice');
  await carol.svc.tick();
  await net.idle();
  assert.deepEqual((await hostRoom(alice, roomId)).people, ['alice', 'bob']);
  assert.deepEqual(carol.dropped, ['alice']);
});

// @req FR-MSG-023 AC-5
test('FR-MSG-023 AC-5: a leave not told yet survives a restart', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  assert.equal((await bob.svc.leave(roomId) as Rec).ok, true);
  await net.idle();
  const bob2 = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  assert.equal(bob2.svc.state().rooms.length, 0);
  net.online.add('alice');
  await bob2.svc.tick();
  await net.idle();
  assert.deepEqual(await hostRoom(alice, roomId), { people: ['alice'], left: 1 });
});

// @req FR-MSG-023 AC-6
test('FR-MSG-023 AC-6: with the storage PC on, leaving reaches it at once and nothing is left to tell', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  assert.deepEqual(await bob.svc.leave(roomId), { ok: true });
  await net.idle();
  assert.deepEqual(await hostRoom(alice, roomId), { people: ['alice'], left: 1 });
  await bob.svc.tick();
  await net.idle();
  assert.equal(leaveCalls(net, 'bob'), 1);
});

// @req FR-MSG-023 AC-7
test('FR-MSG-023 AC-7: what was written while the storage PC was off reaches it before the leave', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.online.delete('alice');
  assert.equal((await bob.svc.postFromUi(roomId, '나가기 전에 남깁니다') as Rec).status, 'waiting-host');
  assert.deepEqual(await bob.svc.leave(roomId), { ok: true });
  net.online.add('alice');
  await bob.svc.tick();
  await net.idle();
  const view = await alice.svc.getRoom(roomId, {}) as Rec;
  const lines = (view.messages as Rec[]).map((m) => (m.system as Rec | undefined)?.event ?? m.text);
  assert.deepEqual(lines.slice(-2), ['나가기 전에 남깁니다', 'left']);
  assert.deepEqual(await bob.store.readOutbox(roomId), []);
});

// @req FR-MSG-023 AC-8
test('FR-MSG-023 AC-8: a room moved meanwhile to a storage PC that is not a contact is still left', async () => {
  const { net, alice, bob, carol } = await trio();
  const dave = await net.add('dave', [{ sessionKey: 'd1', name: 'ops' }]);
  net.befriend('alice', 'dave');
  const roomId = await roomWithBob(net, alice, bob);
  assert.equal((await alice.svc.invite(roomId, { people: ['dave'] }) as Rec).ok, true);
  await net.idle();
  assert.equal((await dave.svc.acceptInvite(dave.svc.state().invites[0]!.id, { sessions: ['d1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  assert.equal((await bob.svc.invite(roomId, { people: ['carol'] }) as Rec).ok, true);
  await net.idle();
  assert.equal((await carol.svc.acceptInvite(carol.svc.state().invites[0]!.id, { sessions: ['c1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  net.link('alice', 'carol');
  net.link('dave', 'carol');
  net.links.delete('alice|carol');
  assert.deepEqual(await carol.svc.leave(roomId), { ok: true });
  assert.equal((await alice.svc.transfer(roomId, 'dave') as Rec).ok, true);
  await net.idle();
  net.link('alice', 'carol');
  for (let i = 0; i < 3; i += 1) { await carol.svc.tick(); await net.idle(); }
  assert.ok(carol.roomLinks.some((l) => l.hostNode === 'dave'), 'the ticket to the new storage PC was used');
  const people = (((await dave.svc.getRoom(roomId, {}) as Rec).room as Rec).people as Rec[]).map((p) => p.node);
  assert.ok(!people.includes('carol'), JSON.stringify(people));
});

// @req FR-MSG-023 AC-9
test('FR-MSG-023 AC-9: a server whose leave is not told yet does not become the storage PC', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  net.dropTools.add('buildergate.room.peer.member');
  assert.deepEqual(await bob.svc.leave(roomId), { ok: true });
  const moved = await alice.svc.transfer(roomId, 'bob') as Rec;
  assert.equal(moved.ok, false, JSON.stringify(moved));
  assert.equal(((await alice.svc.getRoom(roomId, {}) as Rec).room as Rec).hostNode, 'alice');
});

// @req FR-MSG-023 AC-10
test('FR-MSG-023 AC-10: a storage PC that answers but no longer has the room does not keep this server in it', async () => {
  const { net, alice, bob } = await trio();
  const roomId = await roomWithBob(net, alice, bob);
  (alice.svc as unknown as { records: Map<string, unknown> }).records.delete(roomId);
  assert.deepEqual(await bob.svc.leave(roomId), { ok: true });
  assert.equal(bob.svc.state().rooms.length, 0);
  const calls = net.calls.length;
  await bob.svc.tick();
  await net.idle();
  assert.equal(net.calls.filter((c, i) => i >= calls && c.from === 'bob' && c.args.roomId === roomId).length, 0, 'nothing is left to tell');
});

// A refusal that is not "unreachable" is still an error and the room stays.
test('FR-MSG-023 AC-1 boundary: a room that is not here cannot be left', async () => {
  const { bob } = await trio();
  assert.deepEqual(await bob.svc.leave('rm_missing'), { ok: false, code: 'ROOM_NOT_FOUND' });
});
