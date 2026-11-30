// FR-BGSTAB-041 AC-6 (#302): the OSC 133 detector holds back only a possible prefix of an OSC 133
// marker. Holding a complete sequence swallowed the one-byte input echo that followed it, so the
// browser never drew the first character of each command line.
import test from 'node:test';
import assert from 'node:assert/strict';
import { OscDetector } from './OscDetector.js';

const strip133 = (s: string) => s.replace(/\x1b\]133;[A-D](?:;\d+)?(?:\x07|\x1b\\)/g, '');

test('FR-BGSTAB-041 AC-6: a complete control sequence at the end of a chunk is not held back', () => {
  const d = new OscDetector();
  assert.equal(d.process('abc\x1b[24m').stripped, 'abc\x1b[24m');
  assert.equal(d.process('\x1b[?1h\x1b=\x1b[?2004h').stripped, '\x1b[?1h\x1b=\x1b[?2004h');
  assert.equal(d.process('\x1b[39m\x1b[33D').stripped, '\x1b[39m\x1b[33D');
});

test('FR-BGSTAB-041 AC-6: the one-byte echo after a prompt reaches the output at once (measured zsh stream)', () => {
  const d = new OscDetector();
  // end of a zsh prompt, then the echo of "w", then the syntax-highlight rewrite
  const prompt = d.process('\x1b]133;A\x07 irae \x1b]133;B\x07\x1b[?1h\x1b=\x1b[?2004h');
  assert.equal(prompt.stripped, ' irae \x1b[?1h\x1b=\x1b[?2004h');
  assert.equal(prompt.foundMarker, true);
  assert.equal(d.process('w').stripped, 'w');
  assert.equal(d.process('\b\x1b[32mw\x1b[39m').stripped, '\b\x1b[32mw\x1b[39m');
});

test('FR-BGSTAB-041 AC-6: a marker split across chunks is still held and stripped, and nothing else is lost', () => {
  for (const [first, second] of [
    ['x\x1b', ']133;B\x07y'],
    ['x\x1b]', '133;A\x07y'],
    ['x\x1b]133', ';C\x07y'],
    ['x\x1b]133;D;0', '\x07y'],
    ['x\x1b]133;D;0\x1b', '\\y'],
  ] as const) {
    const d = new OscDetector();
    const a = d.process(first);
    const b = d.process(second);
    assert.equal(a.stripped + b.stripped, 'xy', JSON.stringify([first, second]));
    assert.equal(a.foundMarker || b.foundMarker, true, JSON.stringify([first, second]));
  }
});

test('FR-BGSTAB-041 AC-6: across any split, the stripped output equals the input without OSC 133 markers', () => {
  const stream = '\x1b]133;A\x07\x1b[40m irae \x1b[44m ~ \x1b]133;B\x07\x1b[?2004he\b\x1b[4me\x1b[24m\x1b[90mcho hi\x1b[39m\x1b[6D\r\n\x1b]133;C\x07hi\r\n\x1b]133;D;0\x07';
  for (let cut = 0; cut <= stream.length; cut += 1) {
    for (const size of [1, 2, 3, 7]) {
      const d = new OscDetector();
      let out = '';
      const chunks = [stream.slice(0, cut), ...Array.from({ length: Math.ceil((stream.length - cut) / size) }, (_, i) => stream.slice(cut + i * size, cut + (i + 1) * size))];
      for (const chunk of chunks) out += d.process(chunk).stripped;
      assert.equal(out, strip133(stream), `cut=${cut} size=${size}`);
    }
  }
});
