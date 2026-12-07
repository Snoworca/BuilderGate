// IR-MSG-001 AC-3, SEC-MSG-002 AC-1 AC-4 AC-5 AC-6 AC-7 AC-8: the room-file HTTP route on an https LAN listener and its
// streaming client. The route is driven with request and response objects in memory; the client gets an injected TLS
// connection, so no test opens a socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createFileGrants } from './fileGrant.js';
import { createFileHttpGet, createRoomFileRawHandler, ROOM_FILE_PATH, type FileHttpConnect, type PeerFileSource } from './fileHttp.js';

const A = 'a'.repeat(64);
const BODY = Buffer.from('0123456789abcdefghij');
const FP = 'ab'.repeat(32);

function setup(options: { member?: (node: string) => boolean; deny?: string | null } = {}) {
  const clock = { now: 1_000_000 };
  const grants = createFileGrants({ secret: () => Buffer.alloc(32, 1), now: () => clock.now });
  const opened: Array<{ node: string; roomId: string; id: string }> = [];
  let released = 0;
  const files: PeerFileSource = {
    openFileForPeer: async (node, roomId, id) => {
      opened.push({ node, roomId, id });
      if (!(options.member ?? (() => true))(node) || roomId !== 'rm_1' || id !== A) return { ok: false, code: 'FILE_NOT_FOUND' };
      return {
        ok: true,
        size: BODY.length,
        read: (range) => Readable.from([BODY.subarray(range?.start ?? 0, range?.end === undefined ? undefined : range.end + 1)]),
        release: () => { released += 1; },
      };
    },
  };
  const access: string[] = [];
  const handler = createRoomFileRawHandler({
    grants,
    files,
    checkAccess: (request) => { access.push(request.socket.remoteAddress ?? ''); return options.deny ?? null; },
  });
  return { grants, handler, opened, access, clock, released: () => released };
}

interface Answer { handled: boolean; status: number; headers: Record<string, string>; body: Buffer }

async function request(handler: (req: IncomingMessage, res: ServerResponse) => boolean, input: { url: string; headers?: Record<string, string>; encrypted?: boolean; method?: string }): Promise<Answer> {
  const chunks: Buffer[] = [];
  const headers: Record<string, string> = {};
  const res = new Writable({ write(chunk: Buffer, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } }) as unknown as ServerResponse & Writable;
  Object.assign(res, {
    statusCode: 200,
    setHeader(name: string, value: string | number) { headers[name.toLowerCase()] = String(value); return res; },
    getHeader(name: string) { return headers[name.toLowerCase()]; },
  });
  const finished = new Promise<void>((resolve) => { res.on('finish', resolve); res.on('close', resolve); });
  const req = Object.assign(Readable.from([]), {
    url: input.url,
    method: input.method ?? 'GET',
    headers: Object.fromEntries(Object.entries(input.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v])),
    socket: { remoteAddress: '192.168.0.9', encrypted: input.encrypted ?? true },
  }) as unknown as IncomingMessage;
  const handled = handler(req, res);
  if (handled) await finished;
  return { handled, status: res.statusCode, headers, body: Buffer.concat(chunks) };
}

const url = (room = 'rm_1', id = A) => `${ROOM_FILE_PATH}?room=${room}&id=${id}`;
const auth = (token: string) => ({ Authorization: `BG-File ${token}` });

test('IR-MSG-001 AC-3: the route streams the file as application/octet-stream with nosniff to a valid grant', async () => {
  const { grants, handler, released } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const answer = await request(handler, { url: url(), headers: auth(token) });
  assert.equal(answer.status, 200);
  assert.equal(answer.headers['content-type'], 'application/octet-stream');
  assert.equal(answer.headers['x-content-type-options'], 'nosniff');
  assert.equal(answer.headers['cache-control'], 'no-store');
  assert.equal(answer.headers['content-length'], String(BODY.length));
  assert.equal(answer.body.toString('utf8'), BODY.toString('utf8'));
  assert.equal(released(), 1);
});

test('IR-MSG-001 AC-3: one Range: bytes=n- is honoured with 206 and Content-Range', async () => {
  const { grants, handler } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const answer = await request(handler, { url: url(), headers: { ...auth(token), Range: 'bytes=12-' } });
  assert.equal(answer.status, 206);
  assert.equal(answer.headers['content-range'], `bytes 12-${BODY.length - 1}/${BODY.length}`);
  assert.equal(answer.headers['content-length'], String(BODY.length - 12));
  assert.equal(answer.body.toString('utf8'), BODY.subarray(12).toString('utf8'));
});

test('IR-MSG-001 AC-3: a range at or past the end is 416 and any other range form is refused', async () => {
  const { grants, handler } = setup();
  for (const range of [`bytes=${BODY.length}-`, 'bytes=0-4', 'bytes=1-,5-', 'items=0-']) {
    const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
    const answer = await request(handler, { url: url(), headers: { ...auth(token), Range: range } });
    assert.equal(answer.status, 416, range);
  }
});

test('IR-MSG-001 AC-3: the allow-list of the LAN listener is checked before the grant, and a denied address spends nothing', async () => {
  const { grants, handler, opened, access } = setup({ deny: 'LAN_ADDRESS_DENIED' });
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const answer = await request(handler, { url: url(), headers: auth(token) });
  assert.equal(answer.status, 403);
  assert.equal(JSON.parse(answer.body.toString('utf8')).code, 'LAN_ADDRESS_DENIED');
  assert.deepEqual(access, ['192.168.0.9']);
  assert.deepEqual(opened, []);
  assert.equal(grants.spend(token, { room: 'rm_1', id: A }).ok, true, 'the grant was not spent');
});

test('IR-MSG-001 AC-3: the route answers only on an https listener and leaves other paths to the next handler', async () => {
  const { grants, handler, opened } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const plain = await request(handler, { url: url(), headers: auth(token), encrypted: false });
  assert.equal(plain.status, 404);
  assert.deepEqual(opened, []);
  assert.equal((await request(handler, { url: '/mcp/contact-request', headers: auth(token) })).handled, false);
});

test('SEC-MSG-002 AC-6: the token is read only from the Authorization header, never from the address', async () => {
  const { grants, handler, opened } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const inQuery = await request(handler, { url: `${url()}&token=${token}` });
  assert.equal(inQuery.status, 401);
  const bearer = await request(handler, { url: url(), headers: { Authorization: `Bearer ${token}` } });
  assert.equal(bearer.status, 401);
  assert.deepEqual(opened, []);
  assert.equal(inQuery.body.includes(token), false, 'the answer never repeats the token');
});

test('SEC-MSG-002 AC-4: a grant is spent by the first request; a second request with it is refused', async () => {
  const { grants, handler } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  assert.equal((await request(handler, { url: url(), headers: auth(token) })).status, 200);
  const again = await request(handler, { url: url(), headers: auth(token) });
  assert.equal(again.status, 403);
  assert.equal(JSON.parse(again.body.toString('utf8')).code, 'GRANT_SPENT');
  assert.equal(again.body.includes(token), false);
});

test('SEC-MSG-002 AC-3: a grant for another room or file is refused by the route', async () => {
  const { grants, handler, opened } = setup();
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const answer = await request(handler, { url: url('rm_2'), headers: auth(token) });
  assert.equal(answer.status, 403);
  assert.deepEqual(opened, []);
});

test('SEC-MSG-002 AC-1 AC-5: the node named in the grant is asked for again, and a node that is no longer a joined member gets nothing', async () => {
  const { grants, handler, opened } = setup({ member: (node) => node !== 'bob' });
  const { token } = grants.issue({ room: 'rm_1', id: A, node: 'bob' });
  const answer = await request(handler, { url: url(), headers: auth(token) });
  assert.equal(answer.status, 404);
  assert.equal(JSON.parse(answer.body.toString('utf8')).code, 'FILE_NOT_FOUND');
  assert.deepEqual(opened, [{ node: 'bob', roomId: 'rm_1', id: A }]);
});

function fakeConnect(options: { fingerprint?: string; status?: number; body?: Buffer[] } = {}) {
  const connected: string[] = [];
  const gets: Array<{ path: string; headers: Record<string, string> }> = [];
  let closed = 0;
  const connect: FileHttpConnect = async (target) => {
    connected.push(target.href);
    return {
      fingerprint: options.fingerprint ?? FP,
      get: async (path, headers) => {
        gets.push({ path, headers });
        return { status: options.status ?? 200, body: Readable.from(options.body ?? [BODY]) };
      },
      close: () => { closed += 1; },
    };
  };
  return { connect, connected, gets, closed: () => closed };
}

async function drain(body: AsyncIterable<Uint8Array>): Promise<string> {
  const parts: Buffer[] = [];
  for await (const chunk of body) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts).toString('utf8');
}

test('SEC-MSG-002 AC-6: the client carries the token only in Authorization: BG-File, never in the address', async () => {
  const fake = fakeConnect();
  const get = createFileHttpGet(fake.connect);
  const got = await get({ url: `https://192.168.0.5:3334${url()}`, token: 'tok.en', fp: FP, offset: 0 });
  assert.equal(got.ok, true);
  assert.equal(got.ok && await drain(got.body), BODY.toString('utf8'));
  assert.deepEqual(fake.gets, [{ path: url(), headers: { authorization: 'BG-File tok.en' } }]);
  assert.equal(fake.connected[0]?.includes('tok.en'), false);
});

test('IR-MSG-001 AC-4: from an offset the client asks for bytes=n- and needs a 206', async () => {
  const ranged = fakeConnect({ status: 206 });
  const got = await createFileHttpGet(ranged.connect)({ url: `https://192.168.0.5:3334${url()}`, token: 't', fp: FP, offset: 7 });
  assert.equal(got.ok, true);
  assert.deepEqual(ranged.gets[0]?.headers, { authorization: 'BG-File t', range: 'bytes=7-' });
  const ignored = fakeConnect({ status: 200 });
  const refused = await createFileHttpGet(ignored.connect)({ url: `https://192.168.0.5:3334${url()}`, token: 't', fp: FP, offset: 7 });
  assert.equal(refused.ok, false, 'a whole file sent back for a resume would repeat bytes');
  assert.equal(ignored.closed(), 1);
});

test('SEC-MSG-002 AC-7: no request goes to a plain http address, so no token and no byte travel over it', async () => {
  const fake = fakeConnect();
  const got = await createFileHttpGet(fake.connect)({ url: `http://192.168.0.5:3334${url()}`, token: 'secret-token', fp: FP, offset: 0 });
  assert.deepEqual(got, { ok: false, code: 'FILE_HTTP_INSECURE' });
  assert.deepEqual(fake.connected, []);
  assert.deepEqual(fake.gets, []);
});

test('SEC-MSG-002 AC-8: when the certificate fingerprint differs from the grant fp no token is sent', async () => {
  const fake = fakeConnect({ fingerprint: 'cd'.repeat(32) });
  const got = await createFileHttpGet(fake.connect)({ url: `https://192.168.0.5:3334${url()}`, token: 'secret-token', fp: FP, offset: 0 });
  assert.deepEqual(got, { ok: false, code: 'TLS_FINGERPRINT_CHANGED' });
  assert.deepEqual(fake.gets, []);
  assert.equal(fake.closed(), 1);
  const empty = fakeConnect();
  const noFp = await createFileHttpGet(empty.connect)({ url: `https://192.168.0.5:3334${url()}`, token: 'secret-token', fp: '', offset: 0 });
  assert.equal(noFp.ok, false, 'a grant without a fingerprint pins nothing, so no token goes out');
  assert.deepEqual(empty.gets, []);
});

test('SEC-MSG-002 AC-8: fingerprints are compared in their normal form', async () => {
  const fake = fakeConnect({ fingerprint: FP.toUpperCase().match(/../gu)!.join(':') });
  const got = await createFileHttpGet(fake.connect)({ url: `https://192.168.0.5:3334${url()}`, token: 't', fp: FP, offset: 0 });
  assert.equal(got.ok, true);
});
