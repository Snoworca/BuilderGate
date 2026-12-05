// FR-DEC-001 AC-12 AC-13, IR-DEC-006 AC-10: an imported result is checked like a submit and writes nothing; an export above
// 5 MiB is refused. In-memory database, a hand-set clock, a paster that fails the test (C-009).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase } from './decisionDatabase.js';
import { DecisionService, type DecisionRecord, type DecisionRequester } from './DecisionService.js';
import { DECISION_RESULT_MAX_BYTES } from './decisionResultCodec.js';
import { DECISION_EXPORT_MAX_BYTES } from './decisionExportHtml.js';

const body = (title = 'Login persistence', background?: string) => JSON.stringify({
  title, lang: 'en', ...(background === undefined ? {} : { background }),
  items: [
    { key: 'store', title: 'Token store', type: 'single', options: [{ key: 'cookie', label: 'Cookie' }, { key: 'local', label: 'Local storage' }] },
    { title: 'Platforms', type: 'multiple', min: 2, options: [{ key: 'linux', label: 'Linux' }, { key: 'win', label: 'Windows' }] },
    { title: 'Anything else?', type: 'text', maxLength: 5 },
  ],
});
const requesterA: DecisionRequester = { sessionKey: 'key-a', alias: 'Agent A', tabId: 'tab-a', agentKind: 'claude', workspaceId: 'ws-1', workspaceName: 'One', cwd: '/work/a' };

export async function importHarness() {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  let now = Date.parse('2026-12-05T00:00:00.000Z');
  const changed: string[] = [];
  const pasted: string[] = [];
  const service = new DecisionService({
    db, clock: { now: () => new Date(now) },
    paster: { paste: (_sessionKey, text) => { pasted.push(text); return Promise.resolve({ ok: false as const, code: 'INPUT_BUSY' as const }); } },
    notifier: { changed: (id) => { changed.push(id); } }, sessions: { isOpen: () => true },
  });
  const register = (text = body(), replacesId?: string): DecisionRecord => {
    const made = service.register({ body: text, requester: requesterA, ...(replacesId ? { replacesId } : {}) });
    assert.equal(made.ok, true, JSON.stringify(made));
    return (made as { ok: true; decision: DecisionRecord }).decision;
  };
  const rows = (table: string): number => Number((db.prepare('SELECT count(*) AS n FROM ' + table).get() as { n: number }).n);
  return { db, service, changed, pasted, register, rows, advance: (ms: number) => { now += ms; } };
}

export const resultText = (decision: Pick<DecisionRecord, 'id' | 'docHash'>, over: Record<string, unknown> = {}): string => 'Hello,\nhere is my decision.\n-----\nBGDR1:'
  + Buffer.from(JSON.stringify({ v: 1, id: decision.id, hash: decision.docHash, by: 'Kim Lee', at: '2026-12-05T01:02:03.000Z', lang: 'en',
    answers: [{ itemNo: 1, itemKey: 'store', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: 'safer', via: 'user' }], overallNote: 'thanks', ...over }), 'utf8').toString('base64url') + ';';

const codeOf = (outcome: { ok: boolean; code?: string }): string => (outcome.ok ? 'ok' : String(outcome.code));

test('FR-DEC-001 AC-12: checking an imported result writes nothing and returns the decider, the answers and the checks', async () => {
  const h = await importHarness();
  const decision = h.register();
  const before = { answers: h.rows('decision_answers'), changed: h.changed.length };
  const checked = h.service.checkImportedResult(decision.id, resultText(decision));
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const ok = checked as Extract<typeof checked, { ok: true }>;
  assert.deepEqual(Object.keys(ok).sort(), ['answers', 'checks', 'decidedAt', 'decidedBy', 'ok', 'overallNote']);
  assert.deepEqual([ok.decidedBy, ok.decidedAt, ok.overallNote], ['Kim Lee', '2026-12-05T01:02:03.000Z', 'thanks']);
  assert.deepEqual(ok.answers.map((entry) => [entry.itemNo, entry.selectedOptionKeys, entry.note]), [[1, ['cookie'], 'safer']], 'items 2 and 3 stay unanswered, as at submit');
  assert.ok(ok.checks.length >= 3 && ok.checks.every((entry) => entry.ok === true), JSON.stringify(ok.checks));
  assert.deepEqual(ok.checks.find((entry) => entry.check === 'answers'), { check: 'answers', ok: true, answered: 1, total: 3 });
  assert.deepEqual({ answers: h.rows('decision_answers'), changed: h.changed.length }, before);
  const current = h.service.get(decision.id);
  assert.deepEqual(current.ok && [current.decision.status, current.decision.revision, current.decision.draft.length], ['pending', 0, 0]);
  assert.deepEqual(h.pasted, []);
});

test('FR-DEC-001 AC-12: an imported result is held to the rules of a submit', async () => {
  const h = await importHarness();
  const decision = h.register();
  const withAnswers = (answers: unknown[], over: Record<string, unknown> = {}) => h.service.checkImportedResult(decision.id, resultText(decision, { answers, ...over }));
  const a = (itemNo: number, over: Record<string, unknown>) => ({ itemNo, selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'user', ...over });
  assert.equal(codeOf(withAnswers([])), 'ok', 'nothing answered is allowed as at submit');
  assert.equal(codeOf(withAnswers([a(2, { via: 'deferred' })])), 'ok');
  assert.equal(codeOf(withAnswers([a(1, { selectedOptionKeys: ['nope'] })])), 'DECISION_ANSWER_INVALID');
  assert.equal(codeOf(withAnswers([a(2, { selectedOptionKeys: ['linux'] })])), 'DECISION_ANSWER_INVALID', 'multiple min');
  assert.equal(codeOf(withAnswers([a(1, { selectedOptionKeys: ['cookie'], note: 'x'.repeat(2001) })])), 'DECISION_NOTE_TOO_LONG');
  assert.equal(codeOf(withAnswers([], { overallNote: 'x'.repeat(2001) })), 'DECISION_NOTE_TOO_LONG');
  assert.equal(codeOf(withAnswers([a(3, { text: 'sixsix' })])), 'DECISION_TEXT_TOO_LONG');
  assert.equal(codeOf(withAnswers([a(3, { text: '\u{1F600}'.repeat(5) })])), 'ok', 'code points');
  assert.equal(codeOf(withAnswers([a(9, {})])), 'DECISION_INVALID');
  assert.equal(codeOf(withAnswers([a(1, { text: 'free' })])), 'DECISION_ANSWER_INVALID', 'form type');
  assert.equal(h.rows('decision_answers'), 0);
});

test('FR-DEC-001 AC-13: another id, another hash and a request that is not pending are refused, each with its own code', async () => {
  const h = await importHarness();
  const decision = h.register();
  const other = h.register(body('Another request'));
  const wrongId = h.service.checkImportedResult(decision.id, resultText(other));
  assert.deepEqual(wrongId, { ok: false, code: 'DECISION_RESULT_OTHER_REQUEST', id: other.id });
  assert.equal(codeOf(h.service.checkImportedResult(decision.id, resultText({ id: decision.id, docHash: 'b'.repeat(64) }))), 'DECISION_RESULT_STALE');
  assert.equal(codeOf(h.service.checkImportedResult('DR-999', resultText({ id: 'DR-999', docHash: 'b'.repeat(64) }))), 'DECISION_NOT_FOUND');
  assert.equal(codeOf(h.service.checkImportedResult(decision.id, 'no machine line')), 'DECISION_RESULT_UNREADABLE');
  assert.equal(codeOf(h.service.checkImportedResult(decision.id, resultText(decision).replace('BGDR1:', 'BGDR9:'))), 'DECISION_RESULT_UNREADABLE');
  assert.equal(codeOf(h.service.checkImportedResult(decision.id, 'x'.repeat(DECISION_RESULT_MAX_BYTES) + resultText(decision))), 'DECISION_RESULT_TOO_LARGE');
  assert.equal(h.service.dismiss(other.id).ok, true);
  const closed = h.service.checkImportedResult(other.id, resultText(other));
  assert.equal(codeOf(closed), 'DECISION_STATE_CONFLICT');
  assert.equal((closed as { decision: DecisionRecord }).decision.status, 'dismissed');
});

test('FR-DEC-001 AC-12 AC-13: a result for a superseded request is refused with replacedBy and maps no answer onto the replacing request', async () => {
  const h = await importHarness();
  const first = h.register();
  const second = h.register(body('Login persistence, second take'), first.id);
  const refused = h.service.checkImportedResult(first.id, resultText(first));
  assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT');
  assert.deepEqual([(refused as { decision: DecisionRecord }).decision.status, (refused as { decision: DecisionRecord }).decision.replacedBy], ['superseded', second.id]);
  assert.equal(codeOf(h.service.checkImportedResult(second.id, resultText(first))), 'DECISION_RESULT_OTHER_REQUEST');
  const replacing = h.service.get(second.id);
  assert.deepEqual(replacing.ok && [replacing.decision.status, replacing.decision.draft.length], ['pending', 0]);
});

test('IR-DEC-006 AC-10: an exported file above 5 MiB of UTF-8 is refused with DECISION_EXPORT_TOO_LARGE, a smaller one is built', async () => {
  const h = await importHarness();
  const { createHash } = await import('node:crypto');
  const fences = Array.from({ length: 6 }, (_, index) => 'graph TD; A-->B' + index);
  const decision = h.register(body('Big', fences.map((source) => '```mermaid\n' + source + '\n```').join('\n\n')));
  const pad = '<text>' + 'x'.repeat(999_000) + '</text>';
  const diagrams = fences.map((source) => ({ sourceHash: createHash('sha256').update(source, 'utf8').digest('hex'), svg: '<svg xmlns="http://www.w3.org/2000/svg">' + pad + '</svg>' }));
  const small = h.service.exportHtml(decision.id, { theme: 'dark', diagrams: diagrams.slice(0, 2) });
  assert.equal(small.ok, true, codeOf(small));
  const file = (small as Extract<typeof small, { ok: true }>).file;
  assert.deepEqual(file.diagrams, { drawn: 2, asSource: 4 });
  assert.ok(file.bytes > 2_000_000 && file.bytes <= DECISION_EXPORT_MAX_BYTES);
  assert.equal(file.html.startsWith('<!doctype html>'), true);
  const large = h.service.exportHtml(decision.id, { theme: 'dark', diagrams });
  assert.equal(codeOf(large), 'DECISION_EXPORT_TOO_LARGE');
  assert.equal('file' in large, false, 'no file is answered');
  assert.equal(codeOf(h.service.exportHtml('DR-404', {})), 'DECISION_NOT_FOUND');
  assert.equal(codeOf(h.service.exportHtml(decision.id, { theme: 'sepia' })), 'DECISION_INVALID');
  assert.equal(h.changed.filter((id) => id === decision.id).length, 1, 'an export changes nothing');
});
