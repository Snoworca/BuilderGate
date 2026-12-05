// FR-MSG-033 AC-4: the room file upload goes through the XHR upload primitive of fileTransferClient.ts, one PUT per file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRoomFileUploadPort } from '../../src/components/Messenger/attachmentTransport.ts';
import type { XhrLike } from '../../src/components/fileExplorer/fileTransferClient.ts';

class FakeXhr implements XhrLike {
  method = '';
  url = '';
  headers: Record<string, string> = {};
  sent: Blob | null = null;
  status = 0;
  responseText = '';
  upload: { onprogress: ((event: { loaded: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  open(method: string, url: string) { this.method = method; this.url = url; }
  setRequestHeader(name: string, value: string) { this.headers[name] = value; }
  send(body: Blob) { this.sent = body; }
  abort() { this.aborted = true; this.onabort?.(); }
  answer(status: number, body: unknown) { this.status = status; this.responseText = JSON.stringify(body); this.onload?.(); }
}

function setup() {
  const xhrs: FakeXhr[] = [];
  const port = createRoomFileUploadPort({
    apiBase: '/api',
    getAuthHeaders: () => ({ Authorization: 'Bearer t' }),
    createXhr: () => { const xhr = new FakeXhr(); xhrs.push(xhr); return xhr; },
  });
  return { xhrs, port };
}

test('FR-MSG-033 AC-4: one PUT of the raw bytes per file, with progress, answered with the stored id', async () => {
  const { xhrs, port } = setup();
  const progress: number[] = [];
  const body = new Blob(['abc']);
  const outcome = port.put('room/1', body, new AbortController().signal, (sent) => progress.push(sent));
  const xhr = xhrs[0]!;
  assert.equal(xhr.method, 'PUT');
  assert.equal(xhr.url, '/api/messenger/rooms/room%2F1/files');
  assert.equal(xhr.headers.Authorization, 'Bearer t');
  assert.equal(xhr.headers['Content-Type'], 'application/octet-stream');
  assert.equal(xhr.sent === body, true);
  xhr.upload.onprogress?.({ loaded: 2 });
  xhr.answer(200, { ok: true, id: 'a'.repeat(64), size: 3 });
  assert.deepEqual(await outcome, { ok: true, id: 'a'.repeat(64) });
  assert.deepEqual(progress, [2]);
});

test('FR-MSG-033 AC-4 AC-5: a refusal, a dropped connection and a cancel come back as codes, not throws', async () => {
  const { xhrs, port } = setup();
  const refused = port.put('r', new Blob(['x']), new AbortController().signal, () => undefined);
  xhrs[0]!.answer(503, { ok: false, code: 'STORAGE_MOVING' });
  assert.deepEqual(await refused, { ok: false, code: 'STORAGE_MOVING' });
  const dropped = port.put('r', new Blob(['x']), new AbortController().signal, () => undefined);
  xhrs[1]!.onerror?.();
  assert.deepEqual(await dropped, { ok: false, code: 'NETWORK' });
  const controller = new AbortController();
  const cancelled = port.put('r', new Blob(['x']), controller.signal, () => undefined);
  controller.abort();
  assert.equal(xhrs[2]!.aborted, true);
  assert.deepEqual(await cancelled, { ok: false, code: 'ABORTED' });
  const unreadable = port.put('r', new Blob(['x']), new AbortController().signal, () => undefined);
  xhrs[3]!.status = 200;
  xhrs[3]!.responseText = 'not json';
  xhrs[3]!.onload?.();
  assert.deepEqual(await unreadable, { ok: false, code: 'BAD_RESPONSE' });
});
