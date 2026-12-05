// FR-DEC-017 AC-13, SEC-DEC-003 AC-9 AC-10, IR-DEC-006 AC-11: the BGDR1 result text. Pure: no file, network or clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_RESULT_MAX_BYTES, formatDecisionResultText, parseDecisionResultText,
  type DecisionExportManifest, type DecisionResultState,
} from './decisionResultCodec.js';
import { DECISION_EXPORT_STRINGS } from './decisionExportForm.js';

const HASH = 'a'.repeat(64);
const manifest: DecisionExportManifest = {
  v: 1, id: 'DR-7', hash: HASH, title: 'Login', lang: 'en', savedAt: '2026-12-05T00:00:00.000Z',
  items: [
    { no: 1, key: 'store', type: 'single', min: null, max: null, maxLength: null, allowOther: true, options: [{ key: 'a', label: 'Cookie' }, { key: 'b', label: 'Local' }] },
    { no: 2, key: null, type: 'text', min: null, max: null, maxLength: 20, allowOther: false, options: [] },
  ],
  labels: DECISION_EXPORT_STRINGS.en.labels,
};
const state: DecisionResultState = {
  by: 'Kim', at: '2026-12-05T01:02:03.000Z',
  answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['a'], otherText: null, text: null, note: 'why', via: 'user' }],
  overallNote: 'thanks',
};
const payload = { v: 1, id: 'DR-7', hash: HASH, by: 'Kim', at: '2026-12-05T01:02:03.000Z', lang: 'en', answers: [], overallNote: null };
const token = (value: unknown, version = 1): string => 'BGDR' + version + ':' + Buffer.from(JSON.stringify(value), 'utf8').toString('base64url') + ';';
const reasonOf = (text: string): string => {
  const parsed = parseDecisionResultText(text);
  assert.equal(parsed.ok, false, 'must be refused: ' + text.slice(0, 80));
  assert.equal((parsed as { code: string }).code, 'DECISION_RESULT_UNREADABLE');
  return (parsed as { reason: string }).reason;
};

test('FR-DEC-017 AC-13: the result text is a summary, the separator line and one last BGDR1 line closed by a semicolon', () => {
  const text = formatDecisionResultText(manifest, state);
  const lines = text.split('\n');
  const last = lines[lines.length - 1];
  assert.match(last, /^BGDR1:[A-Za-z0-9_-]+;$/);
  assert.equal(lines[lines.length - 2], DECISION_EXPORT_STRINGS.en.labels.separator);
  assert.ok(lines[0].includes('DR-7') && lines[0].includes('Login'), lines[0]);
  assert.ok(text.includes('Kim') && text.includes('(a) Cookie') && text.includes('why') && text.includes('thanks'));
  const json = JSON.parse(Buffer.from(last.slice(6, -1), 'base64url').toString('utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(json), ['v', 'id', 'hash', 'by', 'at', 'lang', 'answers', 'overallNote']);
  assert.deepEqual(json.answers, state.answers);
  assert.equal(json.v, 1);
  assert.equal(json.hash, HASH);
});

test('SEC-DEC-003 AC-9: only the text between the last BGDR<n>: and the first ; after it is read, wrapped or quoted or not', () => {
  const text = formatDecisionResultText(manifest, state);
  const cut = text.lastIndexOf('BGDR1:');
  const machine = text.slice(cut);
  const wrapped = machine.replace(/(.{20})/g, '$1\n> ');
  const tampered = text.slice(0, cut).replace('(a) Cookie', '(b) Local');
  const mail = 'Hello,\nBGDR1:AAAA;\n> ' + tampered + '> ' + wrapped + ' Sent from my phone; BGDR is fine\n';
  const parsed = parseDecisionResultText(mail);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  const result = (parsed as { ok: true; result: { by: string; answers: unknown; overallNote: unknown; id: string } }).result;
  assert.equal(result.by, 'Kim');
  assert.equal(result.id, 'DR-7');
  assert.deepEqual(result.answers, state.answers);
  assert.equal(result.overallNote, 'thanks');
});

test('SEC-DEC-003 AC-10: a broken token is DECISION_RESULT_UNREADABLE with a reason naming which part', () => {
  const good = token(payload);
  assert.equal(parseDecisionResultText(good).ok, true);
  assert.match(reasonOf('no machine line here'), /BGDR/);
  assert.match(reasonOf(good.slice(0, -1)), /cut off|semicolon/);
  assert.match(reasonOf(token(payload, 2)), /version/);
  assert.match(reasonOf('BGDR1:ab!cd;'), /base64url/);
  assert.match(reasonOf('BGDR1:' + Buffer.from('{not json', 'utf8').toString('base64url') + ';'), /JSON/);
  const { overallNote: _dropped, ...missing } = payload;
  assert.match(reasonOf(token(missing)), /overallNote/);
  assert.match(reasonOf(token({ ...payload, hash: 'abc' })), /hash/);
  for (const by of ['', '   ', 'a\nb', 'a\rb', 'a\u0007b', 'a\u0085b', 'a\u2028b', 'a\u2029b', 'a‮b', 'a⁦b', 'x'.repeat(81)]) {
    assert.match(reasonOf(token({ ...payload, by })), /by/, JSON.stringify(by));
  }
  assert.equal(parseDecisionResultText(token({ ...payload, by: '\u{1F600}'.repeat(80) })).ok, true, '80 code points fit');
  for (const at of ['yesterday', '2026-12-05 01:02:03', '2026-12-05T01:02:03+09:00', '2026-13-45T99:99:99Z', '2026-12-05T01:02:03.' + '1'.repeat(20) + 'Z', 5]) {
    assert.match(reasonOf(token({ ...payload, at })), /\bat\b/, JSON.stringify(at));
  }
  assert.match(reasonOf(token({ ...payload, answers: 'none' })), /answers/);
});

test('SEC-DEC-003 AC-10: an at that names no real calendar time (a day the month does not have, hour 24, a leap second) is refused, a real one is taken', () => {
  for (const at of ['2026-02-30T00:00:00Z', '2026-02-29T12:00:00.000Z', '2026-04-31T23:59:59Z', '2026-12-05T24:00:00Z', '2026-12-31T23:59:60Z', '2026-00-10T00:00:00Z']) {
    assert.match(reasonOf(token({ ...payload, at })), /\bat\b/, at);
  }
  for (const at of ['2024-02-29T23:59:59Z', '2026-12-05T01:02:03.000Z', '2026-12-05T01:02:03.123456789Z', '2026-01-31T00:00:00.5Z']) {
    const parsed = parseDecisionResultText(token({ ...payload, at }));
    assert.equal(parsed.ok && parsed.result.at, at, at);
  }
});

test('IR-DEC-006 AC-11: a text above 64 KiB of UTF-8 is DECISION_RESULT_TOO_LARGE before it is decoded', () => {
  const good = token(payload);
  assert.equal(DECISION_RESULT_MAX_BYTES, 64 * 1024);
  const atCap = 'x'.repeat(DECISION_RESULT_MAX_BYTES - good.length - 1) + '\n' + good;
  assert.equal(Buffer.byteLength(atCap, 'utf8'), DECISION_RESULT_MAX_BYTES);
  assert.equal(parseDecisionResultText(atCap).ok, true);
  const above = parseDecisionResultText('x' + atCap);
  assert.equal(above.ok, false);
  assert.equal((above as { code: string }).code, 'DECISION_RESULT_TOO_LARGE');
  const wide = parseDecisionResultText('\u{1F600}'.repeat(DECISION_RESULT_MAX_BYTES / 4) + good);
  assert.equal((wide as { code: string }).code, 'DECISION_RESULT_TOO_LARGE', 'bytes are counted, not characters');
  assert.equal((parseDecisionResultText(42) as { code: string }).code, 'DECISION_RESULT_UNREADABLE');
});
