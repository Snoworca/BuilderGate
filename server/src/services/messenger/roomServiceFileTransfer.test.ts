// IR-MSG-001, SEC-MSG-002, FR-MSG-036 (room service): files between servers. The keeping PC copies a file from its uploader
// at once, other members fetch on demand (keeping PC first, then the uploader), a room transfer moves every file, and a file
// no PC has is recorded as removed. Three servers on the fake network with memory file stores and an injected HTTP getter.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';
import { ROOM_PEER } from './roomService.js';
import { callRoomPeerTool } from './roomPeerTools.js';
import { FILE_CHUNK_BYTES } from './fileFetch.js';
import { blobPath } from './blobStore.js';

type Rec = Record<string, unknown>;
const DAY = 24 * 3_600_000;

async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> { for (const part of parts) yield part; }

async function upload(server: FakeServer, roomId: string, body: Buffer | string): Promise<string> {
  const put = await server.svc.uploadFile(roomId, chunks(Buffer.from(body))) as Rec;
  assert.equal(put.ok, true, JSON.stringify(put));
  return put.id as string;
}

async function post(server: FakeServer, roomId: string, clientMsgId: string, files: Array<{ id: string; name: string }>, text = '') {
  const sent = await server.svc.postFromUi(roomId, text, { clientMsgId, attachments: files }) as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  return sent;
}

async function settle(turns = 30): Promise<void> {
  for (let i = 0; i < turns; i += 1) await new Promise<void>((resolve) => { setImmediate(resolve); });
}

async function room3() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], undefined, { files: true });
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], undefined, { files: true });
  const carol = await net.add('carol', [{ sessionKey: 'c1', name: 'web' }], undefined, { files: true });
  for (const [a, b] of [['alice', 'bob'], ['alice', 'carol'], ['bob', 'carol']] as const) net.befriend(a, b);
  const created = await alice.svc.createRoom({ name: 'team', sessions: ['a1'], people: ['bob', 'carol'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  for (const member of [bob, carol]) {
    const invite = member.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
    assert.equal((await member.svc.acceptInvite(invite.id, { sessions: [member === bob ? 'b1' : 'c1'], personOnly: false }) as Rec).ok, true);
    await net.idle();
  }
  return { net, alice, bob, carol, roomId };
}

const peer = (name: string, scopes = ['mcp:room']) => ({ type: 'mcp-peer', peer: name, scopes });
const grantCalls = (net: FakeNetwork, from?: string) => net.calls.filter((call) => call.tool === ROOM_PEER.fileGrant && (from === undefined || call.from === from));
const fileOf = async (server: FakeServer, roomId: string, clientMsgId: string) => {
  const view = await server.svc.getRoom(roomId, { limit: 200 }) as Rec;
  const message = (view.messages as Rec[]).find((candidate) => candidate.clientMsgId === clientMsgId);
  return ((message?.attachments ?? []) as Rec[])[0];
};
const summaryOf = (server: FakeServer, roomId: string) => server.svc.state().rooms.find((room) => room.id === roomId) as unknown as Rec;

test('IR-MSG-001 AC-1: fileGrant answers {urls, fp, token, size}; the urls are the https file addresses of the LAN listener', async () => {
  const { net, alice, bob, roomId } = await room3();
  const id = await upload(bob, roomId, 'report body');
  await post(bob, roomId, 'cm_grant00001', [{ id, name: 'r.txt' }]);
  await net.idle();
  const grant = await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('carol'));
  assert.equal(grant.ok, true, JSON.stringify(grant));
  assert.deepEqual(grant.urls, [`https://alice:3333/mcp/room-file?room=${roomId}&id=${id}`]);
  assert.equal(grant.fp, 'fp-alice');
  assert.equal(typeof grant.token, 'string');
  assert.equal(grant.size, 'report body'.length);
  alice.lanProtocol = 'http';
  assert.deepEqual((await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('carol'))).urls, [], 'a plain http listener offers no address');
  alice.lanProtocol = 'https';
  alice.lanOn = false;
  assert.deepEqual((await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('carol'))).urls, [], 'no address when receiving is off');
  assert.deepEqual(await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('carol', ['mcp:sessions.list'])), { ok: false, code: 'INVALID_SCOPE' });
  assert.deepEqual(await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, { type: 'mcp-local', peer: 'carol', scopes: ['mcp:room'] }), { ok: false, code: 'INVALID_SCOPE' });
});

test('IR-MSG-001 AC-1: a member that lacks the file answers FILE_NOT_HERE, and the uploader that lost it answers FILE_REMOVED', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  net.dropTools.add(ROOM_PEER.fileGrant);
  const id = await upload(bob, roomId, 'kept by bob only');
  await post(bob, roomId, 'cm_nothere0001', [{ id, name: 'b.txt' }]);
  await net.idle();
  net.dropTools.delete(ROOM_PEER.fileGrant);
  assert.deepEqual(await callRoomPeerTool(carol.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('alice')), { ok: false, code: 'FILE_NOT_HERE' });
  bob.storageLimitBytes = 10;
  await upload(bob, roomId, 'newer');
  assert.equal(bob.files!.entry(id), undefined);
  assert.deepEqual(await callRoomPeerTool(bob.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('alice')), { ok: false, code: 'FILE_REMOVED' });
  assert.equal(alice.files!.entry(id), undefined);
});

test('IR-MSG-001 AC-2: fileChunk answers at most 512 KiB as base64 with an eof mark', async () => {
  const { net, alice, bob, roomId } = await room3();
  const body = Buffer.alloc(FILE_CHUNK_BYTES + 10, 9);
  const id = await upload(bob, roomId, body);
  await post(bob, roomId, 'cm_chunk00001', [{ id, name: 'big.bin' }]);
  await net.idle();
  const first = await callRoomPeerTool(alice.svc, ROOM_PEER.fileChunk, { roomId, id, offset: 0 }, peer('carol'));
  assert.equal(first.ok, true);
  assert.equal(Buffer.from(first.data as string, 'base64').length, FILE_CHUNK_BYTES);
  assert.equal(first.eof, false);
  const last = await callRoomPeerTool(alice.svc, ROOM_PEER.fileChunk, { roomId, id, offset: FILE_CHUNK_BYTES }, peer('carol'));
  assert.equal(Buffer.from(last.data as string, 'base64').length, 10);
  assert.equal(last.eof, true);
  const bad = await callRoomPeerTool(alice.svc, ROOM_PEER.fileChunk, { roomId, id, offset: -1 }, peer('carol'));
  assert.equal(bad.ok, false);
});

test('SEC-MSG-002 AC-1: a node that is not a joined member, an unknown id and a foreign room are answered alike', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  const dave = await net.add('dave', [{ sessionKey: 'd1', name: 'ops' }], undefined, { files: true });
  net.befriend('alice', 'dave');
  const id = await upload(alice, roomId, 'for members only');
  await post(alice, roomId, 'cm_member0001', [{ id, name: 'm.txt' }]);
  const other = await alice.svc.createRoom({ name: 'solo', sessions: ['a1'], people: ['dave'] }) as Rec;
  const otherId = (other.room as Rec).id as string;
  await net.idle();
  const refusals = [
    await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id }, peer('dave')),
    await callRoomPeerTool(alice.svc, ROOM_PEER.fileChunk, { roomId, id, offset: 0 }, peer('dave')),
    await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId, id: 'e'.repeat(64) }, peer('bob')),
    await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId: otherId, id }, peer('bob')),
    await callRoomPeerTool(alice.svc, ROOM_PEER.fileGrant, { roomId: 'rm_nowhere', id }, peer('bob')),
    await alice.svc.openFileForPeer('dave', roomId, id),
  ];
  for (const refusal of refusals) assert.deepEqual(refusal, { ok: false, code: 'FILE_NOT_FOUND' });
  assert.equal((await alice.svc.openFileForPeer('carol', roomId, id)).ok, true);
  assert.equal((await alice.svc.removeMember(roomId, 'carol') as Rec).ok, true);
  await net.idle();
  assert.deepEqual(await alice.svc.openFileForPeer('carol', roomId, id), { ok: false, code: 'FILE_NOT_FOUND' }, 'a node that left is refused');
  void bob; void carol; void dave;
});

test('FR-MSG-036 AC-1 SEC-MSG-002 AC-9: the keeping PC copies a file from another node at once, without delaying the message', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  const id = await upload(bob, roomId, 'copied by the keeping PC');
  net.hold = (call) => call.tool === ROOM_PEER.fileGrant;
  const sent = await post(bob, roomId, 'cm_copy000001', [{ id, name: 'c.txt' }], 'see file');
  assert.equal(typeof sent.seq === 'number' || sent.status === 'waiting-host' || sent.ok === true, true);
  await settle();
  assert.equal(net.heldCount, 1, 'the copy waits for its grant');
  const onCarol = await carol.svc.getRoom(roomId, { limit: 200 }) as Rec;
  const delivered = (onCarol.messages as Rec[]).find((message) => message.clientMsgId === 'cm_copy000001');
  assert.ok(delivered, 'the message reached the other member while the copy waits');
  assert.equal((delivered.from as Rec).node, 'bob', 'from stays what the sending server states');
  assert.equal(alice.files!.entry(id), undefined);
  assert.deepEqual(grantCalls(net).map((call) => [call.from, call.to]), [['alice', 'bob']]);
  net.hold = null;
  net.releaseHeld(true);
  await net.idle();
  assert.ok(alice.files!.entry(id), 'the keeping PC holds its own copy');
  assert.equal((await fileOf(alice, roomId, 'cm_copy000001'))?.state, 'here');
});

test('FR-MSG-036 AC-2: tick tries the copy again for messages of the last 7 days whose uploader is connected', async () => {
  const { net, alice, bob, roomId } = await room3();
  net.dropTools.add(ROOM_PEER.fileGrant);
  const old = await upload(bob, roomId, 'an old file');
  await post(bob, roomId, 'cm_old0000001', [{ id: old, name: 'old.txt' }]);
  await net.idle();
  net.clock += 8 * DAY;
  const fresh = await upload(bob, roomId, 'a fresh file');
  await post(bob, roomId, 'cm_fresh00001', [{ id: fresh, name: 'fresh.txt' }]);
  await net.idle();
  net.dropTools.delete(ROOM_PEER.fileGrant);
  net.online.delete('bob');
  const before = grantCalls(net, 'alice').length;
  await alice.svc.tick();
  await net.idle();
  assert.equal(grantCalls(net, 'alice').length, before, 'an uploader that is not connected is not asked');
  net.online.add('bob');
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  assert.ok(alice.files!.entry(fresh), 'the fresh file was copied once its wait after the failed first copy was over');
  assert.equal(alice.files!.entry(old), undefined, 'a message older than 7 days is left');
  assert.deepEqual(grantCalls(net, 'alice').slice(before).map((call) => call.args.id), [fresh]);
});

test('FR-MSG-036 AC-2: a copy that keeps failing is tried again after a wait that starts at 5 s and doubles, not on every tick', async () => {
  const { net, alice, bob, roomId } = await room3();
  const id = await upload(bob, roomId, 'the right bytes');
  const stored = blobPath(bob.files!.root(), id);
  await bob.blobFs!.writeFile(stored, 'the wrong bytes');
  await post(bob, roomId, 'cm_mismatch01', [{ id, name: 'm.txt' }]);
  await net.idle();
  assert.equal(alice.files!.entry(id), undefined, 'bytes that are not the file are not kept');
  const attempts = () => grantCalls(net, 'alice').filter((call) => call.args.id === id).length;
  const first = attempts();
  assert.ok(first >= 1, 'the keeping PC tried the copy at once');
  await alice.svc.tick();
  await net.idle();
  assert.equal(attempts(), first, 'the next tick does not download the same bytes again');
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  const second = attempts();
  assert.ok(second > first, 'after 5 s it is tried again');
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  assert.equal(attempts(), second, 'the second failure waits 10 s');
  await bob.blobFs!.writeFile(stored, 'the right bytes');
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  const third = attempts();
  assert.ok(third > second, 'after 10 s it is tried again');
  assert.ok(alice.files!.entry(id), 'the copy succeeded');
  net.clock += 10 * 60_000;
  await alice.svc.tick();
  await net.idle();
  assert.equal(attempts(), third, 'a copy that succeeded is not tried again');
});

test('FR-MSG-036 AC-2: the wait between failed copies stops growing at 10 minutes', async () => {
  const { net, alice, bob, roomId } = await room3();
  const id = await upload(bob, roomId, 'the right bytes');
  await bob.blobFs!.writeFile(blobPath(bob.files!.root(), id), 'the wrong bytes');
  await post(bob, roomId, 'cm_mismatch02', [{ id, name: 'm.txt' }]);
  await net.idle();
  const attempts = () => grantCalls(net, 'alice').filter((call) => call.args.id === id).length;
  for (let failure = 0; failure < 9; failure += 1) {
    net.clock += 10 * 60_000;
    await alice.svc.tick();
    await net.idle();
  }
  const before = attempts();
  net.clock += 10 * 60_000 - 1;
  await alice.svc.tick();
  await net.idle();
  assert.equal(attempts(), before, 'not before the 10 minutes are up');
  net.clock += 1;
  await alice.svc.tick();
  await net.idle();
  assert.ok(attempts() > before, 'the wait never passes 10 minutes');
});

test('FR-MSG-036 AC-2: a copy that runs across several ticks and then fails once waits 5 s, not once more per tick', async () => {
  const { net, alice, bob, roomId } = await room3();
  const id = await upload(bob, roomId, 'a slow copy');
  net.hold = (call) => call.tool === ROOM_PEER.fileGrant && call.from === 'alice';
  await post(bob, roomId, 'cm_slowcopy01', [{ id, name: 's.txt' }]);
  await settle();
  assert.equal(net.heldCount, 1, 'the first copy is running (its grant call is open)');
  for (let i = 0; i < 4; i += 1) {
    net.clock += 1_000;
    await alice.svc.tick();
    await settle();
  }
  const attempts = () => grantCalls(net, 'alice').filter((call) => call.args.id === id).length;
  const before = attempts();
  net.hold = null;
  net.releaseHeld(false);
  await settle(60);
  net.clock += 5_000;
  await alice.svc.tick();
  await settle(60);
  assert.ok(attempts() > before, 'after one failed copy the next try waits 5 s');
  assert.ok(alice.files!.entry(id), 'copied on the 5 s retry');
});

test('IR-MSG-001 AC-8 FR-MSG-036 AC-5: a member asks the keeping PC first and, on FILE_NOT_HERE, the uploader', async () => {
  const { net, carol, bob, roomId } = await room3();
  net.dropTools.add(ROOM_PEER.fileGrant);
  const id = await upload(bob, roomId, 'fetched on demand');
  await post(bob, roomId, 'cm_demand0001', [{ id, name: 'd.txt' }]);
  await net.idle();
  net.dropTools.delete(ROOM_PEER.fileGrant);
  assert.equal((await fileOf(carol, roomId, 'cm_demand0001'))?.state, 'remote', 'on another PC, to be fetched when opened');
  const before = grantCalls(net, 'carol').length;
  assert.equal((await carol.svc.roomFile(roomId, id) as Rec).state, 'here');
  assert.deepEqual(grantCalls(net, 'carol').slice(before).map((call) => call.to), ['alice', 'bob']);
  assert.ok(carol.files!.entry(id));
  const opened = await carol.svc.openRoomFile(roomId, id) as Rec;
  assert.equal(opened.ok, true);
  (opened.release as () => void)();
});

test('IR-MSG-001 AC-4: with an https listener the bytes come over HTTP; with a plain http listener in pieces over the peer link', async () => {
  const { net, carol, alice, bob, roomId } = await room3();
  const viaHttp = await upload(alice, roomId, 'over https');
  alice.lanProtocol = 'http';
  const viaPieces = await upload(alice, roomId, 'over the peer link');
  await post(alice, roomId, 'cm_paths00001', [{ id: viaHttp, name: 'h.txt' }]);
  await post(alice, roomId, 'cm_paths00002', [{ id: viaPieces, name: 'p.txt' }]);
  await net.idle();
  alice.lanProtocol = 'https';
  assert.equal((await carol.svc.roomFile(roomId, viaHttp) as Rec).state, 'here');
  assert.deepEqual(net.httpCalls.filter((call) => call.from === 'carol').map((call) => [call.to, call.offset]), [['alice', 0]]);
  alice.lanProtocol = 'http';
  const chunksBefore = net.calls.filter((call) => call.tool === ROOM_PEER.fileChunk).length;
  assert.equal((await carol.svc.roomFile(roomId, viaPieces) as Rec).state, 'here');
  assert.equal(net.calls.filter((call) => call.tool === ROOM_PEER.fileChunk).length, chunksBefore + 1);
  assert.equal(net.httpCalls.filter((call) => call.from === 'carol').length, 1, 'no request went to a plain http address');
  void bob;
});

test('IR-MSG-001 AC-9: when the PC to ask is not connected the answer is unavailable at once, with no wait and no retry timer', async () => {
  const { net, alice, carol, roomId } = await room3();
  const id = await upload(alice, roomId, 'on alice');
  await post(alice, roomId, 'cm_offline001', [{ id, name: 'o.txt' }]);
  await net.idle();
  net.online.delete('alice');
  const sleeps = carol.sleeps.length;
  const calls = grantCalls(net, 'carol').length;
  assert.equal((await carol.svc.roomFile(roomId, id) as Rec).state, 'unavailable');
  assert.equal(grantCalls(net, 'carol').length, calls);
  assert.equal(carol.sleeps.length, sleeps);
});

test('IR-MSG-001 AC-6: a file above this PC\'s maxFileBytes is too-large here and is not fetched', async () => {
  const { net, alice, carol, roomId } = await room3();
  const id = await upload(alice, roomId, Buffer.alloc(2 * 1_048_576, 1));
  await post(alice, roomId, 'cm_large00001', [{ id, name: 'big.bin' }]);
  await net.idle();
  assert.equal((await carol.svc.patchSettings({ maxFileBytes: 1_048_576 }) as Rec).ok, true);
  const calls = grantCalls(net, 'carol').length;
  assert.equal((await fileOf(carol, roomId, 'cm_large00001'))?.state, 'too-large');
  assert.equal((await carol.svc.roomFile(roomId, id) as Rec).state, 'too-large');
  assert.equal(grantCalls(net, 'carol').length, calls);
});

test('FR-MSG-036 AC-3: when the uploader lost the file before the copy the keeping PC records files-removed, seen on every member', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  const id = await upload(bob, roomId, 'lost before the copy');
  net.hold = (call) => call.tool === ROOM_PEER.fileGrant;
  await post(bob, roomId, 'cm_lost000001', [{ id, name: 'l.txt' }]);
  await settle();
  bob.storageLimitBytes = 10;
  await upload(bob, roomId, 'pushes it out');
  assert.equal(bob.files!.entry(id), undefined);
  net.hold = null;
  net.releaseHeld(true);
  await net.idle();
  for (const server of [alice, bob, carol]) {
    assert.equal((await fileOf(server, roomId, 'cm_lost000001'))?.state, 'removed', server.name);
  }
  const log = await alice.svc.getRoom(roomId, { limit: 200 }) as Rec;
  const removal = (log.messages as Rec[]).find((message) => (message.system as Rec | undefined)?.event === 'files-removed');
  assert.deepEqual((removal?.system as Rec).files, [id]);
});

test('FR-MSG-036 AC-9 AC-10 AC-11: a room transfer moves every file to the new keeping PC; a file no PC has is recorded removed', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  const onAlice = await upload(alice, roomId, 'kept by alice');
  await post(alice, roomId, 'cm_move000001', [{ id: onAlice, name: 'a.txt' }]);
  net.dropTools.add(ROOM_PEER.fileGrant);
  const lost = await upload(carol, roomId, 'nobody keeps this');
  await post(carol, roomId, 'cm_move000002', [{ id: lost, name: 'gone.txt' }]);
  await net.idle();
  net.dropTools.delete(ROOM_PEER.fileGrant);
  carol.storageLimitBytes = 10;
  await upload(carol, roomId, 'pushes it out');
  assert.equal(carol.files!.entry(lost), undefined);
  net.hold = (call) => call.tool === ROOM_PEER.fileGrant && call.from === 'bob';
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await settle();
  assert.equal(summaryOf(bob, roomId).filesPending, 2, 'the new keeping PC still lacks two files');
  net.hold = null;
  net.releaseHeld(true);
  await net.idle();
  assert.equal(summaryOf(bob, roomId).filesPending, undefined, 'nothing pending once the count is zero');
  assert.ok(bob.files!.entry(onAlice), 'pulled from the old keeping PC');
  const fromBob = grantCalls(net, 'bob').map((call) => [call.to, call.args.id]);
  assert.deepEqual(fromBob.filter(([, id]) => id === onAlice), [['alice', onAlice]]);
  assert.deepEqual(fromBob.filter(([, id]) => id === lost), [['alice', lost], ['carol', lost]], 'the old keeping PC first, then the uploader');
  for (const server of [alice, bob, carol]) {
    assert.equal((await fileOf(server, roomId, 'cm_move000002'))?.state, 'removed', server.name);
  }
});

test('SEC-MSG-002 AC-6: a grant token never appears in an address, a log line, a message, a receipt or a webhook text', async () => {
  const { net, alice, bob, carol, roomId } = await room3();
  const issued: string[] = [];
  for (const server of [alice, bob, carol]) {
    const issue = server.grants.issue.bind(server.grants);
    server.grants.issue = (input) => { const grant = issue(input); issued.push(grant.token); return grant; };
  }
  const id = await upload(bob, roomId, 'secret-free transfer');
  await post(bob, roomId, 'cm_token00001', [{ id, name: 't.txt' }], 'with a file');
  await net.idle();
  assert.equal((await carol.svc.roomFile(roomId, id) as Rec).state, 'here');
  await net.idle();
  assert.ok(issued.length >= 2, 'grants were issued');
  const seen = JSON.stringify({
    http: net.httpCalls,
    calls: net.calls.map((call) => call.args),
    servers: await Promise.all([alice, bob, carol].map(async (server) => ({
      logs: server.logs, webhooks: server.webhooks, pastes: server.pastes,
      room: await server.svc.getRoom(roomId, { limit: 200 }),
    }))),
  });
  for (const token of issued) assert.equal(seen.includes(token), false);
});
