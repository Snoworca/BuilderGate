// FR-MSG-032 AC-2..AC-5, SEC-MSG-001 AC-1..AC-3: the one validator of an attachment list, the display-name cleaner and the
// type sniffer. Pure: no disk, no network, no clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ATTACHMENTS_MAX, PEER_FILE_BYTES_MAX, cleanDisplayName, isDecisionExport, isDecisionFileName, parseAttachments, sniffImageType } from './attachments.js';

const ID = 'a'.repeat(64);
const id = (n: number) => n.toString(16).padStart(64, '0');
const JPEG_THUMB = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 1)]).toString('base64');
const entry = (extra: Record<string, unknown> = {}) => ({ id: ID, name: 'plan.txt', size: 10, mime: 'application/octet-stream', kind: 'file', ...extra });
const MiB = 1_048_576;

test('FR-MSG-032 AC-2: at most 10 entries; an eleventh is refused TOO_MANY_FILES', () => {
  const ten = Array.from({ length: ATTACHMENTS_MAX }, (_, n) => entry({ id: id(n + 1) }));
  const ok = parseAttachments(ten, { maxFileBytes: MiB });
  assert.equal(ok.ok, true);
  assert.equal(ok.ok && ok.attachments.length, 10);
  const eleven = parseAttachments([...ten, entry({ id: id(99) })], { maxFileBytes: MiB });
  assert.deepEqual(eleven, { ok: false, code: 'TOO_MANY_FILES' });
});

test('FR-MSG-032 AC-2: a value that is not a list reads as no attachments', () => {
  const none = parseAttachments(undefined, { maxFileBytes: MiB });
  assert.equal(none.ok && none.attachments.length, 0);
  assert.equal(parseAttachments('x', { maxFileBytes: MiB }).ok, true);
});

test('SEC-MSG-001 AC-1 FR-MSG-032 AC-5: an entry whose id is not 64 lowercase hex is dropped, the rest kept', () => {
  for (const bad of ['../etc/passwd', ID.toUpperCase(), ID.slice(1), `${ID}0`, 42, null]) {
    const parsed = parseAttachments([entry({ id: bad }), entry({ id: id(7) })], { maxFileBytes: MiB });
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.ok && parsed.attachments.map((item) => item.id), [id(7)], String(bad));
    assert.equal(parsed.ok && parsed.dropped, 1);
  }
});

test('FR-MSG-032 AC-3: sizes from 1 byte to maxFileBytes; a bad size drops the entry', () => {
  const sizes = (size: unknown, maxFileBytes: number) => {
    const parsed = parseAttachments([entry({ size })], { maxFileBytes });
    return parsed.ok ? parsed.attachments.length : -1;
  };
  assert.equal(sizes(1, MiB), 1);
  assert.equal(sizes(MiB, MiB), 1);
  assert.equal(sizes(MiB + 1, MiB), 0);
  assert.equal(sizes(0, MiB), 0);
  assert.equal(sizes(1.5, MiB), 0);
  assert.equal(sizes('10', MiB), 0);
});

test('FR-MSG-032 AC-3: where a peer message, a log line or an outbox line enters, the bound is 2 GiB', () => {
  assert.equal(PEER_FILE_BYTES_MAX, 2 * 1_073_741_824);
  const top = parseAttachments([entry({ size: PEER_FILE_BYTES_MAX })], { maxFileBytes: PEER_FILE_BYTES_MAX });
  assert.equal(top.ok && top.attachments.length, 1);
  const over = parseAttachments([entry({ size: PEER_FILE_BYTES_MAX + 1 })], { maxFileBytes: PEER_FILE_BYTES_MAX });
  assert.equal(over.ok && over.attachments.length, 0);
});

test('FR-MSG-032 AC-2 SEC-MSG-001 AC-2: the name is cleaned of controls, bidi controls and path separators and must keep 1 to 255 code points', () => {
  assert.equal(cleanDisplayName('a/b\\c\u0000d\u202ee\u2066f\u200fg.txt'), 'abcdefg.txt');
  const name = (value: unknown) => {
    const parsed = parseAttachments([entry({ name: value })], { maxFileBytes: MiB });
    return parsed.ok ? parsed.attachments.map((item) => item.name) : null;
  };
  assert.deepEqual(name('../../secret.txt'), ['....secret.txt']);
  assert.deepEqual(name('/\\\u0001'), []);
  assert.deepEqual(name('😀'.repeat(255)), ['😀'.repeat(255)]);
  assert.deepEqual(name('😀'.repeat(256)), []);
  assert.deepEqual(name(7), []);
});

test('FR-MSG-032 AC-2: mime from a closed list, anything else application/octet-stream; kind image only for an image type', () => {
  const one = (extra: Record<string, unknown>) => {
    const parsed = parseAttachments([entry(extra)], { maxFileBytes: MiB });
    return parsed.ok ? parsed.attachments[0] : undefined;
  };
  assert.equal(one({ mime: 'image/png', kind: 'image' })?.mime, 'image/png');
  assert.equal(one({ mime: 'image/png', kind: 'image' })?.kind, 'image');
  assert.equal(one({ mime: 'text/html', kind: 'image' })?.mime, 'application/octet-stream');
  assert.equal(one({ mime: 'text/html', kind: 'image' })?.kind, 'file');
  assert.equal(one({ mime: 'image/svg+xml', kind: 'image' })?.kind, 'file');
});

test('FR-MSG-032 AC-2: width and height are kept only from 1 to 20,000 px', () => {
  const dims = (width: unknown, height: unknown) => {
    const parsed = parseAttachments([entry({ mime: 'image/png', kind: 'image', width, height })], { maxFileBytes: MiB });
    const item = parsed.ok ? parsed.attachments[0] : undefined;
    return [item?.width, item?.height];
  };
  assert.deepEqual(dims(1, 20_000), [1, 20_000]);
  assert.deepEqual(dims(0, 20_001), [undefined, undefined]);
  assert.deepEqual(dims(2.5, '3'), [undefined, undefined]);
});

test('FR-MSG-032 AC-4: a thumb is kept only as base64 of at most 30 KB that starts with the JPEG header', () => {
  const thumb = (value: unknown) => {
    const parsed = parseAttachments([entry({ mime: 'image/jpeg', kind: 'image', thumb: value })], { maxFileBytes: MiB });
    return parsed.ok ? parsed.attachments[0]?.thumb : 'refused';
  };
  assert.equal(thumb(JPEG_THUMB), JPEG_THUMB);
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64');
  assert.equal(thumb(png), undefined);
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(30 * 1024)]).toString('base64');
  assert.equal(thumb(big), undefined);
  const atLimit = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(30 * 1024 - 3)]).toString('base64');
  assert.equal(thumb(atLimit)?.length, atLimit.length);
  assert.equal(thumb('/9j/<script>'), undefined);
  assert.equal(thumb(12), undefined);
});

test('FR-MSG-032 AC-1: a parsed entry holds only the known fields, never an address or a token', () => {
  const parsed = parseAttachments([entry({ href: '/api/x', token: 'secret', url: 'http://x' })], { maxFileBytes: MiB });
  assert.equal(parsed.ok, true);
  assert.deepEqual(Object.keys(parsed.ok ? parsed.attachments[0]! : {}).sort(), ['id', 'kind', 'mime', 'name', 'size']);
});

test('SEC-MSG-001 AC-3: sniffImageType knows PNG, JPEG, GIF and WebP by signature; everything else is a file', () => {
  const sniff = (bytes: number[] | string) => sniffImageType(typeof bytes === 'string' ? Buffer.from(bytes, 'latin1') : Uint8Array.from(bytes));
  assert.deepEqual(sniff([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0]), { mime: 'image/png', kind: 'image' });
  assert.deepEqual(sniff([0xff, 0xd8, 0xff, 0xe1]), { mime: 'image/jpeg', kind: 'image' });
  assert.deepEqual(sniff('GIF89a....'), { mime: 'image/gif', kind: 'image' });
  assert.deepEqual(sniff('GIF87a....'), { mime: 'image/gif', kind: 'image' });
  assert.deepEqual(sniff('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '), { mime: 'image/webp', kind: 'image' });
  for (const other of ['<svg xmlns="http://www.w3.org/2000/svg">', '<!doctype html><html>', 'RIFF\u0000\u0000\u0000\u0000WAVEfmt ', '', 'GIF8']) {
    assert.deepEqual(sniff(other), { mime: 'application/octet-stream', kind: 'file' }, other);
  }
});

test('FR-MSG-039 AC-1 AC-2: a decision export is a DR-<n>-<name>.html file that holds the request block marker', () => {
  const marked = Buffer.from('<html><script type="application/json" id="bgdr-request">{}</script></html>');
  assert.equal(isDecisionExport('DR-0001-Login plan.html', marked), true);
  assert.equal(isDecisionExport('DR-12-x.htm', marked), true);
  assert.equal(isDecisionExport('page.html', marked), false, 'other HTML');
  assert.equal(isDecisionExport('DR-0001-x.txt', marked), false);
  assert.equal(isDecisionExport('DR-0001-.html', marked), false, 'a name after the number');
  assert.equal(isDecisionExport('DR-0001-x.html', Buffer.from('<html id="bgdr-requests">')), false, 'no marker');
  for (const name of ['DR-0001-a.html', 'DR-1-b.htm']) assert.equal(isDecisionFileName(name), true, name);
  for (const name of ['XDR-0001-a.html', 'DR-x-a.html', 'DR-0001-a.html.txt', 'dr-0001-a.html']) assert.equal(isDecisionFileName(name), false, name);
});
