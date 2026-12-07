// FR-MSG-039 AC-1 AC-6 AC-9: the pure rules of the decision HTML card: which names are decision files and result files,
// which window messages are taken as a result, and the 64 KiB read of a result file. No DOM, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_RESULT_MAX_BYTES, acceptDecisionResult, decisionFileKind, decisionIdOfResultFile, fitsDecisionResult, readTextPrefix,
} from '../../src/components/Messenger/decisionFileModel.ts';

const RESULT_NAME = 'DR-0042-\uACB0\uACFC-Kim-Lee.txt';

test('FR-MSG-039 AC-1: a DR-<n>-<name>.html file is a decision file; any other HTML is a plain file', () => {
  for (const name of ['DR-0001-Login plan.html', 'DR-7-x.htm']) assert.equal(decisionFileKind(name), 'request', name);
  for (const name of ['page.html', 'DR-0001-.html', 'DR-x-a.html', 'XDR-0001-a.html', 'DR-0001-a.html.txt', 'dr-0001-a.html', 'report.pdf']) {
    assert.equal(decisionFileKind(name), null, name);
  }
});

test('FR-MSG-039 AC-9: a DR-<n>-결과-<name>.txt file is a result file that names its request', () => {
  assert.equal(decisionFileKind(RESULT_NAME), 'result');
  assert.equal(decisionIdOfResultFile(RESULT_NAME), 'DR-0042');
  for (const name of ['DR-0042-result-Kim.txt', 'DR-0042-\uACB0\uACFC-.txt', 'DR-0042-\uACB0\uACFC-Kim.html', 'notes.txt']) {
    assert.equal(decisionIdOfResultFile(name), null, name);
    assert.notEqual(decisionFileKind(name), 'result', name);
  }
});

test('FR-MSG-039 AC-6: a message is taken only from the frame itself, of type bgdr-result, with a text of at most 64 KiB', () => {
  assert.equal(DECISION_RESULT_MAX_BYTES, 64 * 1024);
  const frame = { name: 'frame' };
  const other = { name: 'other' };
  const text = 'Summary\n-----\nBGDR1:abc;';
  assert.equal(acceptDecisionResult({ source: frame, data: { type: 'bgdr-result', text } }, frame), text);
  assert.equal(acceptDecisionResult({ source: other, data: { type: 'bgdr-result', text } }, frame), null, 'another window');
  assert.equal(acceptDecisionResult({ source: null, data: { type: 'bgdr-result', text } }, null), null, 'no frame yet');
  assert.equal(acceptDecisionResult({ source: frame, data: { type: 'bgdr-other', text } }, frame), null, 'another type');
  assert.equal(acceptDecisionResult({ source: frame, data: { type: 'bgdr-result', text: 42 } }, frame), null, 'not text');
  assert.equal(acceptDecisionResult({ source: frame, data: 'bgdr-result' }, frame), null, 'not an object');
  const full = 'x'.repeat(DECISION_RESULT_MAX_BYTES);
  assert.equal(acceptDecisionResult({ source: frame, data: { type: 'bgdr-result', text: full } }, frame)?.length, DECISION_RESULT_MAX_BYTES);
  const over = '\uAC00'.repeat(Math.floor(DECISION_RESULT_MAX_BYTES / 3) + 1);
  assert.equal(acceptDecisionResult({ source: frame, data: { type: 'bgdr-result', text: over } }, frame), null, 'counted in UTF-8 bytes');
  assert.equal(fitsDecisionResult(full), true);
  assert.equal(fitsDecisionResult(over), false);
});

test('FR-MSG-039 AC-9: a result file is read for at most 64 KiB and the rest of the stream is cancelled', async () => {
  let cancelled = false;
  const chunk = new TextEncoder().encode('y'.repeat(40 * 1024));
  let sent = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      sent += 1;
      if (sent > 5) controller.close();
      else controller.enqueue(chunk);
    },
    cancel() { cancelled = true; },
  });
  const text = await readTextPrefix(body, DECISION_RESULT_MAX_BYTES);
  assert.equal(text.length, DECISION_RESULT_MAX_BYTES);
  assert.equal(cancelled, true);
  assert.equal(sent < 5, true, 'not read to its end');
  assert.equal(await readTextPrefix(null, DECISION_RESULT_MAX_BYTES), '');
  const small = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new TextEncoder().encode('short')); controller.close(); } });
  assert.equal(await readTextPrefix(small, DECISION_RESULT_MAX_BYTES), 'short');
});
