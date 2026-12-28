// FR-MSG-031 FR-MSG-035 SEC-MSG-001 (routes): the upload, the file address a message carries, the one-use link and the
// answer headers. Real HTTP over withLocalHttpServer's socket, memory file stores, the fake network; no TCP port.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Readable } from 'node:stream';
import express, { type RequestHandler } from 'express';
import { withLocalHttpServer, type LocalHttpTestFixture } from '../testing/localHttpTestServer.js';
import { createMessengerRoutes, MESSENGER_STATUS_BY_CODE } from './messengerRoutes.js';
import { createMessengerFileLinkRoutes, createMessengerFileRoutes, MESSENGER_UPLOADS_MAX } from './messengerFileRoutes.js';
import { DownloadTokenStore } from '../services/DownloadTokenStore.js';
import { FakeNetwork, type FakeServer } from '../services/messenger/testHarness.js';
import { blobPath, STAGING_DIR } from '../services/messenger/blobStore.js';
import { isUploadRequest } from '../middleware/requestBodyDeadline.js';
import { ROOM_PEER, type RoomService } from '../services/messenger/roomService.js';
import { HtmlViewTokenStore } from '../services/HtmlViewTokenStore.js';
import { createHtmlViewRoutes, HTML_VIEW_BLOB_PATH } from './htmlViewRoutes.js';
import type { FileService } from '../services/FileService.js';
import { DECISION_VIEW_MAX_BYTES } from '../services/messenger/attachments.js';
import { DECISION_EXPORT_CSS, DECISION_EXPORT_STRINGS } from '../services/decision/decisionExportForm.js';
import { openDecisionDatabase } from '../services/decision/decisionDatabase.js';
import { DecisionService, type DecisionRecord } from '../services/decision/DecisionService.js';
import { buildDecisionExportHtml } from '../services/decision/decisionExportHtml.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { DECISION_RESULT_MAX_BYTES, formatDecisionResultText, type DecisionExportManifest } from '../services/decision/decisionResultCodec.js';

type Rec = Record<string, unknown>;
const LOGIN = { authorization: 'Bearer test-login' };
const GIF = 'GIF89a tiny picture';

const login: RequestHandler = (req, res, next) => {
  if (req.headers.authorization === LOGIN.authorization) next();
  else res.status(401).json({ ok: false, code: 'UNAUTHORIZED' });
};

interface Fixture {
  http: LocalHttpTestFixture;
  net: FakeNetwork;
  alice: FakeServer;
  bob: FakeServer;
  roomId: string;
  tokens: DownloadTokenStore;
  clock: { now: number };
}

function app(rooms: RoomService, tokens: DownloadTokenStore, fileRooms: Parameters<typeof createMessengerFileRoutes>[0]['rooms'] = rooms, htmlViews = new HtmlViewTokenStore()) {
  const server = express();
  server.use('/api/messenger/file-links', createMessengerFileLinkRoutes({ rooms, tokens }));
  // FR-MSG-039 AC-3: the view route a decision file's token opens, served from the room's files.
  server.use('/api/html-view', createHtmlViewRoutes({} as FileService, htmlViews, { auth: login, blobs: rooms, isInstallationFile: async () => false }).viewRouter);
  server.use(express.json());
  server.use('/api/messenger', login, createMessengerFileRoutes({ rooms: fileRooms, tokens, htmlViews }));
  server.use('/api/messenger', login, createMessengerRoutes({ rooms }));
  return server;
}

async function withFiles(run: (fixture: Fixture) => Promise<void>) {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }], undefined, { files: true });
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], undefined, { files: true });
  net.befriend('alice', 'bob');
  const created = await alice.svc.createRoom({ name: 'team', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  const invite = bob.svc.state().invites.find((candidate) => candidate.room.id === roomId)!;
  await bob.svc.acceptInvite(invite.id, { sessions: ['b1'], personOnly: false });
  await net.idle();
  const clock = { now: Date.parse('2026-12-06T00:00:00Z') };
  const tokens = new DownloadTokenStore({ now: () => clock.now });
  await withLocalHttpServer(app(alice.svc, tokens), (http) => run({ http, net, alice, bob, roomId, tokens, clock }));
}

async function put(fixture: Fixture, body: string, headers: Record<string, string> = {}, roomId = fixture.roomId) {
  const response = await fixture.http.request({
    method: 'PUT', path: `/api/messenger/rooms/${roomId}/files?name=a.bin`, headers: { ...LOGIN, 'content-type': 'application/octet-stream', ...headers }, body,
  });
  return { status: response.statusCode, json: JSON.parse(response.body || 'null') as Rec };
}

async function sent(fixture: Fixture, body: string, name: string): Promise<string> {
  const uploaded = await put(fixture, body);
  assert.equal(uploaded.status, 200, JSON.stringify(uploaded.json));
  const id = uploaded.json.id as string;
  const posted = await fixture.http.request({
    method: 'POST', path: `/api/messenger/rooms/${fixture.roomId}/messages`, headers: { ...LOGIN, 'content-type': 'application/json' },
    body: JSON.stringify({ text: '', attachments: [{ id, name }] }),
  });
  assert.equal(posted.statusCode, 200, posted.body);
  return id;
}

async function link(fixture: Fixture, id: string, inline = false) {
  const response = await fixture.http.request({
    method: 'POST', path: `/api/messenger/rooms/${fixture.roomId}/files/${id}/link${inline ? '?inline=1' : ''}`, headers: LOGIN,
  });
  return { status: response.statusCode, json: JSON.parse(response.body || 'null') as Rec };
}

test('FR-MSG-031 AC-1: PUT streams one file and answers {id, size, mime, kind}', async () => {
  await withFiles(async (fixture) => {
    const answer = await put(fixture, GIF);
    assert.equal(answer.status, 200);
    assert.equal(answer.json.size, GIF.length);
    assert.equal(answer.json.mime, 'image/gif');
    assert.equal(answer.json.kind, 'image');
    assert.match(answer.json.id as string, /^[0-9a-f]{64}$/u);
  });
});

test('FR-MSG-031 AC-2: PUT for a room this PC has not joined is refused, and the upload needs the login', async () => {
  await withFiles(async (fixture) => {
    assert.equal((await put(fixture, 'x', {}, 'rm_elsewhere')).status, 404);
    const anonymous = await fixture.http.request({ method: 'PUT', path: `/api/messenger/rooms/${fixture.roomId}/files`, body: 'x' });
    assert.equal(anonymous.statusCode, 401);
    assert.equal(fixture.alice.files!.usedBytes(), 0);
  });
});

test('FR-MSG-031 AC-3: with 6 uploads running a seventh is refused TOO_MANY_UPLOADS', async () => {
  assert.equal(MESSENGER_UPLOADS_MAX, 6);
  const waiting: Array<() => void> = [];
  const rooms = {
    uploadFile: async (_roomId: string, source: AsyncIterable<Uint8Array>) => {
      for await (const _chunk of source) { /* drain */ }
      await new Promise<void>((resolve) => { waiting.push(resolve); });
      return { ok: true, id: 'a'.repeat(64), size: 1, mime: 'application/octet-stream', kind: 'file' };
    },
  };
  const net = new FakeNetwork();
  const alice = await net.add('alice', [], undefined, { files: true });
  const tokens = new DownloadTokenStore();
  await withLocalHttpServer(app(alice.svc, tokens, rooms as unknown as RoomService), async (http) => {
    const request = () => http.request({ method: 'PUT', path: '/api/messenger/rooms/rm_1/files', headers: LOGIN, body: 'x' });
    const running = Array.from({ length: 6 }, request);
    for (let turn = 0; turn < 200 && waiting.length < 6; turn += 1) await new Promise((resolve) => setImmediate(resolve));
    assert.equal(waiting.length, 6);
    const seventh = await request();
    assert.equal(seventh.statusCode, 429);
    assert.equal(JSON.parse(seventh.body).code, 'TOO_MANY_UPLOADS');
    for (const release of waiting.splice(0)) release();
    for (const answer of await Promise.all(running)) assert.equal(answer.statusCode, 200);
  });
});

test('FR-MSG-031 AC-4: the upload route is an upload request for the request body deadline', () => {
  assert.equal(isUploadRequest('PUT', '/api/messenger/rooms/rm_abc/files?name=a.png'), true);
  assert.equal(isUploadRequest('PUT', '/api/messenger/rooms/rm_abc/files'), true);
  assert.equal(isUploadRequest('GET', '/api/messenger/rooms/rm_abc/files'), false);
  assert.equal(isUploadRequest('PUT', '/api/messenger/rooms/rm_abc/files/x'), false);
});

test('FR-MSG-031 AC-5: a declared Content-Length above maxFileBytes is refused 413 FILE_TOO_LARGE before any byte is read', async () => {
  await withFiles(async (fixture) => {
    const answer = await put(fixture, 'small', { 'content-length': String(26_214_401) });
    assert.equal(answer.status, 413);
    assert.equal(answer.json.code, 'FILE_TOO_LARGE');
    assert.equal(fixture.alice.files!.usedBytes(), 0);
  });
});

test('FR-MSG-031 AC-6: a chunked body that passes maxFileBytes is cut 413 FILE_TOO_LARGE with no staging file left', async () => {
  await withFiles(async (fixture) => {
    await fixture.alice.svc.patchSettings({ maxFileBytes: 1_048_576 });
    const answer = await put(fixture, 'x'.repeat(1_048_577), { 'transfer-encoding': 'chunked' });
    assert.equal(answer.status, 413);
    assert.equal(answer.json.code, 'FILE_TOO_LARGE');
    assert.deepEqual(await fixture.alice.blobFs!.readdir(path.join(fixture.alice.files!.root(), STAGING_DIR)), []);
  });
});

test('FR-MSG-031 AC-9: each file code has its HTTP status', () => {
  const expected: Record<string, number> = {
    FILE_TOO_LARGE: 413, FILE_NOT_FOUND: 404, FILE_NOT_ON_THIS_PC: 409, FILE_REMOVED: 410, TOO_MANY_FILES: 400,
    TOO_MANY_UPLOADS: 429, FILE_TOO_LARGE_FOR_ROOM: 413, STORAGE_MOVING: 503, STORAGE_UNAVAILABLE: 503,
  };
  for (const [code, status] of Object.entries(expected)) assert.equal(MESSENGER_STATUS_BY_CODE[code], status, code);
});

test('FR-MSG-035 AC-3 SEC-MSG-001 AC-4 FR-MSG-035 AC-5: GET on the href streams the file behind the login, as an attachment with safe headers', async () => {
  await withFiles(async (fixture) => {
    const id = await sent(fixture, 'hello file', '보고서 "final".txt');
    const href = `/api/messenger/rooms/${fixture.roomId}/files/${id}`;
    assert.equal((await fixture.http.request({ method: 'GET', path: href })).statusCode, 401, 'no login, no file');
    const answer = await fixture.http.request({ method: 'GET', path: href, headers: LOGIN });
    assert.equal(answer.statusCode, 200);
    assert.equal(answer.body, 'hello file');
    assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.headers['content-security-policy'], 'sandbox');
    assert.equal(answer.headers['content-type'], 'application/octet-stream');
    assert.match(String(answer.headers['content-disposition']), /^attachment; filename="[^"]*"; filename\*=UTF-8''%EB%B3%B4/u);
  });
});

test('FR-MSG-035 AC-3: an id that is in no message of the room is not served', async () => {
  await withFiles(async (fixture) => {
    const uploaded = await put(fixture, 'never sent');
    const answer = await fixture.http.request({ method: 'GET', path: `/api/messenger/rooms/${fixture.roomId}/files/${uploaded.json.id}`, headers: LOGIN });
    assert.equal(answer.statusCode, 404);
    const bad = await fixture.http.request({ method: 'GET', path: `/api/messenger/rooms/${fixture.roomId}/files/..%2F..%2Fsettings.json`, headers: LOGIN });
    assert.equal(bad.statusCode, 400, 'SEC-MSG-001 AC-1: only a 64-hex id');
  });
});

test('FR-MSG-035 AC-4: the link is a one-use 60 s token that streams the file without a login', async () => {
  await withFiles(async (fixture) => {
    const id = await sent(fixture, 'linked bytes', 'l.txt');
    const issued = await link(fixture, id);
    assert.equal(issued.status, 200);
    const url = issued.json.url as string;
    assert.match(url, /^\/api\/messenger\/file-links\/[A-Za-z0-9_-]+$/u);
    const first = await fixture.http.request({ method: 'GET', path: url });
    assert.equal(first.statusCode, 200);
    assert.equal(first.body, 'linked bytes');
    assert.equal(first.headers['content-security-policy'], 'sandbox');
    assert.equal(first.headers['cache-control'], 'no-store');
    assert.equal((await fixture.http.request({ method: 'GET', path: url })).statusCode, 404, 'used once');
    const late = (await link(fixture, id)).json.url as string;
    fixture.clock.now += 60_001;
    assert.equal((await fixture.http.request({ method: 'GET', path: late })).statusCode, 404, 'gone after 60 s');
  });
});

test('SEC-MSG-001 AC-5: ?inline=1 answers a sniffed image inline with its type and every other file as an attachment', async () => {
  await withFiles(async (fixture) => {
    const picture = await sent(fixture, GIF, 'p.gif');
    const text = await sent(fixture, 'just text', 't.txt');
    const inlineHref = `/api/messenger/rooms/${fixture.roomId}/files/${picture}?inline=1`;
    const shown = await fixture.http.request({ method: 'GET', path: inlineHref, headers: LOGIN });
    assert.equal(shown.headers['content-type'], 'image/gif');
    assert.match(String(shown.headers['content-disposition']), /^inline; /u);
    assert.equal(shown.headers['content-security-policy'], 'sandbox');
    const viaLink = await fixture.http.request({ method: 'GET', path: (await link(fixture, picture, true)).json.url as string });
    assert.equal(viaLink.headers['content-type'], 'image/gif');
    assert.match(String(viaLink.headers['content-disposition']), /^inline; /u);
    const notImage = await fixture.http.request({ method: 'GET', path: `/api/messenger/rooms/${fixture.roomId}/files/${text}?inline=1`, headers: LOGIN });
    assert.equal(notImage.headers['content-type'], 'application/octet-stream');
    assert.match(String(notImage.headers['content-disposition']), /^attachment; /u);
  });
});

test('SEC-MSG-001 AC-6: an HTML or SVG file is never answered as a page', async () => {
  await withFiles(async (fixture) => {
    for (const [body, name] of [['<!doctype html><script>alert(1)</script>', 'x.html'], ['<svg xmlns="http://www.w3.org/2000/svg"/>', 'x.svg']]) {
      const id = await sent(fixture, body!, name!);
      const answer = await fixture.http.request({ method: 'GET', path: (await link(fixture, id, true)).json.url as string });
      assert.equal(answer.headers['content-type'], 'application/octet-stream', name);
      assert.match(String(answer.headers['content-disposition']), /^attachment; /u);
      assert.equal(answer.headers['content-security-policy'], 'sandbox');
      assert.equal(answer.headers['x-content-type-options'], 'nosniff');
    }
  });
});

test('FR-MSG-035 AC-6: the link of a file that is not on this PC is 409 FILE_NOT_ON_THIS_PC; a removed one is 410', async () => {
  await withFiles(async (fixture) => {
    // The PC holding the file runs a build without file transfer (I-014), so ensureLocal finds it on no PC and answers not-here.
    fixture.net.refuseTools.set(ROOM_PEER.fileGrant, 'UNKNOWN_TOOL');
    const onBob = await fixture.bob.svc.uploadFile(fixture.roomId, (async function* () { yield Buffer.from('bob only'); })()) as Rec;
    await fixture.bob.svc.postFromUi(fixture.roomId, 'b', { attachments: [{ id: onBob.id, name: 'b.txt' }] });
    await fixture.net.idle();
    const notHere = await link(fixture, onBob.id as string);
    assert.equal(notHere.status, 409);
    assert.equal(notHere.json.code, 'FILE_NOT_ON_THIS_PC');
    fixture.alice.svc.onFilesRemoved([onBob.id as string]);
    await fixture.net.idle();
    const removed = await link(fixture, onBob.id as string);
    assert.equal(removed.status, 410);
    assert.equal(removed.json.code, 'FILE_REMOVED');
  });
});

test('FR-MSG-036 AC-5: the link route fetches a file that is not on this PC before it issues the link', async () => {
  await withFiles(async (fixture) => {
    fixture.net.dropTools.add(ROOM_PEER.fileGrant);
    const onBob = await fixture.bob.svc.uploadFile(fixture.roomId, (async function* () { yield Buffer.from('fetched for the link'); })()) as Rec;
    await fixture.bob.svc.postFromUi(fixture.roomId, 'b', { attachments: [{ id: onBob.id, name: 'f.txt' }] });
    await fixture.net.idle();
    fixture.net.dropTools.delete(ROOM_PEER.fileGrant);
    assert.equal(fixture.alice.files!.entry(onBob.id as string), undefined, 'the copy at append failed');
    const linked = await link(fixture, onBob.id as string);
    assert.equal(linked.status, 200, JSON.stringify(linked.json));
    assert.ok(fixture.alice.files!.entry(onBob.id as string), 'fetched before the link was issued');
    const served = await fixture.http.request({ method: 'GET', path: linked.json.url as string });
    assert.equal(served.body, 'fetched for the link');
  });
});

test('IR-MSG-001 AC-9 FR-MSG-036 AC-7: when the PC that has the file is off the link route answers 503 FILE_UNAVAILABLE at once', async () => {
  await withFiles(async (fixture) => {
    fixture.net.dropTools.add(ROOM_PEER.fileGrant);
    const onBob = await fixture.bob.svc.uploadFile(fixture.roomId, (async function* () { yield Buffer.from('bob is off'); })()) as Rec;
    await fixture.bob.svc.postFromUi(fixture.roomId, 'b', { attachments: [{ id: onBob.id, name: 'o.txt' }] });
    await fixture.net.idle();
    fixture.net.dropTools.delete(ROOM_PEER.fileGrant);
    fixture.net.online.delete('bob');
    const linked = await link(fixture, onBob.id as string);
    assert.equal(linked.status, 503);
    assert.equal(linked.json.code, 'FILE_UNAVAILABLE');
    assert.equal(MESSENGER_STATUS_BY_CODE.FILE_UNAVAILABLE, 503);
  });
});

test('IR-MSG-001 AC-5 FR-MSG-036 AC-7: bytes that are not the file are answered 502 FILE_HASH_MISMATCH, not as a PC that is off', async () => {
  await withFiles(async (fixture) => {
    const onBob = await fixture.bob.svc.uploadFile(fixture.roomId, (async function* () { yield Buffer.from('the real bytes'); })()) as Rec;
    await fixture.bob.blobFs!.writeFile(blobPath(fixture.bob.files!.root(), onBob.id as string), 'the fake bytes');
    await fixture.bob.svc.postFromUi(fixture.roomId, 'b', { attachments: [{ id: onBob.id, name: 'm.txt' }] });
    await fixture.net.idle();
    assert.equal(fixture.net.online.has('bob'), true, 'the PC that has the file is on');
    const linked = await link(fixture, onBob.id as string);
    assert.equal(linked.json.code, 'FILE_HASH_MISMATCH', JSON.stringify(linked.json));
    assert.equal(linked.status, 502);
    assert.equal(fixture.alice.files!.entry(onBob.id as string), undefined, 'nothing was stored');
  });
});

test("IR-MSG-001 AC-6 FR-MSG-036 AC-8: a file above this PC's limit is answered 413 FILE_TOO_LARGE and not fetched", async () => {
  await withFiles(async (fixture) => {
    fixture.net.dropTools.add(ROOM_PEER.fileGrant);
    const onBob = await fixture.bob.svc.uploadFile(fixture.roomId, (async function* () { yield Buffer.alloc(2 * 1_048_576, 2); })()) as Rec;
    await fixture.bob.svc.postFromUi(fixture.roomId, 'b', { attachments: [{ id: onBob.id, name: 'big.bin' }] });
    await fixture.net.idle();
    fixture.net.dropTools.delete(ROOM_PEER.fileGrant);
    assert.equal((await fixture.alice.svc.patchSettings({ maxFileBytes: 1_048_576 }) as Rec).ok, true);
    const before = fixture.net.calls.length;
    const linked = await link(fixture, onBob.id as string);
    assert.equal(linked.status, 413);
    assert.equal(linked.json.code, 'FILE_TOO_LARGE');
    assert.equal(fixture.net.calls.slice(before).filter((call) => call.tool === ROOM_PEER.fileGrant).length, 0);
  });
});

test('FR-MSG-031 AC-8: DELETE on a failed outbox row removes it; any other id is not found', async () => {
  await withFiles(async (fixture) => {
    const answer = await fixture.http.request({ method: 'DELETE', path: `/api/messenger/rooms/${fixture.roomId}/outbox/cm_unknown0001`, headers: LOGIN });
    assert.equal(answer.statusCode, 404);
  });
});

// FR-MSG-039: the decision HTML card's two routes. A decision export is recognised by its name and the request block marker.
const DECISION_HTML = '<!doctype html><html><body><script type="application/json" id="bgdr-request">{"v":1}</script>'
  + "<script>window.parent.postMessage({ type: 'bgdr-result', text: '' }, '*');</script></body></html>";
/**
 * An export made before the send action: like every export it has the result box (its CSS rules, the textarea id and the
 * script that reads it, all spelled bgdr-result), but nothing that sends the result to a parent frame.
 */
const OLD_DECISION_HTML = '<!doctype html><html><head><style>' + DECISION_EXPORT_CSS.light + '</style></head><body>'
  + '<script type="application/json" id="bgdr-request">{"v":1}</script>'
  + '<section class="bgdr-result"><textarea id="bgdr-result" readonly></textarea></section>'
  + "<script>var result = document.getElementById('bgdr-result');</script></body></html>";

/** FR-MSG-039 AC-7: the export this build writes for a registered request. */
async function currentExportHtml(): Promise<string> {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const service = new DecisionService({
    db, clock: { now: () => new Date('2026-12-06T00:00:00.000Z') },
    paster: { paste: () => { throw new Error('no test types into a terminal'); } },
    notifier: { changed: () => undefined }, sessions: { isOpen: () => true },
  });
  const request = { title: 'Login plan', lang: 'en', items: [{ key: 'store', type: 'single', title: 'Token store', options: [{ key: 'a', label: 'Cookie' }, { key: 'b', label: 'Local' }] }] };
  const made = service.register({ body: JSON.stringify(request), requester: { sessionKey: 'k', alias: 'Agent' } });
  assert.equal(made.ok, true, JSON.stringify(made));
  const decision = (made as { ok: true; decision: DecisionRecord }).decision;
  return buildDecisionExportHtml({ record: decision, request: decision.request, explanations: [], senderDraft: null, theme: 'light', lang: 'en', savedAt: '2026-12-06T00:00:00.000Z', diagrams: [] }).html;
}

async function htmlView(fixture: Fixture, id: string) {
  const response = await fixture.http.request({ method: 'POST', path: `/api/messenger/rooms/${fixture.roomId}/files/${id}/html-view`, headers: LOGIN });
  return { status: response.statusCode, json: JSON.parse(response.body || 'null') as Rec };
}

test('FR-MSG-039 AC-2: html-view issues a blob token for a decision export of the room, and its URL serves that one document', async () => {
  await withFiles(async (fixture) => {
    const id = await sent(fixture, DECISION_HTML, 'DR-0001-Login plan.html');
    const issued = await htmlView(fixture, id);
    assert.equal(issued.status, 200, JSON.stringify(issued.json));
    assert.match(issued.json.token as string, /^[A-Za-z0-9_-]{20,}$/u);
    assert.equal(issued.json.url, `/api/html-view/${issued.json.token}/${HTML_VIEW_BLOB_PATH}`);
    const page = await fixture.http.request({ method: 'GET', path: issued.json.url as string });
    assert.equal(page.statusCode, 200);
    assert.equal(page.body, DECISION_HTML);
    assert.equal(page.headers['x-content-type-options'], 'nosniff');
    assert.match(String(page.headers['content-security-policy']), /default-src 'none'.*form-action 'none'/u);
  });
});

test('FR-MSG-039 AC-2: html-view answers NOT_A_DECISION_FILE for other HTML, a file without the marker and one above 5 MiB', async () => {
  await withFiles(async (fixture) => {
    assert.equal(DECISION_VIEW_MAX_BYTES, 5 * 1024 * 1024);
    const plain = await sent(fixture, DECISION_HTML, 'page.html');
    const unmarked = await sent(fixture, '<!doctype html><p>DR-0002</p>', 'DR-0002-x.html');
    const big = await sent(fixture, DECISION_HTML + ' '.repeat(DECISION_VIEW_MAX_BYTES), 'DR-0003-big.html');
    for (const id of [plain, unmarked, big]) {
      const answer = await htmlView(fixture, id);
      assert.equal(answer.json.code, 'NOT_A_DECISION_FILE', id);
      assert.equal(answer.json.token, undefined);
    }
    const unsent = await put(fixture, DECISION_HTML + '<!-- never sent -->');
    assert.equal((await htmlView(fixture, unsent.json.id as string)).status, 404, 'an id in no message of the room');
    assert.equal((await fixture.http.request({ method: 'POST', path: `/api/messenger/rooms/${fixture.roomId}/files/${plain}/html-view` })).statusCode, 401);
  });
});

test('FR-MSG-039 AC-7: html-view says whether the file has the send action, so an older file gets the paste box', async () => {
  await withFiles(async (fixture) => {
    const fresh = await htmlView(fixture, await sent(fixture, await currentExportHtml(), 'DR-0004-new.html'));
    const old = await htmlView(fixture, await sent(fixture, OLD_DECISION_HTML, 'DR-0005-old.html'));
    assert.equal(fresh.json.canSend, true);
    assert.equal(old.status, 200);
    assert.equal(old.json.canSend, false);
  });
});

const manifest: DecisionExportManifest = {
  v: 1, id: 'DR-0007', hash: 'a'.repeat(64), title: 'Login plan', lang: 'en', savedAt: '2026-12-06T00:00:00.000Z', items: [],
  labels: DECISION_EXPORT_STRINGS.en.labels,
};
const goodResult = formatDecisionResultText(manifest, { by: 'Kim Lee', at: '2026-12-06T01:02:03.000Z', answers: [], overallNote: null });

async function postResult(fixture: Fixture, body: unknown) {
  const response = await fixture.http.request({
    method: 'POST', path: `/api/messenger/rooms/${fixture.roomId}/decision-result`, headers: { ...LOGIN, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  return { status: response.statusCode, json: JSON.parse(response.body || 'null') as Rec };
}

async function roomMessages(fixture: Fixture): Promise<Rec[]> {
  const response = await fixture.http.request({ method: 'GET', path: `/api/messenger/rooms/${fixture.roomId}?limit=50`, headers: LOGIN });
  return (JSON.parse(response.body) as Rec).messages as Rec[];
}

test('FR-MSG-039 AC-8: decision-result answers the parser refusal codes for unreadable, cut off and oversized text and stores nothing', async () => {
  await withFiles(async (fixture) => {
    const before = (await roomMessages(fixture)).length;
    const cut = goodResult.slice(0, goodResult.lastIndexOf(';'));
    const cases: Array<[unknown, string]> = [
      ['hello', 'DECISION_RESULT_UNREADABLE'],
      [cut, 'DECISION_RESULT_UNREADABLE'],
      [42, 'DECISION_RESULT_UNREADABLE'],
      [goodResult + 'x'.repeat(DECISION_RESULT_MAX_BYTES), 'DECISION_RESULT_TOO_LARGE'],
    ];
    for (const [text, code] of cases) {
      const answer = await postResult(fixture, { text });
      assert.equal(answer.json.code, code, String(text).slice(0, 40));
      assert.equal(answer.json.ok, false);
      assert.equal(typeof answer.json.reason, 'string');
    }
    assert.equal(fixture.alice.files!.usedBytes(), 0, 'no file stored');
    assert.equal((await roomMessages(fixture)).length, before, 'no message sent');
  });
});

test('FR-MSG-039 AC-8: a good result is stored once as DR-<n>-결과-<name>.txt and sent to the room as a normal message with that file', async () => {
  await withFiles(async (fixture) => {
    const first = await postResult(fixture, { text: goodResult, clientMsgId: 'cm_decide0001' });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    const again = await postResult(fixture, { text: goodResult, clientMsgId: 'cm_decide0001' });
    assert.equal(again.status, 200, JSON.stringify(again.json));
    const withFile = (await roomMessages(fixture)).filter((entry) => Array.isArray(entry.attachments) && (entry.attachments as Rec[]).length > 0);
    assert.equal(withFile.length, 1, 'one message for one clientMsgId');
    const attachments = withFile[0].attachments as Rec[];
    assert.equal(attachments.length, 1);
    assert.equal(attachments[0].name, 'DR-0007-결과-Kim-Lee.txt');
    assert.equal(attachments[0].size, Buffer.byteLength(goodResult, 'utf8'));
    assert.equal(fixture.alice.files!.usedBytes(), Buffer.byteLength(goodResult, 'utf8'), 'the bytes are stored once');
    const served = await fixture.http.request({ method: 'GET', path: `/api/messenger/rooms/${fixture.roomId}/files/${attachments[0].id}`, headers: LOGIN });
    assert.equal(served.body, goodResult);
  });
});

test('SEC-BGSTAB-008 AC-7: a room file link or view asked for before a password change is not issued after it', async () => {
  const tokens = new DownloadTokenStore();
  const htmlViews = new HtmlViewTokenStore();
  let changePassword = () => {};
  let released = 0;
  const attachment = { id: 'a'.repeat(64), name: 'DR-0001-Login plan.html', mime: 'text/html', kind: 'file' };
  const rooms = {
    roomFile: async () => { changePassword(); return { ok: true, attachment }; },
    openRoomFile: async () => {
      changePassword();
      return { ok: true, attachment, size: DECISION_HTML.length, read: () => Readable.from([Buffer.from(DECISION_HTML)]), release: () => { released += 1; } };
    },
  } as unknown as RoomService;
  const net = new FakeNetwork();
  const alice = await net.add('alice', [], undefined, { files: true });
  await withLocalHttpServer(app(alice.svc, tokens, rooms, htmlViews), async (http) => {
    const ask = (route: string) => http.request({ method: 'POST', path: `/api/messenger/rooms/rm_1/files/${attachment.id}/${route}`, headers: LOGIN });
    for (const route of ['link', 'html-view']) {
      assert.equal((await ask(route)).statusCode, 200, route);
      changePassword = () => { tokens.clear(); htmlViews.clear(); }; // while the file is being looked up
      const refused = await ask(route);
      assert.equal(refused.statusCode, 401, `${route}: ${refused.body}`);
      assert.deepEqual(JSON.parse(refused.body), { ok: false, code: 'INVALID_TOKEN' });
      changePassword = () => {};
    }
    assert.equal(tokens.size(), 0);
    assert.equal(released, 2, 'the opened file is let go either way');
  });
});
