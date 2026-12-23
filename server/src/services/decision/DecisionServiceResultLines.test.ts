// FR-DEC-005 AC-1: the closing lines of the result text as DecisionService builds them from the stored request: the
// followUp the agent wrote, the revised line from the stored versions, the ack line and last the decision.get line.
// In-memory database, a hand-set clock and a paster that types nothing (C-009).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionService, type DecisionRequester } from './DecisionService.js';
import { DECISION_TERMINAL_FRAME } from './decisionTerminalText.js';

const requester: DecisionRequester = { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a' };

const body = (lang: 'en' | 'ko', followUp?: string): string => JSON.stringify({
  title: 'Cache store',
  lang,
  ...(followUp === undefined ? {} : { followUp }),
  items: [{ key: 'store', type: 'single', title: 'Store', options: [{ key: 'mem', label: 'Memory' }, { key: 'file', label: 'File' }] }],
});

async function decided(lang: 'en' | 'ko', followUp: string | undefined, reasons: readonly string[]) {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = Date.parse('2026-12-14T09:00:00.000Z');
  const service = new DecisionService({
    db,
    clock: { now: () => new Date(now) },
    paster: { paste: async () => ({ ok: false, reason: 'no terminal in this test' }) },
    notifier: { changed: () => {} },
    sessions: { isOpen: () => true },
  });
  const registered = service.register({ body: body(lang, followUp), requester });
  assert.equal(registered.ok, true, JSON.stringify(registered).slice(0, 300));
  const id = (registered as { ok: true; decision: { id: string } }).decision.id;
  reasons.forEach((reason, index) => {
    now += 60_000;
    const revised = service.revise(id, { reason, operations: [{ op: 'editBackground', background: 'Version ' + (index + 2) }] }, { sessionKey: 'key-a' });
    assert.equal(revised.ok, true, JSON.stringify(revised).slice(0, 300));
  });
  const submitted = service.submit(id, { requestVersion: reasons.length + 1, answers: [{ itemNo: 1, selectedOptionKeys: ['file'] }] });
  assert.equal(submitted.ok, true, JSON.stringify(submitted).slice(0, 300));
  const result = service.resultText(id);
  assert.equal(result.ok, true, JSON.stringify(result).slice(0, 300));
  return { id, lines: (result as { ok: true; text: string }).text.split('\n') };
}

test('FR-DEC-005 AC-1 a revised request with a followUp closes with the followUp, the revised count and last reason, the ack line and the decision.get line, in en', async () => {
  const { id, lines } = await decided('en', 'Move the cache, then rerun the restart test.', ['Added a file option', 'Reworded the background']);
  const frame = DECISION_TERMINAL_FRAME.en;
  assert.deepEqual(lines.slice(-4), [
    frame.followUp('Move the cache, then rerun the restart test.'),
    frame.revised(2, 'Reworded the background'),
    frame.ack(id),
    frame.reread(id),
  ]);
  assert.equal(lines.at(-3), 'This request was revised 2 times before the decision; last reason: Reworded the background');
});

test('FR-DEC-005 AC-1 the same closing lines in ko from the ko table', async () => {
  const { id, lines } = await decided('ko', '캐시를 옮기고 재시작 테스트를 다시 돌립니다.', ['파일 선택지 추가']);
  const frame = DECISION_TERMINAL_FRAME.ko;
  assert.deepEqual(lines.slice(-4), [frame.followUp('캐시를 옮기고 재시작 테스트를 다시 돌립니다.'), frame.revised(1, '파일 선택지 추가'), frame.ack(id), frame.reread(id)]);
});

test('FR-DEC-005 AC-1 a request never revised and without a followUp closes with the item line, then the ack line and the decision.get line', async () => {
  const { id, lines } = await decided('en', undefined, []);
  const frame = DECISION_TERMINAL_FRAME.en;
  assert.deepEqual(lines.slice(-3), ['1. Store → (file) File', frame.ack(id), frame.reread(id)]);
});
