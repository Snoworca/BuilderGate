// FR-MSG-034 AC-2..AC-5: photos go as their original bytes; only a large JPEG, PNG or WebP is resized to 2,560 px when the
// switch is on; the preview is a JPEG of at most 30 KB made in the browser. Pure: decoding and encoding are injected ports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PHOTO_LONG_SIDE, THUMB_BYTES_MAX, makeThumb, planPhoto, preparePhoto, type PhotoPorts } from '../../src/components/Messenger/photoResize.ts';

interface Call { kind: 'decode' | 'encode'; width?: number; height?: number; type?: string; quality?: number }

function ports(size: { width: number; height: number } | null, encodedBytes: (quality: number | undefined) => number = () => 100): PhotoPorts & { calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    async decode() {
      calls.push({ kind: 'decode' });
      return size === null ? null : { width: size.width, height: size.height, close: () => undefined };
    },
    async encode(_bitmap, width, height, type, quality) {
      calls.push({ kind: 'encode', width, height, type, quality });
      const head = type === 'image/jpeg' ? [0xff, 0xd8, 0xff] : [0x89, 0x50, 0x4e, 0x47];
      return new Blob([new Uint8Array([...head, ...new Uint8Array(Math.max(0, encodedBytes(quality) - head.length))])], { type });
    },
  };
}

const file = (type: string) => new File([new Uint8Array([1, 2, 3])], 'photo', { type });

test('FR-MSG-034 AC-2: planPhoto answers resize only for a switch that is on, a JPEG, PNG or WebP and a long side above 2,560 px', () => {
  assert.equal(PHOTO_LONG_SIDE, 2560);
  for (const type of ['image/jpeg', 'image/png', 'image/webp']) {
    assert.equal(planPhoto({ type, width: 4000, height: 3000, resize: true }), 'resize', type);
    assert.equal(planPhoto({ type, width: 1000, height: 2561, resize: true }), 'resize', `${type} tall`);
    assert.equal(planPhoto({ type, width: 2560, height: 1440, resize: true }), 'original', `${type} at the bound`);
    assert.equal(planPhoto({ type, width: 4000, height: 3000, resize: false }), 'original', `${type} switch off`);
  }
  assert.equal(planPhoto({ type: 'image/gif', width: 4000, height: 3000, resize: true }), 'original');
  assert.equal(planPhoto({ type: 'image/heic', width: 4000, height: 3000, resize: true }), 'original');
});

test('FR-MSG-034 AC-3: an original is uploaded as the chosen file itself, with no canvas pass', async () => {
  const gif = file('image/gif');
  const fake = ports({ width: 5000, height: 5000 });
  assert.equal((await preparePhoto(gif, true, fake)).body, gif, 'a GIF is always the original');
  assert.equal(fake.calls.filter((call) => call.kind === 'encode').length, 0);
  const off = file('image/jpeg');
  const offPorts = ports({ width: 5000, height: 5000 });
  assert.equal((await preparePhoto(off, false, offPorts)).body, off, 'switch off: the original');
  assert.equal(offPorts.calls.length, 0, 'switch off: not even decoded');
  const small = file('image/png');
  const smallPorts = ports({ width: 1200, height: 800 });
  const prepared = await preparePhoto(small, true, smallPorts);
  assert.equal(prepared.body, small, 'a small photo is the original');
  assert.equal(prepared.width, 1200);
  assert.equal(smallPorts.calls.filter((call) => call.kind === 'encode').length, 0);
});

test('FR-MSG-034 AC-4: a resized photo is drawn upright to a long side of 2,560 px and encoded again, JPEG at 0.9 and PNG as PNG', async () => {
  const jpeg = ports({ width: 6000, height: 4000 });
  const resized = await preparePhoto(file('image/jpeg'), true, jpeg);
  const [encode] = jpeg.calls.filter((call) => call.kind === 'encode');
  assert.deepEqual(encode, { kind: 'encode', width: 2560, height: 1707, type: 'image/jpeg', quality: 0.9 });
  assert.equal(resized.width, 2560);
  assert.equal(resized.height, 1707);
  assert.notEqual(resized.body.size, 3, 'new bytes, without the original metadata');
  const png = ports({ width: 3000, height: 6000 });
  await preparePhoto(file('image/png'), true, png);
  const [pngEncode] = png.calls.filter((call) => call.kind === 'encode');
  assert.equal(pngEncode?.type, 'image/png');
  assert.equal(pngEncode?.width, 1280);
  assert.equal(pngEncode?.height, 2560);
});

test('FR-MSG-034 AC-5: the preview is a JPEG with a long side of 320 px, its quality stepped down until it is at most 30 KB', async () => {
  const fake = ports({ width: 4000, height: 2000 }, (quality) => ((quality ?? 1) > 0.5 ? THUMB_BYTES_MAX + 1 : THUMB_BYTES_MAX));
  const thumb = await makeThumb(file('image/jpeg'), fake);
  assert.ok(thumb !== null);
  assert.ok(thumb.startsWith('/9j/'), 'base64 of a JPEG');
  const encodes = fake.calls.filter((call) => call.kind === 'encode');
  assert.ok(encodes.length >= 2, 'the quality went down');
  assert.ok(encodes.every((call) => call.type === 'image/jpeg' && call.width === 320 && call.height === 160));
  assert.ok(encodes.every((call, index) => index === 0 || (call.quality ?? 1) < (encodes[index - 1]!.quality ?? 1)));
  assert.ok(Buffer.from(thumb, 'base64').length <= THUMB_BYTES_MAX);
});

test('FR-MSG-034 AC-5: an image the browser cannot decode gets no preview', async () => {
  assert.equal(await makeThumb(file('image/heic'), ports(null)), null);
  const tooBig = ports({ width: 400, height: 400 }, () => THUMB_BYTES_MAX * 10);
  assert.equal(await makeThumb(file('image/png'), tooBig), null, 'no quality fits: no preview');
});
