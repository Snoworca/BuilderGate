// FR-DEC-016, FR-DEC-018: the pure rules of the export button and the import panel: which mermaid fences are drawn for
// the file, the export sequence, the phase reducer on an injected scheduler, share or download, and the import checks.
// No DOM and no network: every dependency is a fake.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_RESULT_MAX_BYTES,
  EXPORT_DONE_MS,
  EXPORT_DRAW_DELAY_MS,
  IDLE_EXPORT,
  collectMermaidSources,
  exportPhase,
  isResultTooLarge,
  prepareDecisionExport,
  runDecisionExport,
  saveExportFile,
  stagedDiffItemNos,
  type ExportEvent,
  type ExportState,
} from '../../src/components/decision/decisionExportModel.ts';
import {
  EMPTY_CHOICE,
  exportFileNameOf,
  readDecisionDocument,
  readDecisionImportAnswer,
  type DecisionExplanationView,
  type DecisionExportResult,
} from '../../src/components/decision/decisionModel.ts';

const fence = (source: string, mark = '```') => mark + 'mermaid\n' + source + '\n' + mark;
const doc = readDecisionDocument({
  title: 'T',
  background: 'Why.\n\n' + fence('graph TD; A-->B') + '\n\n```ts\nconst mermaid = 1;\n```\n',
  references: [{ key: 'R1', title: 'Ref', body: fence('graph LR; R-->S', '~~~') }],
  items: [
    { key: 'a', type: 'single', title: 'One', detail: 'Detail\n' + fence('sequenceDiagram\n  A->>B: hi\n\n  B->>A: yo'),
      options: [{ key: 'x', label: 'X', description: fence('graph TD; O-->P') }, { key: 'y', label: 'Y', description: fence('graph TD; A-->B') }] },
    { key: 'b', type: 'text', title: 'Two' },
  ],
});
const explanations = [{ id: 'Q1', itemNo: 1, answers: [{ seq: 1, body: 'See\n' + fence('graph TD; E-->F'), answeredAt: '', answeredBySessionKey: null, answeredByAlias: null }] }] as unknown as DecisionExplanationView[];

test('FR-DEC-016 AC-3: every mermaid fence of the background, item details, option texts, reference bodies and explanation answers is collected once, other fences are not', () => {
  assert.deepEqual(collectMermaidSources(doc, explanations), [
    'graph TD; A-->B', 'sequenceDiagram\n  A->>B: hi\n\n  B->>A: yo', 'graph TD; O-->P', 'graph LR; R-->S', 'graph TD; E-->F',
  ]);
  assert.deepEqual(collectMermaidSources(readDecisionDocument({ title: 'T', items: [{ type: 'text', title: 'x' }] }), []), []);
});

test('FR-DEC-016 AC-3: a mermaid fence inside a list item or a block quote is collected as the server reads it, without the indentation or the quote marks of its container', () => {
  const background = '- first\n\n  ```mermaid\n  graph TD\n    A-->B\n  ```\n\n> ```mermaid\n> graph LR\n>   X-->Y\n> ```';
  assert.deepEqual(collectMermaidSources(readDecisionDocument({ title: 'T', background, items: [{ type: 'text', title: 'x' }] }), []), ['graph TD\n  A-->B', 'graph LR\n  X-->Y']);
  const indented = '    ```mermaid\n    not a fence\n    ```\n\n ```mermaid\n  graph TD\n ```\n\n1. a\n   > ~~~mermaid extra words\n   > pie\n   > ~~~';
  assert.deepEqual(collectMermaidSources(readDecisionDocument({ title: 'T', background: indented, items: [{ type: 'text', title: 'x' }] }), []), [' graph TD', 'pie'],
    'the indentation of the fence itself is taken off, the first word of the info string is the language, an indented code block is no fence');
});

test('FR-DEC-016 AC-3 AC-4 SEC-DEC-002 AC-11 FR-DEC-011 AC-13: the export draws each source one after another in the current theme, leaves out a diagram that did not draw, and sends the hashes, the theme and the UI language', async () => {
  const log: string[] = [];
  let running = 0;
  const sent: unknown[] = [];
  const file: DecisionExportResult = { ok: true, blob: new Blob(['x']), fileName: 'DR-0001.html', diagrams: { drawn: 2, asSource: 1 } };
  const result = await prepareDecisionExport({
    sources: ['one', 'broken', 'three'], theme: 'light', uiLang: 'ko',
    render: async (code, theme) => {
      running += 1;
      assert.equal(running, 1, 'one render at a time');
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      log.push('render ' + code + ' ' + theme);
      if (code === 'broken') return { source: code };
      if (code === 'three') throw new Error('mermaid crashed');
      return { svg: '<svg data-secured="' + code + '"></svg>' };
    },
    sha256: async (text) => 'hash-of-' + text,
    send: async (body) => { sent.push(body); return file; },
  });
  assert.equal(result, file);
  assert.deepEqual(log, ['render one light', 'render broken light', 'render three light']);
  assert.deepEqual(sent, [{ theme: 'light', uiLang: 'ko', diagrams: [{ sourceHash: 'hash-of-one', svg: '<svg data-secured="one"></svg>' }] }]);
});

test('FR-DEC-016 AC-5 AC-6 AC-7: the phase goes idle, preparing (drawn after 300 ms), done for 2 s and back; a failure returns to idle at once with its reason; a second start while preparing changes nothing', () => {
  assert.deepEqual([EXPORT_DRAW_DELAY_MS, EXPORT_DONE_MS], [300, 2000]);
  assert.deepEqual(IDLE_EXPORT, { phase: 'idle', drawn: false, fileName: null, failure: null, shareOffered: false });
  const preparing = exportPhase(IDLE_EXPORT, { type: 'start' });
  assert.deepEqual([preparing.phase, preparing.drawn], ['preparing', false]);
  assert.equal(exportPhase(preparing, { type: 'start' }), preparing, 'a second press starts nothing');
  const drawn = exportPhase(preparing, { type: 'draw' });
  assert.deepEqual([drawn.phase, drawn.drawn], ['preparing', true]);
  assert.equal(exportPhase(IDLE_EXPORT, { type: 'draw' }), IDLE_EXPORT, 'the delayed draw of a finished export is ignored');
  const done = exportPhase(drawn, { type: 'saved', fileName: 'DR-0001.html', shareOffered: true });
  assert.deepEqual(done, { phase: 'done', drawn: false, fileName: 'DR-0001.html', failure: null, shareOffered: true });
  const settled = exportPhase(done, { type: 'settled' });
  assert.deepEqual(settled, { ...done, phase: 'idle' }, 'the status line keeps the file name');
  const failed = exportPhase(drawn, { type: 'failed', code: 'DECISION_EXPORT_TOO_LARGE', message: 'too large' });
  assert.deepEqual(failed, { ...IDLE_EXPORT, failure: { code: 'DECISION_EXPORT_TOO_LARGE', message: 'too large' } });
  assert.deepEqual(exportPhase(failed, { type: 'start' }), { ...IDLE_EXPORT, phase: 'preparing' }, 'a retry clears the failure');
  assert.deepEqual(exportPhase(drawn, { type: 'cancelled' }), IDLE_EXPORT);
  assert.deepEqual(exportPhase(failed, { type: 'dismiss' }), IDLE_EXPORT);
});

function fakeScheduler() {
  const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  return {
    timers,
    schedule: (run: () => void, ms: number) => { const timer = { run, ms, cancelled: false }; timers.push(timer); return () => { timer.cancelled = true; }; },
    fire: (ms: number) => { for (const timer of timers.filter((entry) => entry.ms === ms && !entry.cancelled)) { timer.cancelled = true; timer.run(); } },
  };
}

test('FR-DEC-016 AC-5 AC-6 AC-7: a run dispatches start, draws preparing only when 300 ms pass before the file is ready, then saved and settled after 2 s, or failed with the code of the refusal', async () => {
  const file: DecisionExportResult = { ok: true, blob: new Blob(['x']), fileName: 'DR-0001.html', diagrams: { drawn: 0, asSource: 0 } };
  const quick = fakeScheduler();
  const events: ExportEvent[] = [];
  await runDecisionExport({ schedule: quick.schedule, dispatch: (event) => events.push(event), prepare: async () => file, save: async () => 'downloaded' });
  quick.fire(EXPORT_DRAW_DELAY_MS);
  assert.deepEqual(events, [{ type: 'start' }, { type: 'saved', fileName: 'DR-0001.html', shareOffered: false }], 'a quick export never draws preparing');
  quick.fire(EXPORT_DONE_MS);
  assert.deepEqual(events.at(-1), { type: 'settled' });

  const slow = fakeScheduler();
  const slowEvents: ExportEvent[] = [];
  let release: (value: DecisionExportResult) => void = () => undefined;
  const run = runDecisionExport({ schedule: slow.schedule, dispatch: (event) => slowEvents.push(event), prepare: () => new Promise((resolve) => { release = resolve; }), save: async () => 'downloaded-share-offered' });
  slow.fire(EXPORT_DRAW_DELAY_MS);
  assert.deepEqual(slowEvents, [{ type: 'start' }, { type: 'draw' }]);
  release(file);
  await run;
  assert.deepEqual(slowEvents.at(-1), { type: 'saved', fileName: 'DR-0001.html', shareOffered: true });

  for (const [prepare, code] of [
    [async () => ({ ok: false, code: 'DECISION_EXPORT_TOO_LARGE', message: 'too large' }) as DecisionExportResult, 'DECISION_EXPORT_TOO_LARGE'],
    [async () => { throw new Error('offline'); }, 'DECISION_EXPORT_FAILED'],
  ] as const) {
    const failing = fakeScheduler();
    const failedEvents: ExportEvent[] = [];
    await runDecisionExport({ schedule: failing.schedule, dispatch: (event) => failedEvents.push(event), prepare, save: async () => 'downloaded' });
    assert.deepEqual(failedEvents.map((event) => event.type), ['start', 'failed']);
    assert.equal((failedEvents[1] as { code: string }).code, code);
    assert.equal(failing.timers.every((timer) => timer.cancelled), true, 'no timer is left');
  }
  const cancelled: ExportEvent[] = [];
  await runDecisionExport({ schedule: fakeScheduler().schedule, dispatch: (event) => cancelled.push(event), prepare: async () => file, save: async () => 'cancelled' });
  assert.deepEqual(cancelled, [{ type: 'start' }, { type: 'cancelled' }]);
  let state: ExportState = IDLE_EXPORT;
  for (const event of slowEvents) state = exportPhase(state, event);
  assert.deepEqual([state.phase, state.fileName, state.shareOffered], ['done', 'DR-0001.html', true]);
});

test('FR-DEC-016 AC-8 AC-9 AC-10: a touch device that can share files shares; a cancelled share is no error; any other rejection downloads and offers the share again; every other device downloads', async () => {
  const blob = new Blob(['<!doctype html>'], { type: 'text/html' });
  const named = (error: string) => Object.assign(new Error(error), { name: error });
  const attempt = async (over: { isTouchInput: boolean; canShare?: boolean; share?: () => Promise<void> }) => {
    const log: string[] = [];
    const outcome = await saveExportFile({ blob, fileName: 'DR-0001-login.html' }, {
      isTouchInput: over.isTouchInput,
      ...(over.canShare === undefined ? {} : { canShare: (data: { files: File[] }) => { log.push('canShare ' + data.files[0].name + ' ' + data.files[0].type); return over.canShare === true; } }),
      ...(over.share === undefined ? {} : { share: async (data: { files: File[] }) => { log.push('share ' + data.files[0].name); await over.share!(); } }),
      download: (file, fileName) => { log.push('download ' + fileName + ' ' + (file === blob)); },
    });
    return { outcome, log };
  };
  assert.deepEqual(await attempt({ isTouchInput: true, canShare: true, share: async () => undefined }),
    { outcome: 'shared', log: ['canShare DR-0001-login.html text/html', 'share DR-0001-login.html'] });
  assert.deepEqual(await attempt({ isTouchInput: true, canShare: true, share: async () => { throw named('AbortError'); } }),
    { outcome: 'cancelled', log: ['canShare DR-0001-login.html text/html', 'share DR-0001-login.html'] });
  assert.deepEqual(await attempt({ isTouchInput: true, canShare: true, share: async () => { throw named('NotAllowedError'); } }),
    { outcome: 'downloaded-share-offered', log: ['canShare DR-0001-login.html text/html', 'share DR-0001-login.html', 'download DR-0001-login.html true'] });
  assert.deepEqual(await attempt({ isTouchInput: true, canShare: false, share: async () => undefined }),
    { outcome: 'downloaded', log: ['canShare DR-0001-login.html text/html', 'download DR-0001-login.html true'] });
  assert.deepEqual(await attempt({ isTouchInput: false, canShare: true, share: async () => undefined }), { outcome: 'downloaded', log: ['download DR-0001-login.html true'] });
  assert.deepEqual(await attempt({ isTouchInput: true }), { outcome: 'downloaded', log: ['download DR-0001-login.html true'] });
});

test('FR-DEC-018 AC-2: a result text above 64 KiB of UTF-8 is refused before any upload', () => {
  assert.equal(DECISION_RESULT_MAX_BYTES, 64 * 1024);
  assert.equal(isResultTooLarge('x'.repeat(DECISION_RESULT_MAX_BYTES)), false);
  assert.equal(isResultTooLarge('x'.repeat(DECISION_RESULT_MAX_BYTES + 1)), true);
  assert.equal(isResultTooLarge('한'.repeat(22_000)), true, 'bytes, not characters');
});

test('FR-DEC-018 AC-6: the items whose staged answer differs from the own draft of the user are named', () => {
  const staged = [
    { itemNo: 1, itemKey: 'a', selectedOptionKeys: ['x'], otherText: null, text: null, note: null, via: 'user' as const },
    { itemNo: 2, itemKey: 'b', selectedOptionKeys: [], otherText: null, text: 'hello', note: null, via: 'user' as const },
  ];
  assert.deepEqual(stagedDiffItemNos(doc, [EMPTY_CHOICE, EMPTY_CHOICE], staged), [1, 2]);
  assert.deepEqual(stagedDiffItemNos(doc, [{ ...EMPTY_CHOICE, selected: ['x'] }, { ...EMPTY_CHOICE, text: 'hello' }], staged), []);
  assert.deepEqual(stagedDiffItemNos(doc, [{ ...EMPTY_CHOICE, selected: ['y'] }, { ...EMPTY_CHOICE, text: 'hello' }], staged), [1]);
  assert.deepEqual(stagedDiffItemNos(doc, [{ ...EMPTY_CHOICE, selected: ['x'], note: 'mine' }, { ...EMPTY_CHOICE, text: 'hello' }], staged), [1]);
  assert.deepEqual(stagedDiffItemNos(doc, [{ ...EMPTY_CHOICE, selected: ['x'] }, { ...EMPTY_CHOICE, text: 'hello' }], staged.slice(0, 1)), [2], 'an item the result leaves empty differs from an answered draft');
});

test('FR-DEC-018 AC-8: the answers of the export and import routes are read into results: the file name of filename*, the import checks, a refusal with its code and state', () => {
  assert.equal(exportFileNameOf("attachment; filename=\"decision.html\"; filename*=UTF-8''DR-0001-%EB%A1%9C%EA%B7%B8%EC%9D%B8.html", 'DR-0001'), 'DR-0001-로그인.html');
  assert.equal(exportFileNameOf('attachment; filename="plain.html"', 'DR-0001'), 'plain.html');
  assert.equal(exportFileNameOf(null, 'DR-0001'), 'DR-0001.html');
  assert.equal(exportFileNameOf("attachment; filename*=UTF-8''..%2F..%2Fevil.html", 'DR-0001'), '..-..-evil.html', 'never a path');
  const ok = readDecisionImportAnswer(200, { staged: true, decidedBy: 'Kim', decidedAt: '2026-12-05T01:02:03.000Z', checks: [{ check: 'request', ok: true }], previewText: 'text' }, '');
  assert.deepEqual(ok, { ok: true, decidedBy: 'Kim', decidedAt: '2026-12-05T01:02:03.000Z', checks: [{ check: 'request', ok: true }], previewText: 'text' });
  const refused = readDecisionImportAnswer(409, { error: { code: 'DECISION_STATE_CONFLICT' }, decision: { id: 'DR-0001', status: 'superseded', replacedBy: 'DR-0002' } }, 'conflict');
  assert.deepEqual([refused.ok, !refused.ok && refused.code, !refused.ok && refused.decision?.replacedBy], [false, 'DECISION_STATE_CONFLICT', 'DR-0002']);
  assert.deepEqual(readDecisionImportAnswer(200, { staged: false }, 'odd'), { ok: false, code: 'HTTP_200', message: 'odd' });
});
