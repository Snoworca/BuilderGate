// IR-MSG-001 AC-4 AC-5 AC-6 AC-7 AC-9, FR-MSG-036 AC-4: fetchFile gets a room file from another PC -- a grant, the https
// addresses with resume, the peer-link pieces -- and stores it only when its hash is its id. A memory file store, an
// injected peer call and an injected HTTP getter; no disk, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { createMemoryBlobFs } from './blobFsMemory.js';
import { createBlobStore, STAGING_DIR } from './blobStore.js';
import { createFileFetcher, FILE_CHUNK_BYTES, FILE_PEER_TOOLS } from './fileFetch.js';
import type { FileHttpGet } from './fileHttp.js';

type Rec = Record<string, unknown>;
const MiB = 1_048_576;
const idOf = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const BODY = Buffer.from(Array.from({ length: 3 * 1024 }, (_, i) => i % 251));
const ID = idOf(BODY);

async function memoryStore() {
  const fs = createMemoryBlobFs({ now: () => 0 });
  await fs.mkdir('/data');
  const files = createBlobStore({ fs, root: '/data/files', storageLimitBytes: () => 1024 * MiB, now: () => 0, schedule: () => () => undefined, references: { ready: () => false, isReferenced: () => false } });
  await files.start();
  return { fs, files };
}

interface Holder {
  body: Buffer;
  urls: string[];
  online: boolean;
  grantCode?: string;
  size?: number;
}

function world(holder: Holder, http: { failAt?: Map<string, number>; status?: number } = {}) {
  const calls: Array<{ node: string; tool: string; args: Rec }> = [];
  const httpCalls: Array<{ url: string; token: string; fp: string; offset: number }> = [];
  let grants = 0;
  const call = async (node: string, tool: string, args: Rec): Promise<Rec> => {
    calls.push({ node, tool, args });
    if (!holder.online) return { ok: false, code: 'PEER_DISCONNECTED' };
    if (tool === FILE_PEER_TOOLS.grant) {
      if (holder.grantCode) return { ok: false, code: holder.grantCode };
      grants += 1;
      return { ok: true, urls: holder.urls, fp: 'ab'.repeat(32), token: `token-${grants}`, size: holder.size ?? holder.body.length };
    }
    const offset = Number(args.offset);
    const piece = holder.body.subarray(offset, offset + FILE_CHUNK_BYTES);
    return { ok: true, data: piece.toString('base64'), eof: offset + piece.length >= holder.body.length };
  };
  const httpGet: FileHttpGet = async (input) => {
    httpCalls.push(input);
    const failAt = http.failAt?.get(input.url);
    if (failAt === -1) return { ok: false, code: 'FILE_HTTP_UNREACHABLE' };
    const rest = holder.body.subarray(input.offset, failAt === undefined ? undefined : failAt);
    async function* body() {
      yield rest;
      if (failAt !== undefined) throw new Error('connection reset');
    }
    return { ok: true, status: input.offset > 0 ? 206 : 200, body: body() };
  };
  return { calls, httpCalls, call, httpGet, grants: () => grants };
}

async function fetcher(holder: Holder, options: { maxFileBytes?: number; http?: Parameters<typeof world>[1] } = {}) {
  const store = await memoryStore();
  const net = world(holder, options.http);
  const fetch = createFileFetcher({
    files: store.files,
    call: net.call,
    isConnected: () => holder.online,
    httpGet: net.httpGet,
    maxFileBytes: () => options.maxFileBytes ?? 25 * MiB,
  });
  return { ...store, ...net, fetch };
}

const stored = async (fs: Awaited<ReturnType<typeof memoryStore>>['fs'], files: Awaited<ReturnType<typeof memoryStore>>['files'], id: string) => {
  const opened = files.open(id);
  if (!opened.ok) return null;
  const parts: Buffer[] = [];
  for await (const chunk of opened.read()) parts.push(Buffer.from(chunk as Uint8Array));
  opened.release();
  void fs;
  return idOf(Buffer.concat(parts));
};

test('IR-MSG-001 AC-4: a grant, then the https address, and the bytes enter the store under their id', async () => {
  const f = await fetcher({ body: BODY, urls: ['https://bob:3334/mcp/room-file?room=rm_1&id=x'], online: true });
  const result = await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length });
  assert.deepEqual(result, { ok: true });
  assert.equal(await stored(f.fs, f.files, ID), ID);
  assert.deepEqual(f.calls.map((c) => [c.node, c.tool, c.args.roomId, c.args.id]), [['bob', FILE_PEER_TOOLS.grant, 'rm_1', ID]]);
  assert.deepEqual(f.httpCalls.map((c) => [c.token, c.offset]), [['token-1', 0]]);
});

test('IR-MSG-001 AC-4: a grant without addresses (a plain http LAN listener) brings the file in 512 KiB pieces over the peer link', async () => {
  const big = Buffer.alloc(FILE_CHUNK_BYTES * 2 + 100, 3);
  const f = await fetcher({ body: big, urls: [], online: true });
  const result = await f.fetch.fetchFile({ roomId: 'rm_1', id: idOf(big), from: 'bob', size: big.length });
  assert.deepEqual(result, { ok: true });
  assert.equal(FILE_CHUNK_BYTES, 512 * 1024);
  assert.deepEqual(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.chunk).map((c) => c.args.offset), [0, FILE_CHUNK_BYTES, FILE_CHUNK_BYTES * 2]);
  assert.deepEqual(f.httpCalls, []);
  assert.equal(await stored(f.fs, f.files, idOf(big)), idOf(big));
});

test('IR-MSG-001 AC-4: when no address answers the fetch falls back to pieces', async () => {
  const urls = ['https://10.0.0.1:3334/mcp/room-file', 'https://10.0.0.2:3334/mcp/room-file'];
  const f = await fetcher({ body: BODY, urls, online: true }, { http: { failAt: new Map(urls.map((u) => [u, -1])) } });
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: true });
  assert.deepEqual(f.httpCalls.map((c) => c.url), urls);
  assert.equal(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.chunk).length, 1);
  assert.equal(await stored(f.fs, f.files, ID), ID);
});

test('IR-MSG-001 AC-4: a cut transfer resumes with Range from the staged size under a new grant', async () => {
  const urls = ['https://10.0.0.1:3334/mcp/room-file', 'https://10.0.0.2:3334/mcp/room-file'];
  const f = await fetcher({ body: BODY, urls, online: true }, { http: { failAt: new Map([[urls[0]!, 1000]]) } });
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: true });
  assert.deepEqual(f.httpCalls.map((c) => [c.url, c.token, c.offset]), [[urls[0], 'token-1', 0], [urls[1], 'token-2', 1000]]);
  assert.equal(f.grants(), 2, 'a spent grant is never sent twice');
  assert.equal(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.chunk).length, 0);
  assert.equal(await stored(f.fs, f.files, ID), ID);
});

test('IR-MSG-001 AC-4: a transfer cut on the last address goes on in pieces from where it stopped', async () => {
  const urls = ['https://10.0.0.1:3334/mcp/room-file'];
  const f = await fetcher({ body: BODY, urls, online: true }, { http: { failAt: new Map([[urls[0]!, 1000]]) } });
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: true });
  assert.deepEqual(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.chunk).map((c) => c.args.offset), [1000]);
  assert.equal(await stored(f.fs, f.files, ID), ID);
});

test('IR-MSG-001 AC-5: bytes whose hash is not the id are not stored and the fetch reports FILE_HASH_MISMATCH', async () => {
  const other = Buffer.from('something else entirely');
  const f = await fetcher({ body: other, urls: [], online: true });
  const result = await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: other.length });
  assert.deepEqual(result, { ok: false, code: 'FILE_HASH_MISMATCH' });
  assert.equal(f.files.usedBytes(), 0);
  assert.equal(f.files.entry(idOf(other)), undefined, 'not even under the hash the bytes have');
  assert.deepEqual(await f.fs.readdir(path.join(f.files.root(), STAGING_DIR)), []);
});

test('IR-MSG-001 AC-6: a file whose stated size is above this PC\'s maxFileBytes is not fetched', async () => {
  const f = await fetcher({ body: BODY, urls: [], online: true }, { maxFileBytes: 1024 });
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: false, code: 'FILE_TOO_LARGE' });
  assert.deepEqual(f.calls, [], 'nothing was asked');
  const claimed = await fetcher({ body: BODY, urls: [], online: true, size: 2048 }, { maxFileBytes: 1024 });
  assert.deepEqual(await claimed.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: 10 }), { ok: false, code: 'FILE_TOO_LARGE' });
  assert.equal(claimed.calls.filter((c) => c.tool === FILE_PEER_TOOLS.chunk).length, 0, 'the size the holder states counts too');
});

test('IR-MSG-001 AC-7: a put answered STORAGE_MOVING ends the fetch as FILE_UNAVAILABLE so the next request tries again', async () => {
  const f = await fetcher({ body: BODY, urls: [], online: true });
  f.files.close();
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: false, code: 'FILE_UNAVAILABLE' });
  f.files.reopen();
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: true });
});

test('IR-MSG-001 AC-9: a holder that is not connected is answered FILE_UNAVAILABLE at once, with no call', async () => {
  const f = await fetcher({ body: BODY, urls: [], online: false });
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: false, code: 'FILE_UNAVAILABLE' });
  assert.deepEqual(f.calls, []);
});

test('IR-MSG-001 AC-8: FILE_NOT_HERE and FILE_REMOVED of the holder are passed on', async () => {
  for (const code of ['FILE_NOT_HERE', 'FILE_REMOVED']) {
    const f = await fetcher({ body: BODY, urls: [], online: true, grantCode: code });
    assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: false, code });
  }
});

test('IR-MSG-001 AC-9: pieces that stop coming end the fetch as FILE_UNAVAILABLE and store nothing', async () => {
  const holder: Holder = { body: Buffer.alloc(FILE_CHUNK_BYTES + 10, 4), urls: [], online: true };
  const f = await fetcher(holder);
  const call = f.call;
  let pieces = 0;
  const fetch = createFileFetcher({
    files: f.files,
    call: async (node, tool, args) => {
      if (tool === FILE_PEER_TOOLS.chunk && ++pieces === 2) return { ok: false, code: 'PEER_DISCONNECTED' };
      return call(node, tool, args);
    },
    isConnected: () => true,
    httpGet: f.httpGet,
    maxFileBytes: () => 25 * MiB,
  });
  assert.deepEqual(await fetch.fetchFile({ roomId: 'rm_1', id: idOf(holder.body), from: 'bob', size: holder.body.length }), { ok: false, code: 'FILE_UNAVAILABLE' });
  assert.equal(f.files.usedBytes(), 0);
});

test('FR-MSG-036 AC-4: two readers of one file share one download', async () => {
  const f = await fetcher({ body: BODY, urls: [], online: true });
  const [first, second] = await Promise.all([
    f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }),
    f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'carol', size: BODY.length }),
  ]);
  assert.deepEqual([first, second], [{ ok: true }, { ok: true }]);
  assert.equal(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.grant).length, 1);
  assert.equal(f.fetch.running(), 0, 'the entry is removed when it settles');
  assert.deepEqual(await f.fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: true });
  assert.equal(f.calls.filter((c) => c.tool === FILE_PEER_TOOLS.grant).length, 1, 'a file that is here is not fetched again');
});

test('IR-MSG-001 AC-8 FR-MSG-036 AC-4: a reader that asks another holder is not given the first holder\'s FILE_NOT_HERE', async () => {
  const store = await memoryStore();
  const asked: string[] = [];
  let answerA = () => {};
  const aAnswers = new Promise<void>((resolve) => { answerA = resolve; });
  const fetch = createFileFetcher({
    files: store.files,
    call: async (node, tool) => {
      asked.push(`${node} ${tool}`);
      if (node === 'A') {
        await aAnswers;
        return { ok: false, code: 'FILE_NOT_HERE' };
      }
      if (tool === FILE_PEER_TOOLS.grant) return { ok: true, urls: [], fp: '', token: 'token-b', size: BODY.length };
      return { ok: true, data: BODY.toString('base64'), eof: true };
    },
    isConnected: () => true,
    httpGet: async () => ({ ok: false, code: 'FILE_HTTP_UNREACHABLE' }),
    maxFileBytes: () => 25 * MiB,
  });
  const fromA = fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'A', size: BODY.length });
  const fromB = fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'B', size: BODY.length });
  answerA();
  assert.deepEqual(await fromA, { ok: false, code: 'FILE_NOT_HERE' });
  assert.deepEqual(await fromB, { ok: true });
  assert.deepEqual(asked.filter((entry) => entry.endsWith(FILE_PEER_TOOLS.grant)), [`A ${FILE_PEER_TOOLS.grant}`, `B ${FILE_PEER_TOOLS.grant}`]);
  assert.ok(store.files.entry(ID));
  assert.equal(fetch.running(), 0);
});

test('IR-MSG-001 AC-4: a grant answer is read by shape; a bad answer is FILE_UNAVAILABLE', async () => {
  const store = await memoryStore();
  const fetch = createFileFetcher({
    files: store.files,
    call: async () => ({ ok: true, urls: 'nope', size: 'big' }),
    isConnected: () => true,
    httpGet: async () => ({ ok: true, status: 200, body: Readable.from([]) }),
    maxFileBytes: () => 25 * MiB,
  });
  assert.deepEqual(await fetch.fetchFile({ roomId: 'rm_1', id: ID, from: 'bob', size: BODY.length }), { ok: false, code: 'FILE_UNAVAILABLE' });
});
