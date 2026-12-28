// FR-MSG-031 FR-MSG-032 FR-MSG-035 (room service): files on one server. A message carries attachment metadata and a preview;
// the bytes stay in the store of the PC that took the upload. Memory file stores, memory room stores, the fake network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { FakeNetwork, standaloneFileTransfer, type FakeServer } from './testHarness.js';
import { createMemoryRoomStore } from './roomStore.js';
import { createMemoryBlobFs } from './blobFsMemory.js';
import { createBlobStore } from './blobStore.js';
import { createRoomService, ROOM_PEER, webhookMessageText } from './roomService.js';
import { STAGING_DIR } from './blobStore.js';
import type { RoomMessage } from './types.js';
import { PEER_MAX_FRAME_BYTES } from '../peer/peerWsTransport.js';

type Rec = Record<string, unknown>;
const MiB = 1_048_576;
const PAGE_BYTES = 700 * 1024;
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> { for (const part of parts) yield part; }
const bytes = (text: string) => chunks(Buffer.from(text));
const thumbOf = (seed: number) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(29 * 1024, seed)]).toString('base64');

async function upload(server: FakeServer, roomId: string, text: string): Promise<string> {
  const put = await server.svc.uploadFile(roomId, bytes(text)) as Rec;
  assert.equal(put.ok, true, JSON.stringify(put));
  return put.id as string;
}

async function hostAndMember() {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], undefined, { files: true });
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], undefined, { files: true });
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: 'team', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  return { net, alice, bob, roomId };
}

async function messages(server: FakeServer, roomId: string): Promise<Rec[]> {
  return ((await server.svc.getRoom(roomId, { limit: 200 })) as Rec).messages as Rec[];
}

const filesOf = (message: Rec | undefined) => (message?.attachments ?? []) as Rec[];

test('FR-MSG-031 AC-1: an upload into a joined room streams into the store and answers {id, size, mime, kind}', async () => {
  const { alice, roomId } = await hostAndMember();
  const put = await alice.svc.uploadFile(roomId, chunks(Uint8Array.from(PNG), Buffer.from('rest of the picture'))) as Rec;
  assert.equal(put.ok, true);
  assert.match(put.id as string, /^[0-9a-f]{64}$/u);
  assert.equal(put.size, 8 + 19);
  assert.equal(put.mime, 'image/png');
  assert.equal(put.kind, 'image');
  assert.ok(alice.files!.entry(put.id as string));
});

test('FR-MSG-031 AC-2: an upload into a room this PC has not joined is refused and stores nothing', async () => {
  const { alice } = await hostAndMember();
  const put = await alice.svc.uploadFile('rm_unknown', bytes('x')) as Rec;
  assert.equal(put.code, 'ROOM_NOT_FOUND');
  assert.equal(alice.files!.usedBytes(), 0);
});

test('FR-MSG-031 AC-5: a declared length above maxFileBytes is refused FILE_TOO_LARGE before any byte is read', async () => {
  const { alice, roomId } = await hostAndMember();
  let read = false;
  async function* watched(): AsyncGenerator<Uint8Array> { read = true; yield Buffer.from('x'); }
  const put = await alice.svc.uploadFile(roomId, watched(), { declaredBytes: 25 * MiB + 1 }) as Rec;
  assert.equal(put.code, 'FILE_TOO_LARGE');
  assert.equal(put.limitBytes, 25 * MiB);
  assert.equal(read, false);
});

test('FR-MSG-031 AC-6: a stream that passes maxFileBytes is cut FILE_TOO_LARGE and leaves no staging file', async () => {
  const { alice, roomId } = await hostAndMember();
  assert.equal((await alice.svc.patchSettings({ maxFileBytes: MiB }) as Rec).ok, true);
  const put = await alice.svc.uploadFile(roomId, chunks(Buffer.alloc(MiB), Buffer.alloc(1))) as Rec;
  assert.equal(put.code, 'FILE_TOO_LARGE');
  assert.deepEqual(await alice.blobFs!.readdir(path.join(alice.files!.root(), STAGING_DIR)), []);
  assert.equal(alice.files!.usedBytes(), 0);
});

test('FR-MSG-032 AC-6 AC-7: a message with files only is accepted; size, mime and kind come from the store, not the request', async () => {
  const { alice, roomId } = await hostAndMember();
  const id = await upload(alice, roomId, 'plain bytes');
  const sent = await alice.svc.postFromUi(roomId, '', {
    clientMsgId: 'cm_filesonly1',
    attachments: [{ id, name: 'notes.html', size: 999, mime: 'text/html', kind: 'image' }],
  }) as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  const message = (await messages(alice, roomId)).find((candidate) => candidate.clientMsgId === 'cm_filesonly1');
  const [file] = filesOf(message);
  assert.equal(file?.size, 11);
  assert.equal(file?.mime, 'application/octet-stream');
  assert.equal(file?.kind, 'file');
  assert.equal(file?.name, 'notes.html');
});

test('FR-MSG-032 AC-6: a message with neither text nor files is still refused', async () => {
  const { alice, roomId } = await hostAndMember();
  const sent = await alice.svc.postFromUi(roomId, '  ', { attachments: [] }) as Rec;
  assert.equal(sent.code, 'VALIDATION_ERROR');
});

test('FR-MSG-032 AC-7: a named file that is not on this PC is answered FILE_NOT_FOUND', async () => {
  const { alice, roomId } = await hostAndMember();
  const sent = await alice.svc.postFromUi(roomId, 'see', { attachments: [{ id: 'e'.repeat(64), name: 'gone.bin' }] }) as Rec;
  assert.equal(sent.code, 'FILE_NOT_FOUND');
  assert.equal(sent.fileId, 'e'.repeat(64));
});

test('FR-MSG-032 AC-2: the REST send refuses an eleventh file TOO_MANY_FILES and a bad entry VALIDATION_ERROR', async () => {
  const { alice, roomId } = await hostAndMember();
  const id = await upload(alice, roomId, 'one');
  const eleven = Array.from({ length: 11 }, () => ({ id, name: 'a.bin' }));
  assert.equal((await alice.svc.postFromUi(roomId, 'x', { attachments: eleven }) as Rec).code, 'TOO_MANY_FILES');
  assert.equal((await alice.svc.postFromUi(roomId, 'x', { attachments: [{ id: '../x', name: 'a' }] }) as Rec).code, 'VALIDATION_ERROR');
  assert.equal((await alice.svc.postFromUi(roomId, 'x', { attachments: [{ id, name: '/' }] }) as Rec).code, 'VALIDATION_ERROR');
});

test('FR-MSG-035 AC-2 FR-MSG-032 AC-1: the room view gives each file a computed href; logs and peer frames hold no address', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = await upload(alice, roomId, 'shared');
  await alice.svc.postFromUi(roomId, 'here', { clientMsgId: 'cm_hrefcheck1', attachments: [{ id, name: 'a.txt' }] });
  await net.idle();
  const [file] = filesOf((await messages(alice, roomId)).find((candidate) => candidate.clientMsgId === 'cm_hrefcheck1'));
  assert.equal(file?.href, `/api/messenger/rooms/${roomId}/files/${id}`);
  const stored = JSON.stringify(await alice.store.readLog(roomId)) + JSON.stringify(await bob.store.readLog(roomId));
  assert.equal(stored.includes('/api/messenger'), false, 'no address in a log');
  assert.equal(net.calls.some((call) => JSON.stringify(call.args).includes('/api/messenger')), false, 'no address in a peer frame');
});

test('FR-MSG-035 AC-6 AC-10: a file that reached a second server as metadata only is not-here there, and the link is refused', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  // The PC holding the file runs a build without file transfer (I-014): the fetch of wave 5 finds the file on no PC, so
  // ensureLocal answers not-here, and from then on the view says so too.
  net.refuseTools.set(ROOM_PEER.fileGrant, 'UNKNOWN_TOOL');
  const id = await upload(alice, roomId, 'only on alice');
  await alice.svc.postFromUi(roomId, '', { clientMsgId: 'cm_nothere001', attachments: [{ id, name: 'a.txt', thumb: thumbOf(1) }] });
  await net.idle();
  assert.equal((await bob.svc.roomFile(roomId, id) as Rec).state, 'not-here');
  const [file] = filesOf((await messages(bob, roomId)).find((candidate) => candidate.clientMsgId === 'cm_nothere001'));
  assert.equal(file?.name, 'a.txt');
  assert.equal(file?.size, 13);
  assert.equal(typeof file?.thumb, 'string', 'the preview arrived');
  assert.equal(file?.state, 'not-here');
  assert.equal((await bob.svc.openRoomFile(roomId, id) as Rec).code, 'FILE_NOT_ON_THIS_PC');
  assert.equal(filesOf((await messages(alice, roomId)).find((candidate) => candidate.clientMsgId === 'cm_nothere001'))[0]?.state, 'here');
});

test('FR-MSG-035 AC-3: a file is read only for an id in the index of a joined room', async () => {
  const { alice, roomId } = await hostAndMember();
  const id = await upload(alice, roomId, 'unsent');
  assert.equal((await alice.svc.openRoomFile(roomId, id) as Rec).code, 'FILE_NOT_FOUND', 'uploaded but in no message');
  assert.equal((await alice.svc.openRoomFile('rm_other', id) as Rec).code, 'ROOM_NOT_FOUND');
  await alice.svc.postFromUi(roomId, '', { attachments: [{ id, name: 'u.txt' }] });
  const opened = await alice.svc.openRoomFile(roomId, id) as Rec & { release(): void };
  assert.equal(opened.ok, true);
  assert.equal(opened.size, 6);
  assert.equal((opened.attachment as Rec).name, 'u.txt');
  opened.release();
});

test('FR-MSG-032 AC-5: a peer message keeps its good entries and drops one with a bad id or size', async () => {
  const { alice, roomId } = await hostAndMember();
  const good = { id: 'c'.repeat(64), name: 'ok.bin', size: 5, mime: 'application/octet-stream', kind: 'file' };
  const posted = await alice.svc.peerPost('bob', { roomId, message: {
    clientMsgId: 'cm_peerentry1', text: 'two', from: { node: 'bob', kind: 'human' }, to: [],
    attachments: [good, { ...good, id: 'nope' }, { ...good, id: 'd'.repeat(64), size: -1 }],
  } }) as Rec;
  assert.equal(posted.ok, true, JSON.stringify(posted));
  const message = (await messages(alice, roomId)).find((candidate) => candidate.clientMsgId === 'cm_peerentry1');
  assert.deepEqual(filesOf(message).map((file) => file.id), ['c'.repeat(64)]);
  assert.equal(message?.text, 'two');
});

test('FR-MSG-032 AC-3: a member keeps a peer entry above its own limit (up to 2 GiB)', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  await bob.svc.patchSettings({ maxFileBytes: MiB });
  const big = { id: 'c'.repeat(64), name: 'big.bin', size: 20 * MiB, mime: 'application/octet-stream', kind: 'file' };
  assert.equal((await alice.svc.peerPost('carol', { roomId, message: { clientMsgId: 'cm_bigentry01', text: '', from: { kind: 'human' }, to: [], attachments: [big] } }) as Rec).code, 'NOT_IN_ROOM');
  const sent = await alice.svc.peerPost('bob', { roomId, message: { clientMsgId: 'cm_bigentry01', text: '', from: { node: 'bob', kind: 'human' }, to: [], attachments: [big] } }) as Rec;
  assert.equal(sent.ok, true, JSON.stringify(sent));
  await net.idle();
  const [file] = filesOf((await messages(bob, roomId)).find((candidate) => candidate.clientMsgId === 'cm_bigentry01'));
  assert.equal(file?.size, 20 * MiB);
});

test('FR-MSG-031 AC-7: the keeping PC refuses a post with a file above its own limit, numbering nothing and stripping nothing', async () => {
  const { alice, roomId } = await hostAndMember();
  await alice.svc.patchSettings({ maxFileBytes: MiB });
  const before = (await alice.svc.getRoom(roomId, {}) as Rec & { room: Rec }).room.lastSeq;
  const refused = await alice.svc.peerPost('bob', { roomId, message: {
    clientMsgId: 'cm_toolarge01', text: 'big one', from: { node: 'bob', kind: 'human' }, to: [],
    attachments: [{ id: 'c'.repeat(64), name: 'big.bin', size: 2 * MiB, mime: 'application/octet-stream', kind: 'file' }],
  } }) as Rec;
  assert.equal(refused.code, 'FILE_TOO_LARGE_FOR_ROOM');
  assert.equal(refused.limitBytes, MiB);
  assert.equal((await alice.svc.getRoom(roomId, {}) as Rec & { room: Rec }).room.lastSeq, before);
  assert.equal((await messages(alice, roomId)).some((candidate) => candidate.clientMsgId === 'cm_toolarge01'), false);
});

test('FR-MSG-031 AC-8: the sender gets FILE_TOO_LARGE_FOR_ROOM in its answer and its outbox row is failed and never posted again', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  await alice.svc.patchSettings({ maxFileBytes: MiB });
  const put = await bob.svc.uploadFile(roomId, chunks(Buffer.alloc(2 * MiB, 7))) as Rec;
  assert.equal(put.ok, true);
  bob.pastes.length = 0;
  const sent = await bob.svc.postFromUi(roomId, 'big', { clientMsgId: 'cm_senderbig1', attachments: [{ id: put.id, name: 'big.bin' }] }) as Rec;
  assert.equal(sent.code, 'FILE_TOO_LARGE_FOR_ROOM');
  assert.equal(sent.limitBytes, MiB);
  await net.idle();
  const outbox = ((await bob.svc.getRoom(roomId, {})) as Rec).outbox as Rec[];
  const row = outbox.find((candidate) => candidate.clientMsgId === 'cm_senderbig1');
  assert.deepEqual(row?.failed, { code: 'FILE_TOO_LARGE_FOR_ROOM', limitBytes: MiB });
  const posts = () => net.calls.filter((call) => call.tool === ROOM_PEER.post || (call.tool === ROOM_PEER.sync && JSON.stringify(call.args).includes('cm_senderbig1'))).length;
  const counted = posts();
  await bob.svc.tick();
  await net.idle();
  assert.equal(posts(), counted, 'sync does not post it again');
  assert.equal(bob.pastes.length, 0, 'nothing pasted on the sending PC');
  assert.equal((await bob.svc.discardFailed(roomId, 'cm_senderbig1') as Rec).ok, true);
  assert.equal((((await bob.svc.getRoom(roomId, {})) as Rec).outbox as Rec[]).length, 0);
});

test('FR-MSG-035 AC-7 AC-9: a removal from the store appends files-removed for referenced ids that are still gone, and every PC draws them removed', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  // Bob runs a build without file transfer (I-014), so the keeping PC's copy at append (FR-MSG-036 AC-1) finds nothing and
  // alice never holds onBob: the removal below reports a file that is gone from her store.
  net.refuseTools.set(ROOM_PEER.fileGrant, 'UNKNOWN_TOOL');
  const onBob = await upload(bob, roomId, 'bytes kept by bob');
  const onAlice = await upload(alice, roomId, 'bytes kept by alice');
  await bob.svc.postFromUi(roomId, 'b', { clientMsgId: 'cm_removal0001', attachments: [{ id: onBob, name: 'b.txt' }] });
  await alice.svc.postFromUi(roomId, 'a', { clientMsgId: 'cm_removal0002', attachments: [{ id: onAlice, name: 'a.txt' }] });
  await net.idle();
  // onAlice is present again (a re-upload settled), so the callback's report of it is stale and skipped.
  alice.svc.onFilesRemoved([onBob, onAlice, 'f'.repeat(64)]);
  await net.idle();
  const removal = (await messages(alice, roomId)).find((candidate) => (candidate.system as Rec | undefined)?.event === 'files-removed');
  assert.deepEqual((removal?.system as Rec).files, [onBob]);
  assert.equal((await alice.svc.roomFile(roomId, onBob) as Rec).state, 'removed');
  assert.equal((await alice.svc.roomFile(roomId, onAlice) as Rec).state, 'here');
  const atBob = (await messages(bob, roomId)).find((candidate) => (candidate.system as Rec | undefined)?.event === 'files-removed');
  assert.deepEqual((atBob?.system as Rec).files, [onBob], 'FR-MSG-035 AC-8: accepted from the keeping PC');
  assert.equal((await bob.svc.roomFile(roomId, onBob) as Rec).state, 'removed', 'removed on every screen, though bob has the bytes');
  assert.equal(filesOf((await messages(bob, roomId)).find((candidate) => candidate.clientMsgId === 'cm_removal0001'))[0]?.state, 'removed');
});

test('FR-MSG-035 AC-7: a member PC whose own copy goes appends nothing', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const onBob = await upload(bob, roomId, 'bob copy');
  await bob.svc.postFromUi(roomId, 'b', { attachments: [{ id: onBob, name: 'b.txt' }] });
  await net.idle();
  bob.svc.onFilesRemoved(['a'.repeat(64)]);
  await net.idle();
  assert.equal((await messages(alice, roomId)).some((candidate) => (candidate.system as Rec | undefined)?.event === 'files-removed'), false);
});

test('FR-MSG-035 AC-8: a log with a files-removed line is rebuilt and the file reads removed', async () => {
  const store = createMemoryRoomStore();
  const id = 'b'.repeat(64);
  const at = '2026-11-07T01:00:00.000Z';
  const lines: RoomMessage[] = [
    { seq: 1, clientMsgId: 'cm_rebuild0001', roomId: 'rm_rebuilt1', at, from: { node: 'alice', kind: 'human' }, to: [], text: 'x',
      attachments: [{ id, name: 'x.bin', size: 3, mime: 'application/octet-stream', kind: 'file' }] },
    { seq: 2, clientMsgId: 'cm_rebuild0002', roomId: 'rm_rebuilt1', at, from: { node: 'alice', kind: 'system' }, to: [], text: '',
      system: { event: 'files-removed', files: [id] } },
  ];
  await store.writeLog('rm_rebuilt1', lines);
  const net = new FakeNetwork();
  const alice = await net.add('alice', [], store, { files: true });
  assert.equal((await alice.svc.roomFile('rm_rebuilt1', id) as Rec).state, 'removed');
});

test('FR-MSG-035 AC-1 FR-MSG-028 AC-9: no stored file is counted unreferenced before every log and outbox is indexed', async () => {
  const fs = createMemoryBlobFs();
  await fs.mkdir('/data');
  const store = createMemoryRoomStore();
  const id = 'b'.repeat(64);
  await store.writeLog('rm_ready0001', [{ seq: 1, clientMsgId: 'cm_ready00001', roomId: 'rm_ready0001', at: '2026-11-07T01:00:00.000Z',
    from: { node: 'alice', kind: 'human' }, to: [], text: 'x', attachments: [{ id, name: 'x.bin', size: 3, mime: 'application/octet-stream', kind: 'file' }] }]);
  const files = createBlobStore({ fs, root: '/data/files', storageLimitBytes: () => MiB * 100, schedule: () => () => undefined,
    references: { ready: () => svc.fileReferences().ready(), isReferenced: (blob) => svc.fileReferences().isReferenced(blob) } });
  const svc = createRoomService({
    store, transport: { nodeName: () => 'alice', isConnected: () => false, call: async () => ({ ok: false, code: 'PEER_NOT_FOUND' }) },
    sessions: { list: () => [], agentForTyping: () => 'none' }, paster: { paste: async () => true }, notify: () => undefined,
    storage: { fs, dataDir: '/data', files, status: { state: 'ready', dirs: { filesDir: '/data/files', logsDir: '/data', roomsDir: '/data/rooms' } } },
    ...standaloneFileTransfer(() => 0),
  });
  assert.equal(svc.fileReferences().ready(), false);
  await svc.start();
  assert.equal(svc.fileReferences().ready(), true);
  assert.equal(svc.fileReferences().isReferenced(id), true);
});

test('FR-MSG-032 AC-8: sync pages, the join history and deliver batches are cut at 700 KiB of encoded JSON', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], undefined, { files: true });
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], undefined, { files: true });
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: 'pics', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  for (let n = 0; n < 30; n += 1) {
    const id = await upload(alice, roomId, `picture ${n}`);
    const sent = await alice.svc.postFromUi(roomId, '', { attachments: [{ id, name: `p${n}.jpg`, thumb: thumbOf(n) }] }) as Rec;
    assert.equal(sent.ok, true);
  }
  await net.idle();
  const page = await alice.svc.peerSync('bob', { roomId, afterSeq: 0, outbox: [], sessions: [] }) as Rec;
  assert.equal(page.code, 'NOT_IN_ROOM', 'bob has not joined yet');
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  assert.equal((await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false }) as Rec).ok, true);
  await net.idle();
  const sizes = net.calls.filter((call) => call.tool === ROOM_PEER.sync || call.tool === ROOM_PEER.join || call.tool === ROOM_PEER.deliver).map((call) => call.tool);
  assert.ok(sizes.length > 0);
  const synced = await alice.svc.peerSync('bob', { roomId, afterSeq: 0, outbox: [], sessions: [] }) as Rec;
  assert.ok(Buffer.byteLength(JSON.stringify(synced.messages)) <= PAGE_BYTES, 'one sync page');
  assert.equal(synced.more, true);
  const joinedFiles = (await messages(bob, roomId)).filter((message) => filesOf(message).length > 0).length;
  assert.equal(joinedFiles, 30, 'the joining PC got every page');
  // A member's outbox of 30 pictures is numbered at once; each deliver batch stays under the bound.
  net.online.delete('alice');
  for (let n = 0; n < 30; n += 1) {
    const id = await upload(bob, roomId, `bob picture ${n}`);
    await bob.svc.postFromUi(roomId, '', { attachments: [{ id, name: `b${n}.jpg`, thumb: thumbOf(n + 100) }] });
  }
  net.online.add('alice');
  net.calls.length = 0;
  await bob.svc.tick();
  await net.idle();
  const delivers = net.calls.filter((call) => call.tool === ROOM_PEER.deliver);
  assert.ok(delivers.length >= 2, `split into ${delivers.length}`);
  for (const call of delivers) assert.ok(Buffer.byteLength(JSON.stringify(call.args.messages)) <= PAGE_BYTES);
  assert.equal((await messages(alice, roomId)).filter((message) => filesOf(message).length > 0).length, 60);
});

test('FR-MSG-032 AC-8: a member outbox of photo messages is offered in sync calls that each fit the 1 MiB peer frame', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  // The keeping PC is away while bob sends three messages of ten photos each (each preview under 30 KB).
  net.online.delete('alice');
  for (let m = 0; m < 3; m += 1) {
    const files = [];
    for (let n = 0; n < 10; n += 1) files.push({ id: await upload(bob, roomId, `photo ${m}-${n}`), name: `p${m}${n}.jpg`, thumb: thumbOf(m * 10 + n) });
    const sent = await bob.svc.postFromUi(roomId, '', { attachments: files }) as Rec;
    assert.equal(sent.ok, true, JSON.stringify(sent).slice(0, 200));
  }
  net.online.add('alice');
  net.calls.length = 0;
  await bob.svc.tick();
  await net.idle();
  const syncs = net.calls.filter((call) => call.tool === ROOM_PEER.sync);
  assert.ok(syncs.length > 0);
  for (const call of net.calls) {
    const size = Buffer.byteLength(JSON.stringify(call.args));
    assert.ok(size <= PEER_MAX_FRAME_BYTES, `${call.tool} request ${size} bytes > ${PEER_MAX_FRAME_BYTES}`);
  }
  assert.equal((await messages(alice, roomId)).filter((message) => filesOf(message).length === 10).length, 3, 'every waiting message arrived');
});

test('FR-MSG-034 AC-6: a photo stored without resizing comes back byte for byte and its type is read from its first bytes', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'w' }], undefined, { files: true });
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  const photo = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1]), Buffer.from('Exif\0\0GPS-LAT-LONG'), Buffer.alloc(70_000, 9)]);
  const put = await alice.svc.uploadFile(roomId, chunks(photo.subarray(0, 2), photo.subarray(2, 9), photo.subarray(9))) as Rec;
  assert.equal(put.ok, true, JSON.stringify(put));
  assert.equal(put.mime, 'image/jpeg');
  await alice.svc.postFromUi(roomId, '', { attachments: [{ id: put.id, name: 'p.jpg' }] });
  const opened = await alice.svc.openRoomFile(roomId, put.id as string) as Rec & { read(): AsyncIterable<Uint8Array>; release(): void };
  const got: Buffer[] = [];
  for await (const chunk of opened.read()) got.push(Buffer.from(chunk));
  opened.release();
  const back = Buffer.concat(got);
  assert.equal(back.length, photo.length);
  assert.equal(createHash('sha256').update(back).digest('hex'), createHash('sha256').update(photo).digest('hex'));
});

test('FR-MSG-032 AC-9: the adopt frame carries no thumb and the adopting PC keeps the previews it already holds', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = await upload(alice, roomId, 'pic');
  await alice.svc.postFromUi(roomId, '', { clientMsgId: 'cm_adoptthumb', attachments: [{ id, name: 'p.jpg', thumb: thumbOf(3) }] });
  await net.idle();
  assert.equal((await alice.svc.transfer(roomId, 'bob') as Rec).ok, true);
  await net.idle();
  const adopt = net.calls.find((call) => call.tool === ROOM_PEER.adopt);
  assert.ok(adopt);
  assert.equal(JSON.stringify(adopt.args).includes('"thumb"'), false);
  const [file] = filesOf((await messages(bob, roomId)).find((candidate) => candidate.clientMsgId === 'cm_adoptthumb'));
  assert.equal(file?.thumb, thumbOf(3));
});

test('FR-MSG-032 AC-10: the webhook text says how many files and never a name, an id or an address', async () => {
  const { net, alice, bob, roomId } = await hostAndMember();
  const id = await upload(bob, roomId, 'secret plan');
  await bob.svc.postFromUi(roomId, '@alice look', { attachments: [{ id, name: 'secret-plan.txt' }] });
  await net.idle();
  const text = alice.webhooks.find((hook) => hook.includes('look'));
  assert.ok(text, JSON.stringify(alice.webhooks));
  assert.ok(text.endsWith('파일 1개'), text);
  assert.equal(text.includes('secret-plan'), false);
  assert.equal(text.includes(id), false);
  assert.equal(text.includes('/api/'), false);
  assert.equal(webhookMessageText('', 3), '파일 3개');
  assert.equal(webhookMessageText('y'.repeat(300), 2), `${'y'.repeat(200)} 파일 2개`);
  assert.equal(webhookMessageText('plain', 0), 'plain');
});

test('SEC-MSG-001 AC-3 AC-5: a peer that claims image/png for bytes that are not a picture gets them served as a plain file', async () => {
  const { alice, roomId } = await hostAndMember();
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
  const id = await upload(alice, roomId, svg);
  const posted = await alice.svc.peerPost('bob', { roomId, message: {
    clientMsgId: 'cm_fakeimage1', text: '', from: { node: 'bob', kind: 'human' }, to: [],
    attachments: [{ id, name: 'cat.png', size: Buffer.byteLength(svg), mime: 'image/png', kind: 'image' }],
  } }) as Rec;
  assert.equal(posted.ok, true, JSON.stringify(posted));
  const opened = await alice.svc.openRoomFile(roomId, id) as Rec & { release(): void };
  assert.equal(opened.ok, true, JSON.stringify(opened));
  opened.release();
  assert.equal((opened.attachment as Rec).mime, 'application/octet-stream');
  assert.equal((opened.attachment as Rec).kind, 'file');
  assert.equal((opened.attachment as Rec).name, 'cat.png');
});

test('FR-MSG-037 AC-3: an agent file that cannot be opened fails its own send only, also when that shows before the store reads it', async () => {
  const net = new FakeNetwork();
  const folder = path.resolve('/work/a1');
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], undefined, { files: true, agentFolders: { a1: folder } });
  await alice.blobFs!.mkdir(folder);
  await alice.blobFs!.writeFile(path.join(folder, 'locked.txt'), 'in use');
  await alice.svc.createRoom({ name: 'team', sessions: ['a1'], people: [] });
  // The memory store cannot follow a path with a Windows drive.
  alice.blobFs!.realpath = async (target) => target;
  const source = new Readable({ read() {} });
  alice.blobFs!.createReadStream = () => source;
  const put = alice.files!.put.bind(alice.files!);
  alice.files!.put = async (bytes, options) => {
    assert.ok(source.listenerCount('error') > 0, 'nobody listens for the error yet');
    source.destroy(new Error('EBUSY'));
    await new Promise((resolve) => setImmediate(resolve));
    return put(bytes, options);
  };
  const sent = alice.svc.postFromSession('a1', 'team', 'x', undefined, ['locked.txt']);
  await assert.rejects(sent.then((answer) => assert.fail(JSON.stringify(answer))), /EBUSY/u);
});
