// FR-MSG-018 (server parts): joining a room whose participants are not my contacts — who the dialog lists, the
// acceptance card of each existing participant, connection codes relayed by the storage PC, per-person progress.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { joinContactCandidates } from './roomService.js';

type Rec = Record<string, unknown>;
type Person = { node: string; state: string; reason?: string };

/**
 * hong keeps the room and created it; lee and kim joined. lee is park's only contact, so hong and kim are not.
 * park is invited by lee and gets the invitation with the participant list.
 */
async function team() {
  const net = new FakeNetwork();
  const hong = await net.add('hong', [{ sessionKey: 'h1', name: 'api' }]);
  const lee = await net.add('lee', [{ sessionKey: 'l1', name: 'web' }]);
  const kim = await net.add('kim', [{ sessionKey: 'k1', name: 'auth' }]);
  const park = await net.add('park', [{ sessionKey: 'p1', name: 'review' }]);
  net.befriend('hong', 'lee');
  net.befriend('hong', 'kim');
  net.befriend('lee', 'park');
  const roomId = await roomOf(net, hong, [lee, kim], '로그인 API 변경');
  return { net, hong, lee, kim, park, roomId };
}

async function roomOf(net: FakeNetwork, host: FakeServer, members: FakeServer[], name: string): Promise<string> {
  const created = await host.svc.createRoom({ name, sessions: [], people: members.map((member) => member.name) }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  for (const member of members) {
    const invite = member.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
    const accepted = await member.svc.acceptInvite(invite.id, { personOnly: true, contacts: 'skip' } as never) as Rec;
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
  }
  await net.idle();
  return roomId;
}

async function inviteFromLee(net: FakeNetwork, lee: FakeServer, park: FakeServer, roomId: string) {
  const invited = await lee.svc.invite(roomId, { people: ['park'] }) as Rec;
  assert.equal(invited.ok, true, JSON.stringify(invited));
  await net.idle();
  const invite = park.svc.state().invites.find((candidate) => candidate.room.id === roomId);
  assert.ok(invite, 'park has the invitation');
  return invite!;
}

/** park joins from lee's invitation and answers the contacts dialog with `contacts`. */
async function parkJoins(contacts: 'add' | 'skip' | undefined) {
  const world = await team();
  const invite = await inviteFromLee(world.net, world.lee, world.park, world.roomId);
  const accepted = await world.park.svc.acceptInvite(invite.id, { personOnly: true, ...(contacts ? { contacts } : {}) } as never) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await world.net.idle();
  return world;
}

async function joinContactsOf(server: FakeServer, roomId: string): Promise<{ candidates: string[]; people: Person[]; noticeClosed?: boolean }> {
  const view = await server.svc.getRoom(roomId, {}) as Rec;
  assert.equal(view.ok, true, JSON.stringify(view));
  return view.joinContacts as { candidates: string[]; people: Person[]; noticeClosed?: boolean };
}

function personOf(people: Person[], node: string): Person | undefined {
  return people.find((person) => person.node === node);
}

/** Every server runs one sync round, the way the 5-second loop does. */
async function syncAll(net: FakeNetwork) {
  for (const server of net.servers.values()) await server.svc.tick();
  await net.idle();
}

function joinCards(server: FakeServer): Array<{ newcomer: string; roomId: string }> {
  return (server.svc.state() as unknown as { joinCards: Array<{ newcomer: string; roomId: string }> }).joinCards;
}

// @req FR-MSG-018 AC-1 AC-14
test('FR-MSG-018 AC-1, AC-14: an invitation from a contact lists the joined participants who are not my contacts, before the join', async () => {
  const { net, lee, park, roomId } = await team();
  const invite = await inviteFromLee(net, lee, park, roomId);
  assert.deepEqual((invite as unknown as { contactCandidates: string[] }).contactCandidates, ['hong', 'kim'], 'lee is a contact; hong and kim are not');
});

// @req FR-MSG-018 AC-1
test('FR-MSG-018 AC-1: joining by an invite code (no participant list) lists the non-contacts right after the join', async () => {
  const { net, hong, park, roomId } = await team();
  const code = await hong.svc.inviteCode(roomId) as Rec;
  const payload = JSON.parse(Buffer.from(String(code.code).slice(5), 'base64url').toString('utf8')) as Rec;
  const redeemed = await park.svc.redeemInvite(payload) as Rec;
  const invite = redeemed.invite as Rec;
  assert.deepEqual(invite.contactCandidates ?? [], [], 'a code carries no participants: nothing to ask before the join');
  const accepted = await park.svc.acceptInvite(String(invite.id), { personOnly: true }) as Rec;
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  await net.idle();
  assert.deepEqual((await joinContactsOf(park, roomId)).candidates.sort(), ['hong', 'kim'], 'lee is already a contact');
});

// @req FR-MSG-018 AC-1
test('FR-MSG-018 AC-1: joining from the public-room list lists the non-contacts right after the join', async () => {
  const net = new FakeNetwork();
  const hong = await net.add('hong', []);
  const kim = await net.add('kim', []);
  const park = await net.add('park', []);
  net.befriend('hong', 'kim');
  net.befriend('hong', 'park');
  const roomId = await roomOf(net, hong, [kim], '공개');
  await net.idle();
  assert.ok((park.svc.state().directory ?? []).some((entry) => entry.roomId === roomId), 'park sees the public room');
  const joined = await park.svc.joinPublic(roomId, 'hong') as Rec;
  assert.equal(joined.ok, true, JSON.stringify(joined));
  await net.idle();
  assert.deepEqual((await joinContactsOf(park, roomId)).candidates, ['kim'], 'hong is a contact; kim is not');
});

// @req FR-MSG-018 AC-13
test('FR-MSG-018 AC-13: alone in a room, there is nobody to list', () => {
  const none = { isContact: () => false, removed: [] as string[] };
  assert.deepEqual(joinContactCandidates(['park'], 'park', none), []);
  assert.deepEqual(joinContactCandidates(['park', 'kim'], 'PARK', none), ['kim'], 'myself compared without case');
  assert.deepEqual(joinContactCandidates(['park', 'kim', 'lee'], 'park', { isContact: (node) => node === 'lee', removed: ['KIM'] }), [], 'contacts and removed people, without case');
});

// @req FR-MSG-018 AC-13
test('FR-MSG-018 AC-13: no dialog when every other participant is a contact, when I am alone, or a second time for the room', async () => {
  const { net, hong, lee, roomId } = await team();
  assert.deepEqual((await joinContactsOf(lee, roomId)).candidates, [], 'lee joined with the dialog answered');
  const alone = await hong.svc.createRoom({ name: '혼자', sessions: [], people: [] }) as Rec;
  assert.deepEqual((await joinContactsOf(hong, String((alone.room as Rec).id))).candidates, [], 'alone in the room');

  const { park, roomId: second } = await parkJoins(undefined);
  assert.deepEqual((await joinContactsOf(park, second)).candidates, ['hong', 'kim'], 'first open asks');
  assert.deepEqual(await park.svc.answerJoinContacts(second, 'skip'), { ok: true });
  assert.deepEqual((await joinContactsOf(park, second)).candidates, [], 'answered once: not asked again');

  const net2 = new FakeNetwork();
  const a = await net2.add('a', []);
  const b = await net2.add('b', []);
  net2.befriend('a', 'b');
  const room = await roomOf(net2, a, [], '둘');
  await a.svc.invite(room, { people: ['b'] });
  await net2.idle();
  const invite = b.svc.state().invites[0]!;
  assert.deepEqual((invite as unknown as { contactCandidates: string[] }).contactCandidates, [], 'everyone already a contact');
  await b.svc.acceptInvite(invite.id, { personOnly: true });
  await net2.idle();
  assert.deepEqual((await joinContactsOf(b, room)).candidates, []);
  void net;
});

// @req FR-MSG-018 AC-14
test('FR-MSG-018 AC-14: the list leaves out people still invited or waiting for approval and contacts I removed; a room joined before the change asks on first open', async () => {
  const world = await team();
  const { net, hong, lee, park, roomId } = world;
  const dave = await net.add('dave', []);
  net.befriend('hong', 'dave');
  net.online.delete('dave');
  await hong.svc.invite(roomId, { people: ['dave'] });
  await net.idle();
  park.removed.push('kim');
  const invite = await inviteFromLee(net, lee, park, roomId);
  assert.deepEqual((invite as unknown as { contactCandidates: string[] }).contactCandidates, ['hong'], 'dave is only invited; kim was removed by park');
  await park.svc.acceptInvite(invite.id, { personOnly: true });
  await net.idle();
  // Joined without an answer, like a room joined before this change: the first open asks.
  assert.deepEqual((await joinContactsOf(park, roomId)).candidates, ['hong']);
  // The creator answered at creation: later non-contacts are asked on their own screens, not mine.
  assert.deepEqual((await joinContactsOf(hong, roomId)).candidates, []);
  void dave;
});

// @req FR-MSG-018 AC-3 AC-4 AC-8
test('FR-MSG-018 AC-3, AC-4, AC-8: each existing participant accepts once before any code; the storage PC relays the code unopened and itself adds over its connection', async () => {
  const { net, hong, kim, park, roomId } = await parkJoins('add');
  const logBefore = (await park.svc.getRoom(roomId, {}) as { messages: unknown[] }).messages.length;
  assert.deepEqual(park.participantAdds.sort(), ['hong', 'kim'], 'the Add click is park\'s consent to each person');
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'kim sees an acceptance card');
  assert.deepEqual(joinCards(hong).map((card) => card.newcomer), ['park'], 'hong, the storage PC, sees one too');
  assert.deepEqual(kim.codes, [], 'no code before kim accepts');
  assert.deepEqual(hong.codes, []);
  let people = (await joinContactsOf(park, roomId)).people;
  assert.equal(personOf(people, 'kim')?.state, 'waiting');
  assert.equal(personOf(people, 'hong')?.state, 'waiting');

  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true });
  assert.equal(kim.codes.length, 1, 'kim makes its code right after accepting');
  await syncAll(net);
  assert.deepEqual(park.redeemed, kim.codes, 'park redeems exactly the code kim made: hong passed it on unopened');
  await syncAll(net);
  people = (await joinContactsOf(park, roomId)).people;
  assert.equal(personOf(people, 'kim')?.state, 'done');

  assert.deepEqual(await hong.svc.decideJoinCard('park', true), { ok: true });
  await syncAll(net);
  assert.deepEqual(hong.codes, [], 'the storage PC uses its existing connection to park, not a code');
  assert.ok(hong.participantAdds.includes('park'));
  people = (await joinContactsOf(park, roomId)).people;
  assert.equal(personOf(people, 'hong')?.state, 'done');
  assert.equal(net.contact('park', 'hong'), true);
  assert.deepEqual(joinCards(kim), [], 'the card is gone once answered');

  const logAfter = (await park.svc.getRoom(roomId, {}) as { messages: unknown[] }).messages.length;
  assert.equal(logAfter, logBefore, 'nothing is written to the room log');
});

// @req FR-MSG-018 AC-6
test('FR-MSG-018 AC-6: a participant who declines shows as declined to the newcomer, and that person cannot be retried', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  assert.deepEqual(await kim.svc.decideJoinCard('park', false), { ok: true });
  await syncAll(net);
  const person = personOf((await joinContactsOf(park, roomId)).people, 'kim');
  assert.equal(person?.state, 'declined');
  assert.equal((await park.svc.retryJoinContact(roomId, 'kim') as Rec).ok, false, 'asking again goes through the contacts dialog');
  assert.deepEqual(kim.codes, []);
});

// @req FR-MSG-018 AC-7 AC-8
test('FR-MSG-018 AC-7, AC-8: a connection that does not come up in 20 seconds fails with its reason, and Retry asks that person only, without a new card', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  park.redeemOutcome = 'pending';
  park.linkErrors.set('kim', 'LAN_ADDRESS_DENIED');
  await syncAll(net);
  await kim.svc.decideJoinCard('park', true);
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'connecting');
  net.clock += 19_000;
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'connecting', 'still inside 20 seconds');
  net.clock += 2_000;
  await syncAll(net);
  const failed = personOf((await joinContactsOf(park, roomId)).people, 'kim');
  assert.deepEqual({ state: failed?.state, reason: failed?.reason }, { state: 'failed', reason: 'LAN_ADDRESS_DENIED' });
  assert.deepEqual(park.withdrawn, ['kim'], 'the link that never connected is taken back, so kim stays not a contact');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'hong')?.state, 'waiting', 'hong is not touched');

  park.redeemOutcome = 'connect';
  const callsBeforeRetry = net.calls.length;
  assert.deepEqual(await park.svc.retryJoinContact(roomId, 'kim'), { ok: true });
  await syncAll(net);
  await syncAll(net);
  assert.deepEqual(joinCards(kim), [], 'kim already accepted park: no second card');
  assert.equal(kim.codes.length, 2, 'a fresh code for the retry');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
  const asks = net.calls.slice(callsBeforeRetry)
    .filter((call) => call.from === 'park' && call.tool === 'buildergate.room.peer.contact' && (call.args.letter as Rec).kind === 'ask');
  assert.deepEqual(asks.map((call) => (call.args.letter as Rec).nodes), [['kim']], 'the retry asks kim alone, once');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: a connection that times out with no known cause reads as unreachable', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  park.redeemOutcome = 'pending';
  await syncAll(net);
  await kim.svc.decideJoinCard('park', true);
  await syncAll(net);
  net.clock += 21_000;
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.reason, 'UNREACHABLE');
});

// @req FR-MSG-018 AC-7 AC-12
test('FR-MSG-018 AC-7, AC-12: a participant whose PC is off shows as PC off, gets the card when it comes back, and the newcomer is not asked again', async () => {
  const world = await team();
  const { net, lee, kim, park, roomId } = world;
  net.online.delete('kim');
  const invite = await inviteFromLee(net, lee, park, roomId);
  await park.svc.acceptInvite(invite.id, { personOnly: true, contacts: 'add' } as never);
  await net.idle();
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'offline');
  assert.equal((await park.svc.retryJoinContact(roomId, 'kim') as Rec).ok, false, 'PC off is not a failure: no retry');

  net.online.add('kim');
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'the card arrives when kim reconnects to the storage PC');
  await syncAll(net);
  const view = await joinContactsOf(park, roomId);
  assert.equal(personOf(view.people, 'kim')?.state, 'waiting');
  assert.deepEqual(view.candidates, [], 'park is not asked again');
});

// @req FR-MSG-018 AC-11 AC-16
test('FR-MSG-018 AC-16: when only the newcomer receives company-network connections, the participant dials the newcomer\'s code', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  kim.lanOn = false;
  await syncAll(net);
  await kim.svc.decideJoinCard('park', true);
  await syncAll(net);
  await syncAll(net);
  assert.deepEqual(kim.codes, []);
  assert.equal(park.codes.length, 1, 'park makes the code instead');
  assert.deepEqual(kim.redeemed, park.codes, 'kim dials park with it');
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-11
test('FR-MSG-018 AC-11: with neither side receiving, the person fails as receiving off and is retried by itself when the participant turns receiving on', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  kim.lanOn = false;
  park.lanOn = false;
  await syncAll(net);
  await kim.svc.decideJoinCard('park', true);
  await syncAll(net);
  await syncAll(net);
  const failed = personOf((await joinContactsOf(park, roomId)).people, 'kim');
  assert.deepEqual({ state: failed?.state, reason: failed?.reason }, { state: 'failed', reason: 'PEER_RECEIVING_OFF' });

  kim.lanOn = true;
  await syncAll(net);
  await syncAll(net);
  assert.equal(kim.codes.length, 1, 'kim answers again with a code once receiving is on');
  assert.deepEqual(park.redeemed, kim.codes);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-15
test('FR-MSG-018 AC-15: the acceptance card shows once per person across rooms and raises the Google Chat notice once', async () => {
  const world = await team();
  const { net, hong, lee, kim, park, roomId } = world;
  const second = await roomOf(net, hong, [lee, kim], '배포');
  for (const room of [roomId, second]) {
    const invite = await inviteFromLee(net, lee, park, room);
    await park.svc.acceptInvite(invite.id, { personOnly: true, contacts: 'add' } as never);
    await net.idle();
  }
  const hooksBefore = kim.webhooks.length;
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'one card for park, not one per room');
  assert.equal(kim.webhooks.length - hooksBefore, 1, 'one Google Chat notice');
  assert.ok(kim.webhooks.at(-1)!.includes('park'));
  await syncAll(net);
  assert.equal(kim.webhooks.length - hooksBefore, 1, 'still one notice after the second room\'s ask arrived');
  await kim.svc.decideJoinCard('park', true);
  await syncAll(net);
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
  assert.equal(personOf((await joinContactsOf(park, second)).people, 'kim')?.state, 'done', 'both rooms see the result');
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: the room notice of people still not contacts can be closed for good', async () => {
  const { park, roomId } = await parkJoins('add');
  assert.equal((await joinContactsOf(park, roomId)).noticeClosed, undefined);
  assert.deepEqual(await park.svc.dismissJoinContactsNotice(roomId), { ok: true });
  assert.equal((await joinContactsOf(park, roomId)).noticeClosed, true);
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: the contacts adding waits while the storage PC is off and resumes when it comes back', async () => {
  const { net, hong, kim, park, roomId } = await parkJoins(undefined);
  net.online.delete('hong');
  assert.deepEqual(await park.svc.answerJoinContacts(roomId, 'add'), { ok: true });
  await syncAll(net);
  assert.deepEqual(joinCards(kim), [], 'nothing reaches kim while hong is off');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'waiting');
  net.online.add('hong');
  await syncAll(net);
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'the asks go out once hong is back');
  void hong;
});

// @req FR-MSG-018 AC-4
test('FR-MSG-018 AC-4: a participant cannot pass off another server\'s code as its own', async () => {
  const { net, hong, park, roomId } = await parkJoins('add');
  await syncAll(net);
  const { callRoomPeerTool } = await import('./roomPeerTools.js');
  const forged = await callRoomPeerTool(hong.svc, 'buildergate.room.peer.contact',
    { roomId, letter: { kind: 'answer', to: 'park', answer: 'accepted', code: 'bgc1.hong.9' } }, { type: 'mcp-peer', peer: 'kim' });
  assert.equal(forged.ok, true, 'the storage PC passes it on unopened');
  await syncAll(net);
  const kim = personOf((await joinContactsOf(park, roomId)).people, 'kim');
  assert.deepEqual({ state: kim?.state, reason: kim?.reason }, { state: 'failed', reason: 'CODE_INVALID' });
  assert.equal(net.contact('park', 'hong'), false, 'hong\'s code made no link: hong has not accepted park');
});

// @req FR-MSG-018 AC-3
test('FR-MSG-018 AC-3: a participant\'s own code reaches nobody who did not ask for it', async () => {
  const { net, hong, kim, park, roomId } = await parkJoins('skip');
  const { callRoomPeerTool } = await import('./roomPeerTools.js');
  const sent = await callRoomPeerTool(hong.svc, 'buildergate.room.peer.contact',
    { roomId, letter: { kind: 'code', to: 'park', code: 'bgc1.kim.1' } }, { type: 'mcp-peer', peer: 'kim' });
  assert.equal(sent.ok, true);
  await syncAll(net);
  assert.deepEqual(park.redeemed, [], 'park joined without contacts: kim\'s code is not used');
  assert.equal(net.contact('park', 'kim'), false);
});

// @req FR-MSG-018 AC-3 AC-12
test('FR-MSG-018 AC-3: an acceptance given while the storage PC is off reaches the newcomer once it is back', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park']);
  net.online.delete('hong');
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true });
  net.online.add('hong');
  await syncAll(net);
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done', 'the answer kept waiting, then went out');
});

// @req FR-MSG-018 AC-6
test('FR-MSG-018 AC-6: a refusal given while the storage PC is off reaches the newcomer once it is back', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  net.online.delete('hong');
  await kim.svc.decideJoinCard('park', false);
  net.online.add('hong');
  await syncAll(net);
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'declined');
});

// @req FR-MSG-018 AC-4 AC-5
test('FR-MSG-018 AC-4, AC-5: an acceptance kept while the storage PC is off goes out with a code made when it is sent, not the expired one', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  net.online.delete('hong');
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true });
  net.clock += 60_000;
  net.online.add('hong');
  await syncAll(net);
  await syncAll(net);
  assert.equal(kim.codes.length, 2, 'a fresh code when the kept answer finally goes out');
  assert.deepEqual(park.redeemed, [kim.codes[1]], 'park never gets the code that expired while the answer waited');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-5 AC-12
test('FR-MSG-018 AC-5: an acceptance whose code outlived its 20 seconds in the storage PC\'s mail is asked for again, not redeemed', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  net.online.delete('park');
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true });
  net.clock += 60_000;
  net.online.add('park');
  for (let round = 0; round < 3; round += 1) await syncAll(net);
  assert.equal(park.redeemed.includes(kim.codes[0]!), false, 'the expired code is not used');
  assert.equal(kim.codes.length, 2, 'kim, who already accepted, answers the new ask with a fresh code');
  assert.deepEqual(joinCards(kim), [], 'and is not asked again');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-3 AC-8
test('FR-MSG-018 AC-3, AC-8: an answer the storage PC refuses for good is dropped and does not hold back the kept answers after it', async () => {
  const world = await team();
  const { net, hong, lee, kim, park, roomId } = world;
  const dave = await net.add('dave', []);
  net.befriend('lee', 'dave');
  for (const newcomer of [park, dave]) {
    assert.equal((await lee.svc.invite(roomId, { people: [newcomer.name] }) as Rec).ok, true);
    await net.idle();
    const invite = newcomer.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
    await newcomer.svc.acceptInvite(invite.id, { personOnly: true, contacts: 'add' } as never);
    await net.idle();
  }
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer).sort(), ['dave', 'park']);
  net.online.delete('hong');
  await kim.svc.decideJoinCard('park', true);
  await kim.svc.decideJoinCard('dave', true);
  net.online.add('hong');
  assert.equal((await park.svc.leave(roomId) as Rec).ok, true, 'park leaves before kim\'s kept answers go out');
  await net.idle();
  for (let round = 0; round < 3; round += 1) await syncAll(net);
  assert.equal(personOf((await joinContactsOf(dave, roomId)).people, 'kim')?.state, 'done', 'dave gets kim\'s acceptance');
  const outbox = (kim.svc as unknown as { records: Map<string, { meta: { contactOutbox?: Rec[] } }> }).records.get(roomId)!.meta.contactOutbox ?? [];
  assert.deepEqual(outbox, [], 'the answer to park, who left, is dropped, not retried for ever');
  void hong;
});

// @req FR-MSG-018 AC-3
test('FR-MSG-018 AC-3: the acceptance card of a newcomer who left the room is gone', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park']);
  assert.equal((await park.svc.leave(roomId) as Rec).ok, true);
  await net.idle();
  await syncAll(net);
  assert.deepEqual(joinCards(kim), [], 'nobody is left to accept');
  assert.equal((await kim.svc.decideJoinCard('park', true) as Rec).code, 'JOIN_CARD_NOT_FOUND');
  assert.deepEqual(kim.codes, [], 'no code for someone who left');
});

// @req FR-MSG-018 AC-8
test('FR-MSG-018 AC-8: a letter whose sync reply was lost is handed out again until the newcomer has it', async () => {
  const { net, hong, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  await kim.svc.decideJoinCard('park', true);
  const { callRoomPeerTool } = await import('./roomPeerTools.js');
  // park's sync reaches hong and hong hands out the mail, but the reply never reaches park.
  const lost = await callRoomPeerTool(hong.svc, 'buildergate.room.peer.sync', { roomId, afterSeq: 1e9 }, { type: 'mcp-peer', peer: 'park', scopes: ['mcp:room'] }) as Rec;
  assert.equal((lost.contactMail as Rec[] | undefined)?.length, 1, 'the lost reply carried kim\'s answer');
  await syncAll(net);
  await syncAll(net);
  assert.deepEqual(park.redeemed, kim.codes, 'the answer came again with the next sync');
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
  await syncAll(net);
  assert.equal(park.redeemed.length, 1, 'a letter the newcomer has is not handed out again');
});

// @req FR-MSG-018 AC-4
test('FR-MSG-018 AC-4: an acceptance whose contact add is refused issues no code, keeps the card and tells the participant why', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  kim.participantAddRefusals.set('park', 'PEER_HAS_MCP_LINK');
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: false, code: 'PEER_HAS_MCP_LINK' }, 'the MCP remote link must go first');
  assert.deepEqual(kim.codes, [], 'no code is made');
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'the card stays to accept once the link is gone');
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'waiting', 'nothing reached park');
  assert.deepEqual(park.redeemed, []);

  kim.participantAddRefusals.clear();
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true });
  await syncAll(net);
  await syncAll(net);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: a participant my own contact add refuses fails with that reason, is not asked, and Retry checks again', async () => {
  const { net, kim, park, roomId } = await parkJoins(undefined);
  park.participantAddRefusals.set('kim', 'PEER_HAS_MCP_LINK');
  assert.deepEqual(await park.svc.answerJoinContacts(roomId, 'add'), { ok: true });
  await syncAll(net);
  const people = (await joinContactsOf(park, roomId)).people;
  const failed = personOf(people, 'kim');
  assert.deepEqual({ state: failed?.state, reason: failed?.reason }, { state: 'failed', reason: 'PEER_HAS_MCP_LINK' });
  assert.equal(personOf(people, 'hong')?.state, 'waiting', 'hong is asked as usual');
  assert.deepEqual(joinCards(kim), [], 'kim gets no card it could only answer in vain');
  assert.deepEqual(await park.svc.retryJoinContact(roomId, 'kim'), { ok: false, code: 'PEER_HAS_MCP_LINK' }, 'still refused');

  park.participantAddRefusals.clear();
  assert.deepEqual(await park.svc.retryJoinContact(roomId, 'kim'), { ok: true });
  await syncAll(net);
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park'], 'the retry asks kim once the link is gone');
});

// @req FR-MSG-018 AC-4
test('FR-MSG-018 AC-4: an acceptance whose contact request fails for a passing reason still answers with a relayed code', async () => {
  const { net, kim, park, roomId } = await parkJoins('add');
  await syncAll(net);
  kim.participantAddRefusals.set('park', 'PEER_UNREACHABLE');
  assert.deepEqual(await kim.svc.decideJoinCard('park', true), { ok: true }, 'only a refusal the person must act on blocks the acceptance');
  assert.equal(kim.codes.length, 1, 'a relayed code is made as before');
  assert.deepEqual(joinCards(kim), [], 'the card is answered');
  await syncAll(net);
  await syncAll(net);
  assert.deepEqual(park.redeemed, kim.codes);
  assert.equal(personOf((await joinContactsOf(park, roomId)).people, 'kim')?.state, 'done');
});

// @req FR-MSG-018 AC-7
test('FR-MSG-018 AC-7: my own contact add failing for a passing reason does not fail the person; it is asked, also on Retry', async () => {
  const { net, kim, park, roomId } = await parkJoins(undefined);
  park.participantAddRefusals.set('kim', 'PEER_UNREACHABLE');
  assert.deepEqual(await park.svc.answerJoinContacts(roomId, 'add'), { ok: true });
  await syncAll(net);
  const asked = personOf((await joinContactsOf(park, roomId)).people, 'kim');
  assert.deepEqual({ state: asked?.state, reason: asked?.reason }, { state: 'waiting', reason: undefined }, 'kim is asked as usual');
  assert.deepEqual(joinCards(kim).map((card) => card.newcomer), ['park']);

  const world = await parkJoins(undefined);
  world.park.participantAddRefusals.set('kim', 'PEER_HAS_MCP_LINK');
  assert.deepEqual(await world.park.svc.answerJoinContacts(world.roomId, 'add'), { ok: true });
  await syncAll(world.net);
  world.park.participantAddRefusals.set('kim', 'PEER_UNREACHABLE');
  assert.deepEqual(await world.park.svc.retryJoinContact(world.roomId, 'kim'), { ok: true }, 'Retry asks despite a passing failure');
  await syncAll(world.net);
  assert.deepEqual(joinCards(world.kim).map((card) => card.newcomer), ['park']);
});
