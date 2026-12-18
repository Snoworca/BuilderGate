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
    paster: { paste: (_sessionKey, text) => { pasted.push(text); return Promise.resolve({ ok: true as const }); } },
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

// W2: the staged result (FR-DEC-018, FR-DEC-001 AC-14, SEC-DEC-003 AC-12).
type Staged = NonNullable<DecisionRecord['stagedImport']>;
const stagedOf = (h: Awaited<ReturnType<typeof importHarness>>, id: string): Staged | null => {
  const got = h.service.get(id);
  assert.equal(got.ok, true, JSON.stringify(got));
  return (got as { ok: true; decision: DecisionRecord }).decision.stagedImport;
};
const importRow = (h: Awaited<ReturnType<typeof importHarness>>, id: string) =>
  h.db.prepare('SELECT decided_by, staged_by, staged_by_alias, filled_at FROM decision_imports WHERE request_id = ?').get(id) as Record<string, unknown> | undefined;
const decidedBy = (h: Awaited<ReturnType<typeof importHarness>>, id: string) =>
  h.db.prepare('SELECT decided_by_name, decided_by_changed FROM decision_requests WHERE id = ?').get(id) as Record<string, unknown>;

test('FR-DEC-001 AC-14: staging keeps one staged result per request, the last one wins, and writes no answer, draft or status', async () => {
  const h = await importHarness();
  const decision = h.register();
  const before = h.changed.length;
  const first = h.service.stageImportedResult(decision.id, resultText(decision), 'user');
  assert.equal(first.ok, true, JSON.stringify(first));
  const ok = first as Extract<typeof first, { ok: true }>;
  assert.deepEqual([ok.decidedBy, ok.decidedAt, ok.checks.length >= 3], ['Kim Lee', '2026-12-05T01:02:03.000Z', true]);
  assert.equal(h.changed.length, before + 1, 'decisions:changed is sent');
  assert.equal(h.service.fillFromImport(decision.id).ok, true);
  assert.notEqual(importRow(h, decision.id)?.filled_at, null);
  const second = h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Park' }), 'user');
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(h.rows('decision_imports'), 1, 'one staged result per request');
  assert.deepEqual([importRow(h, decision.id)?.decided_by, importRow(h, decision.id)?.filled_at], ['Park', null], 'the last staging wins and filled_at is cleared');
  const fresh = h.register(body('Fresh'));
  assert.equal(h.service.stageImportedResult(fresh.id, resultText(fresh), 'user').ok, true);
  const current = h.service.get(fresh.id);
  assert.deepEqual(current.ok && [current.decision.status, current.decision.revision, current.decision.draft.length, current.decision.overallNote], ['pending', 0, 0, null]);
  assert.equal(h.rows('decision_answers'), 1, 'only the fill of the first request wrote an answer');
  assert.deepEqual(h.pasted, []);
  assert.equal(codeOf(h.service.stageImportedResult(fresh.id, 'no machine line', 'user')), 'DECISION_RESULT_UNREADABLE');
  assert.equal(stagedOf(h, fresh.id)?.decidedBy, 'Kim Lee', 'a refused text leaves the staged result as it was');
});

test('SEC-DEC-003 AC-12 FR-DEC-001 AC-14: an MCP staging never replaces a result the user staged or filled, while a user staging replaces any', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Agent pick' }), 'key-a', 'Agent A').ok, true);
  assert.deepEqual([stagedOf(h, decision.id)?.stagedBy, stagedOf(h, decision.id)?.stagedByAlias], ['key-a', 'Agent A']);
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Agent again' }), 'key-b', 'Agent B').ok, true, 'an MCP staging replaces an unfilled MCP staging');
  assert.equal(h.service.fillFromImport(decision.id).ok, true);
  const overFilled = h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Intruder' }), 'key-a', 'Agent A');
  assert.equal(codeOf(overFilled), 'DECISION_STATE_CONFLICT');
  assert.equal((overFilled as { decision: DecisionRecord }).decision.status, 'pending', 'the current state');
  assert.deepEqual([stagedOf(h, decision.id)?.decidedBy, stagedOf(h, decision.id)?.filled], ['Agent again', true], 'nothing changed');
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'user').ok, true, 'the user replaces a filled MCP staging');
  const changedBefore = h.changed.length;
  const overUser = h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Intruder' }), 'key-a', 'Agent A');
  assert.equal(codeOf(overUser), 'DECISION_STATE_CONFLICT');
  assert.deepEqual([stagedOf(h, decision.id)?.decidedBy, stagedOf(h, decision.id)?.stagedBy, stagedOf(h, decision.id)?.stagedByAlias], ['Kim Lee', 'user', null]);
  assert.equal(h.changed.length, changedBefore, 'a refused staging broadcasts nothing');
});

test('FR-DEC-018 AC-9: check, stage and fill answer DECISION_STATE_CONFLICT with the current state for a request that is not pending, and change nothing', async () => {
  const h = await importHarness();
  const decided = h.register();
  assert.equal(h.service.submit(decided.id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  const dismissed = h.register(body('To dismiss'));
  assert.equal(h.service.dismiss(dismissed.id).ok, true);
  const first = h.register(body('First take'));
  const second = h.register(body('Second take'), first.id);
  for (const [request, status] of [[decided, 'decided'], [dismissed, 'dismissed'], [first, 'superseded']] as const) {
    const refusals = [
      h.service.checkImportedResult(request.id, resultText(request)),
      h.service.stageImportedResult(request.id, resultText(request), 'user'),
      h.service.stageImportedResult(request.id, resultText(request), 'key-a', 'Agent A'),
      h.service.fillFromImport(request.id),
    ];
    for (const refused of refusals) {
      assert.equal(codeOf(refused), 'DECISION_STATE_CONFLICT', status);
      const state = (refused as { decision: DecisionRecord }).decision;
      assert.deepEqual([state.status, state.replacedBy, state.stagedImport], [status, status === 'superseded' ? second.id : null, null]);
    }
  }
  assert.equal(h.rows('decision_imports'), 0);
  assert.equal(h.rows('decision_answers'), 2, 'the draft and revision 1 of the decided request only');
});

test('FR-DEC-018 AC-10 FR-DEC-007 AC-9: filling copies the staged answers and overall note into the draft at revision 0 and the record holds the staged result with the server preview', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(codeOf(h.service.fillFromImport(decision.id)), 'DECISION_STATE_CONFLICT', 'nothing is staged');
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'user').ok, true);
  const staged = stagedOf(h, decision.id);
  assert.ok(staged);
  assert.deepEqual(Object.keys(staged).sort(), ['answers', 'decidedAt', 'decidedBy', 'filled', 'previewText', 'stagedAt', 'stagedBy', 'stagedByAlias']);
  assert.deepEqual([staged.decidedBy, staged.decidedAt, staged.stagedBy, staged.stagedByAlias, staged.stagedAt, staged.filled],
    ['Kim Lee', '2026-12-05T01:02:03.000Z', 'user', null, '2026-12-05T00:00:00.000Z', false]);
  assert.deepEqual(staged.answers.map((entry) => [entry.itemNo, entry.selectedOptionKeys, entry.note]), [[1, ['cookie'], 'safer']]);
  const lines = staged.previewText.split('\n');
  assert.match(lines[0], /^\[BuilderGate decision request DR-0001 answer\] Login persistence/);
  assert.ok(lines.includes('1. Token store → (cookie) Cookie'), staged.previewText);
  assert.ok(lines.includes('Overall note: thanks'), staged.previewText);
  assert.ok(lines.some((line) => line.includes('Kim Lee') && line.includes('name written in the file, not verified')), staged.previewText);
  assert.equal(staged.previewText.includes('here is my decision'), false, 'never the summary written in the file');

  const filled = h.service.fillFromImport(decision.id);
  assert.equal(filled.ok, true, JSON.stringify(filled));
  const record = (filled as { ok: true; decision: DecisionRecord }).decision;
  assert.deepEqual([record.status, record.revision, record.overallNote, record.stagedImport?.filled], ['pending', 0, 'thanks', true]);
  assert.deepEqual(record.draft.map((entry) => [entry.revision, entry.itemNo, entry.selectedOptionKeys, entry.note]), [[0, 1, ['cookie'], 'safer']]);
  assert.equal(record.stagedImport?.previewText, staged.previewText);
  assert.deepEqual(h.db.prepare('SELECT DISTINCT revision FROM decision_answers').all().map((row) => Number((row as { revision: number }).revision)), [0]);
  assert.deepEqual(h.pasted, []);
});

test('FR-DEC-018 AC-10: filling replaces the draft: an item the user answered and the result leaves out is empty after the fill, so the form equals the preview', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(h.service.saveDraft(decision.id, { answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }, { itemNo: 3, selectedOptionKeys: [], text: 'mine' }], overallNote: 'my note' }).ok, true);
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'user').ok, true, 'a result that answers item 1 only');
  const filled = h.service.fillFromImport(decision.id);
  assert.equal(filled.ok, true, JSON.stringify(filled));
  const record = (filled as { ok: true; decision: DecisionRecord }).decision;
  assert.deepEqual(record.draft.map((entry) => [entry.itemNo, entry.selectedOptionKeys, entry.text, entry.note]), [[1, ['cookie'], null, 'safer']], 'the draft holds the answers of the result and no other');
  assert.deepEqual([record.overallNote, record.stagedImport?.filled], ['thanks', true]);

  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision, { by: 'Kim Two', answers: [], overallNote: null }), 'user').ok, true, 'a second result that answers nothing');
  const again = h.service.fillFromImport(decision.id);
  assert.equal(again.ok, true, JSON.stringify(again));
  const emptied = (again as { ok: true; decision: DecisionRecord }).decision;
  assert.deepEqual([emptied.draft.length, emptied.overallNote, emptied.stagedImport?.decidedBy, emptied.stagedImport?.filled], [0, null, 'Kim Two', true]);
  assert.equal(h.rows('decision_answers'), 0);

  const decided = h.service.submit(decision.id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }, { itemNo: 2, selectedOptionKeys: ['linux', 'win'] }, { itemNo: 3, selectedOptionKeys: [], text: 'ok' }] });
  assert.equal(decided.ok, true, JSON.stringify(decided));
});

test('FR-DEC-018 AC-11: discarding deletes the staged row and stagedImport reads null', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'user').ok, true);
  const discarded = h.service.discardImport(decision.id);
  assert.equal(discarded.ok, true, JSON.stringify(discarded));
  assert.equal((discarded as { ok: true; decision: DecisionRecord }).decision.stagedImport, null);
  assert.equal(h.rows('decision_imports'), 0);
  assert.equal(h.service.discardImport(decision.id).ok, true, 'discarding nothing is not an error');
  assert.equal(codeOf(h.service.discardImport('DR-999')), 'DECISION_NOT_FOUND');
});

test('FR-DEC-018 AC-12 FR-DEC-005 AC-7 AC-8: submitting a filled staged result records the decider, unchanged or changed, deletes the staged row, and a correction marks it changed', async () => {
  const h = await importHarness();
  const same = h.register();
  assert.equal(h.service.stageImportedResult(same.id, resultText(same), 'user').ok, true);
  assert.equal(h.service.fillFromImport(same.id).ok, true);
  assert.equal(h.service.submit(same.id, { requestVersion: 1 }).ok, true);
  assert.deepEqual({ ...decidedBy(h, same.id) }, { decided_by_name: 'Kim Lee', decided_by_changed: 0 });
  assert.equal(importRow(h, same.id), undefined, 'the staged row went with the decision');
  const typed = h.service.resultText(same.id);
  assert.ok(typed.ok && typed.text.split('\n').includes('Decided by Kim Lee (name written in the file, not verified; result received as a file, imported by the user of this BuilderGate).'), JSON.stringify(typed));

  h.db.prepare("UPDATE decision_requests SET delivery_state = 'delivered' WHERE id = ?").run(same.id);
  assert.equal(h.service.submit(same.id, { requestVersion: 1, expectedRevision: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true);
  assert.deepEqual({ ...decidedBy(h, same.id) }, { decided_by_name: 'Kim Lee', decided_by_changed: 1 }, 'a later correction');

  const edited = h.register(body('Edited after the fill'));
  assert.equal(h.service.stageImportedResult(edited.id, resultText(edited), 'user').ok, true);
  assert.equal(h.service.fillFromImport(edited.id).ok, true);
  assert.equal(h.service.submit(edited.id, { requestVersion: 1, overallNote: 'thanks, with one change' }).ok, true);
  assert.deepEqual({ ...decidedBy(h, edited.id) }, { decided_by_name: 'Kim Lee', decided_by_changed: 1 });
  const changedText = h.service.resultText(edited.id);
  assert.ok(changedText.ok && changedText.text.split('\n').includes('Based on a result from Kim Lee (name written in the file, not verified), changed by the user of this BuilderGate.'), JSON.stringify(changedText));

  const manual = h.register(body('Staged but never filled'));
  assert.equal(h.service.stageImportedResult(manual.id, resultText(manual), 'user').ok, true);
  assert.equal(h.service.submit(manual.id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['cookie'] }] }).ok, true);
  assert.deepEqual({ ...decidedBy(h, manual.id) }, { decided_by_name: null, decided_by_changed: null }, 'a manual decision names no decider');
  const manualText = h.service.resultText(manual.id);
  assert.equal(manualText.ok && manualText.text.includes('Kim Lee'), false);
});

test('FR-DEC-005 AC-7 FR-DEC-007 AC-9: a result staged by an agent session through MCP names that session in the preview and in the typed text, also after deciding', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'key-a', 'Agent A').ok, true);
  const line = 'Decided by Kim Lee (name written in the file, not verified; result received as a file, handed in through MCP by agent session Agent A).';
  assert.ok(stagedOf(h, decision.id)?.previewText.split('\n').includes(line), stagedOf(h, decision.id)?.previewText);
  assert.equal(h.service.fillFromImport(decision.id).ok, true);
  assert.equal(h.service.submit(decision.id, { requestVersion: 1 }).ok, true);
  const typed = h.service.resultText(decision.id);
  assert.ok(typed.ok && typed.text.split('\n').includes(line), JSON.stringify(typed));
  assert.equal(typed.ok && typed.text.includes('the user of this BuilderGate'), false);

  const unnamed = h.register(body('No alias'));
  assert.equal(h.service.stageImportedResult(unnamed.id, resultText(unnamed), 'key-b').ok, true);
  assert.ok(stagedOf(h, unnamed.id)?.previewText.includes('by agent session key-b)'), 'a session without an alias is named by its key');

  const byUser = h.register(body('Then the user'));
  assert.equal(h.service.stageImportedResult(byUser.id, resultText(byUser), 'key-a', 'Agent A').ok, true);
  assert.equal(h.service.stageImportedResult(byUser.id, resultText(byUser), 'user').ok, true);
  assert.ok(stagedOf(h, byUser.id)?.previewText.includes('imported by the user of this BuilderGate'), 'a user staging keeps the user wording');
});

test('FR-DEC-018 AC-13: dismiss, cancel, supersede and a manual submit delete the staged result, and stagedImport is null for every request that is not pending', async () => {
  const h = await importHarness();
  const leave: Array<[string, (id: string) => void]> = [
    ['dismissed', (id) => { assert.equal(h.service.dismiss(id).ok, true); }],
    ['cancelled', (id) => { assert.equal(h.service.cancel(id).ok, true); }],
    ['superseded', (id) => { h.register(body('Replaces ' + id), id); }],
    ['decided', (id) => { assert.equal(h.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['local'] }] }).ok, true); }],
  ];
  for (const [status, act] of leave) {
    const decision = h.register(body('Request to be ' + status));
    assert.equal(h.service.stageImportedResult(decision.id, resultText(decision), 'user').ok, true);
    assert.notEqual(importRow(h, decision.id), undefined, status);
    act(decision.id);
    assert.equal(importRow(h, decision.id), undefined, status + ': the staged row is deleted');
    const got = h.service.get(decision.id);
    assert.deepEqual(got.ok && [got.decision.status, got.decision.stagedImport], [status, null]);
  }
  assert.equal(h.rows('decision_imports'), 0);
});

// Review findings of the import check (D-022).
test('FR-DEC-018 AC-3: a valid result that leaves an item out is accepted whatever the user has in the draft of that item', async () => {
  const h = await importHarness();
  const decision = h.register();
  assert.equal(h.service.saveDraft(decision.id, { answers: [{ itemNo: 2, selectedOptionKeys: ['linux'] }] }).ok, true, 'a half done draft: 1 of the 2 item 2 takes');
  const checked = h.service.checkImportedResult(decision.id, resultText(decision));
  assert.equal(checked.ok, true, JSON.stringify(checked));
  const stagedOutcome = h.service.stageImportedResult(decision.id, resultText(decision), 'user');
  assert.equal(stagedOutcome.ok, true, JSON.stringify(stagedOutcome));
  assert.deepEqual(stagedOf(h, decision.id)?.answers.map((entry) => entry.itemNo), [1], 'only the answers of the file are staged');
  const tooFew = h.service.checkImportedResult(decision.id, resultText(decision, { answers: [{ itemNo: 2, selectedOptionKeys: ['linux'], otherText: null, text: null, note: null, via: 'user' }] }));
  assert.equal(codeOf(tooFew), 'DECISION_ANSWER_INVALID', 'a result that itself answers item 2 with too few is still refused');
});

test('SEC-DEC-003 AC-9: the item key written in a result is ignored: the staged, draft and decided answers carry the key of the stored request', async () => {
  const h = await importHarness();
  const decision = h.register();
  const forged = resultText(decision, { answers: [
    { itemNo: 1, itemKey: 'NOT-THE-KEY-OF-ITEM-1', selectedOptionKeys: ['cookie'], otherText: null, text: null, note: null, via: 'user' },
    { itemNo: 3, itemKey: 'store', selectedOptionKeys: [], otherText: null, text: 'hi', note: null, via: 'user' },
  ] });
  assert.equal(h.service.stageImportedResult(decision.id, forged, 'user').ok, true);
  assert.deepEqual(stagedOf(h, decision.id)?.answers.map((entry) => [entry.itemNo, entry.itemKey]), [[1, 'store'], [3, null]]);
  const filled = h.service.fillFromImport(decision.id);
  assert.equal(filled.ok, true, JSON.stringify(filled));
  assert.deepEqual((filled as { ok: true; decision: DecisionRecord }).decision.draft.map((entry) => [entry.itemNo, entry.itemKey]), [[1, 'store'], [3, null]]);
  const decided = h.service.submit(decision.id, { requestVersion: 1 });
  assert.equal(decided.ok, true, JSON.stringify(decided));
  assert.deepEqual((decided as { ok: true; decision: DecisionRecord }).decision.answers.map((entry) => [entry.itemNo, entry.itemKey]), [[1, 'store'], [3, null]]);
});
