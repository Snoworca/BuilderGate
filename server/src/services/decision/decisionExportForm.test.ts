// FR-DEC-017 AC-8..AC-13, SEC-DEC-003 AC-4 AC-11: the fixed form script of the exported file. Its DOM-free functions run in
// node:vm, the built file runs under jsdom (windows are closed in finally), and the server stays the judge of answers.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openDecisionDatabase, type DecisionAnswerInput } from './decisionDatabase.js';
import { DecisionService } from './DecisionService.js';
import { buildDecisionExportHtml } from './decisionExportHtml.js';
import { DECISION_EXPORT_FORM_SCRIPT, DECISION_EXPORT_STRINGS, decisionResultFileName } from './decisionExportForm.js';
import { DECISION_RESULT_MAX_BYTES, formatDecisionResultText, parseDecisionResultText, type DecisionExportManifest, type DecisionResultState } from './decisionResultCodec.js';

const request = {
  title: 'Login plan', lang: 'en',
  items: [
    { key: 'store', type: 'single', title: 'Token store', options: [{ key: 'a', label: 'Cookie' }, { key: 'b', label: 'Local' }] },
    { key: 'os', type: 'multiple', title: 'Platforms', min: 2, max: 2, allowOther: false, options: [{ key: 'l', label: 'Linux' }, { key: 'w', label: 'Windows' }, { key: 'm', label: 'macOS' }] },
    { type: 'text', title: 'Anything else?', maxLength: 5 },
  ],
};

async function registered() {
  const opened = await openDecisionDatabase(':memory:');
  assert.equal(opened.ok, true, JSON.stringify(opened));
  const db = (opened as { ok: true; db: SqliteDatabase }).db;
  const service = new DecisionService({
    db, clock: { now: () => new Date('2026-12-05T00:00:00.000Z') },
    paster: { paste: () => { throw new Error('no test types into a terminal'); } },
    notifier: { changed: () => undefined }, sessions: { isOpen: () => true },
  });
  const made = service.register({ body: JSON.stringify(request), requester: { sessionKey: 'k', alias: 'Agent' } });
  assert.equal(made.ok, true, JSON.stringify(made));
  const decision = (made as { ok: true; decision: import('./DecisionService.js').DecisionRecord }).decision;
  const file = buildDecisionExportHtml({ record: decision, request: decision.request, explanations: [], senderDraft: null, theme: 'light', lang: 'en', savedAt: '2026-12-05T00:00:00.000Z', diagrams: [] });
  const open = '<script type="application/json" id="bgdr-request">';
  const from = file.html.indexOf(open) + open.length;
  const manifest = JSON.parse(file.html.slice(from, file.html.indexOf('</script>', from))) as DecisionExportManifest;
  return { service, decision, file, manifest };
}

interface ScriptApi {
  bgdrCheck(manifest: DecisionExportManifest, state: DecisionResultState): { ok: boolean; problems: string[]; unanswered: number };
  bgdrResultText(manifest: DecisionExportManifest, state: DecisionResultState): string;
}
function scriptApi(): ScriptApi {
  const context = vm.createContext({ btoa: (binary: string) => Buffer.from(binary, 'binary').toString('base64') });
  vm.runInContext(DECISION_EXPORT_FORM_SCRIPT, context);
  return context as unknown as ScriptApi;
}

const answer = (itemNo: number, over: Partial<DecisionAnswerInput> = {}): DecisionAnswerInput =>
  ({ itemNo, itemKey: null, selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'user', ...over });
const AT = '2026-12-05T01:02:03.000Z';
const CASES: Array<{ name: string; accept: boolean; by?: string; answers: DecisionAnswerInput[]; overallNote?: string | null }> = [
  { name: 'every item answered', accept: true, answers: [answer(1, { selectedOptionKeys: ['a'], note: 'n' }), answer(2, { selectedOptionKeys: ['l', 'w'] }), answer(3, { text: 'hello' })], overallNote: 'ok' },
  { name: 'nothing answered', accept: true, answers: [] },
  { name: 'one item left unanswered', accept: true, answers: [answer(1, { selectedOptionKeys: ['b'] })] },
  { name: 'only a note on an item', accept: true, answers: [answer(2, { note: 'ask me later' })] },
  { name: 'own text on a single item', accept: true, answers: [answer(1, { otherText: 'mine' })] },
  { name: 'decide later on a multiple item', accept: true, answers: [answer(2, { via: 'deferred' })] },
  { name: 'text at its limit in code points', accept: true, answers: [answer(3, { text: '\u{1F600}'.repeat(5) })] },
  { name: 'note at 2,000 code points', accept: true, answers: [answer(1, { selectedOptionKeys: ['a'], note: '\u{1F600}'.repeat(2000) })] },
  { name: 'two options on a single item', accept: false, answers: [answer(1, { selectedOptionKeys: ['a', 'b'] })] },
  { name: 'an option and own text on a single item', accept: false, answers: [answer(1, { selectedOptionKeys: ['a'], otherText: 'mine' })] },
  { name: 'an option the item lacks', accept: false, answers: [answer(1, { selectedOptionKeys: ['zz'] })] },
  { name: 'an option named twice', accept: false, answers: [answer(2, { selectedOptionKeys: ['l', 'l'] })] },
  { name: 'fewer than min', accept: false, answers: [answer(2, { selectedOptionKeys: ['l'] })] },
  { name: 'more than max', accept: false, answers: [answer(2, { selectedOptionKeys: ['l', 'w', 'm'] })] },
  { name: 'own text where allowOther is false', accept: false, answers: [answer(2, { selectedOptionKeys: ['l', 'w'], otherText: 'bsd' })] },
  { name: 'text over its limit', accept: false, answers: [answer(3, { text: 'sixsix' })] },
  { name: 'option keys on a text item', accept: false, answers: [answer(3, { selectedOptionKeys: ['a'] })] },
  { name: 'free text on a single item', accept: false, answers: [answer(1, { text: 'free' })] },
  { name: 'note over 2,000 code points', accept: false, answers: [answer(1, { selectedOptionKeys: ['a'], note: 'x'.repeat(2001) })] },
  { name: 'overall note over 2,000 code points', accept: false, answers: [], overallNote: 'x'.repeat(2001) },
  { name: 'a name with a line break', accept: false, by: 'Kim\nLee', answers: [] },
  { name: 'a name with a control character', accept: false, by: 'Kim\u0007', answers: [] },
  { name: 'a name of 81 code points', accept: false, by: 'x'.repeat(81), answers: [] },
  { name: 'an empty name', accept: false, by: '   ', answers: [] },
];

test('SEC-DEC-003 AC-4: the form script names no network, window, storage or markup API', () => {
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'sendBeacon', 'window.open', 'submit', 'localStorage', 'sessionStorage', 'innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'import(']) {
    assert.equal(DECISION_EXPORT_FORM_SCRIPT.includes(name), false, name);
  }
  assert.ok(DECISION_EXPORT_FORM_SCRIPT.includes('textContent') && DECISION_EXPORT_FORM_SCRIPT.includes('function bgdrCheck(manifest, state)'));
});

test('SEC-DEC-003 AC-11: bgdrCheck and the server check of an imported result give the same verdict on one case table', async () => {
  const { service, decision, manifest } = await registered();
  const script = scriptApi();
  for (const entry of CASES) {
    const state: DecisionResultState = { by: entry.by ?? 'Kim', at: AT, answers: entry.answers, overallNote: entry.overallNote ?? null };
    const inFile = script.bgdrCheck(manifest, state);
    const onServer = service.checkImportedResult(decision.id, formatDecisionResultText(manifest, state));
    assert.equal(inFile.ok, entry.accept, entry.name + ' (file): ' + JSON.stringify(inFile.problems));
    assert.equal(onServer.ok, entry.accept, entry.name + ' (server): ' + JSON.stringify(onServer).slice(0, 200));
  }
  assert.equal(script.bgdrCheck(manifest, { by: 'Kim', at: AT, answers: [answer(1, { selectedOptionKeys: ['a'] }), answer(2, { note: 'x' })], overallNote: null }).unanswered, 2);
});

test('FR-DEC-017 AC-13: the script writes the same bytes as formatDecisionResultText of the server codec', async () => {
  const { manifest } = await registered();
  const script = scriptApi();
  for (const lang of ['en', 'ko'] as const) {
    const localized = { ...manifest, lang, labels: DECISION_EXPORT_STRINGS[lang].labels };
    for (const entry of CASES.filter((candidate) => candidate.accept)) {
      const state: DecisionResultState = { by: '김 \u{1F600} Lee', at: AT, answers: entry.answers, overallNote: entry.overallNote ?? null };
      assert.equal(script.bgdrResultText(localized, state) === formatDecisionResultText(localized, state), true, lang + ': ' + entry.name);
    }
  }
});

test('FR-DEC-017 AC-13: an option key that already has brackets is written once, by the script and by the server codec alike', async () => {
  const { manifest } = await registered();
  const bracketed: DecisionExportManifest = { ...manifest, items: [{ ...manifest.items[1], no: 1, min: null, max: null,
    options: [{ key: '(a)', label: 'Blue' }, { key: '[b]', label: 'Green' }, { key: 'c', label: 'Red' }] }] };
  const state: DecisionResultState = { by: 'Kim', at: AT, answers: [answer(1, { selectedOptionKeys: ['(a)', '[b]', 'c'] })], overallNote: null };
  const fromServer = formatDecisionResultText(bracketed, state);
  assert.equal(fromServer.split('\n')[2], '1. (a) Blue + [b] Green + (c) Red');
  assert.equal(scriptApi().bgdrResultText(bracketed, state) === fromServer, true, 'the script writes the same bytes');
});

interface Opened { window: JSDOM['window']; copied: string[]; downloads: Array<{ name: string; size: number }>; close(): void }
function openFile(html: string, clipboard: 'works' | 'refuses' = 'works', parent?: { postMessage(message: unknown, origin: string): void }): Opened {
  const copied: string[] = [];
  const downloads: Array<{ name: string; size: number }> = [];
  let lastBlobSize = 0;
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(window) {
      if (parent) Object.defineProperty(window, 'parent', { configurable: true, get: () => parent });
      Object.defineProperty(window.navigator, 'clipboard', { configurable: true, value: {
        writeText: (text: string) => (clipboard === 'works' ? (copied.push(text), Promise.resolve()) : Promise.reject(new Error('denied'))),
      } });
      window.URL.createObjectURL = (blob: Blob) => { lastBlobSize = blob.size; return 'blob:test'; };
      window.URL.revokeObjectURL = () => undefined;
      window.HTMLAnchorElement.prototype.click = function click(this: HTMLAnchorElement) { downloads.push({ name: this.download, size: lastBlobSize }); };
    },
  });
  return { window: dom.window, copied, downloads, close: () => dom.window.close() };
}
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
function fill(opened: Opened, selector: string, value: string): void {
  const field = opened.window.document.querySelector(selector) as HTMLInputElement | HTMLTextAreaElement | null;
  assert.ok(field, selector);
  field.value = value;
  field.dispatchEvent(new opened.window.Event('input', { bubbles: true }));
}
function check(opened: Opened, selector: string, on = true): void {
  const box = opened.window.document.querySelector(selector) as HTMLInputElement | null;
  assert.ok(box, selector);
  box.checked = on;
  box.dispatchEvent(new opened.window.Event('change', { bubbles: true }));
}
const buttons = (opened: Opened): { copy: HTMLButtonElement; save: HTMLButtonElement; status: string } => {
  const doc = opened.window.document;
  return { copy: doc.getElementById('bgdr-copy') as HTMLButtonElement, save: doc.getElementById('bgdr-save') as HTMLButtonElement, status: doc.getElementById('bgdr-status')?.textContent ?? '' };
};
const labels = DECISION_EXPORT_STRINGS.en.labels;

test('FR-DEC-017 AC-8 AC-9 AC-10: the result buttons stay off for a missing name or a broken rule, on with only unanswered items', async () => {
  const { file } = await registered();
  const opened = openFile(file.html);
  try {
    let now = buttons(opened);
    assert.equal(now.copy.disabled && now.save.disabled, true);
    assert.ok(now.status.includes(labels.needName), now.status);
    fill(opened, '#bgdr-name', 'x'.repeat(81));
    now = buttons(opened);
    assert.equal(now.copy.disabled && now.save.disabled, true);
    assert.ok(now.status.includes(labels.needName), now.status);
    fill(opened, '#bgdr-name', '  Kim Lee ');
    now = buttons(opened);
    assert.equal(now.copy.disabled || now.save.disabled, false, 'unanswered items are allowed: ' + now.status);
    assert.match(now.status, /3/, 'three unanswered items: ' + now.status);
    assert.match(now.status, /KiB|bytes|B\b/, 'the remaining size: ' + now.status);
    check(opened, 'input[data-bgdr-option="2"][value="l"]');
    now = buttons(opened);
    assert.equal(now.copy.disabled && now.save.disabled, true, 'one of min 2');
    assert.ok(now.status.includes('2'), now.status);
    check(opened, 'input[data-bgdr-option="2"][value="w"]');
    assert.equal(buttons(opened).copy.disabled, false);
    fill(opened, 'textarea[data-bgdr-text="3"]', 'sixsix');
    assert.equal(buttons(opened).copy.disabled, true, 'text over maxLength');
    fill(opened, 'textarea[data-bgdr-text="3"]', '\u{1F600}'.repeat(5));
    assert.equal(buttons(opened).copy.disabled, false, 'length is counted in code points');
    check(opened, 'input[data-bgdr-option="2"][value="w"]', false);
    check(opened, 'input[data-bgdr-later="2"]');
    assert.equal(buttons(opened).copy.disabled, false, 'decide later is an answer');
  } finally {
    opened.close();
  }
});

test('FR-DEC-017 AC-3 AC-9: a text item shows its count next to the field and marks the field when the text is over maxLength', async () => {
  const { file } = await registered();
  const opened = openFile(file.html);
  try {
    const doc = opened.window.document;
    const field = doc.querySelector('textarea[data-bgdr-text="3"]') as HTMLTextAreaElement;
    const counter = doc.querySelector('[data-bgdr-count="3"]') as HTMLElement | null;
    assert.ok(counter, 'the count element of item 3');
    assert.equal(field.getAttribute('aria-describedby'), counter.id);
    assert.equal(field.closest('fieldset') === counter.closest('fieldset'), true, 'next to the field, inside the item');
    assert.equal(counter.textContent, '0 / 5');
    fill(opened, 'textarea[data-bgdr-text="3"]', 'sixsix');
    assert.equal(counter.textContent, 'Too long: 6 / 5. Shorten it by 1.');
    assert.equal(field.getAttribute('aria-invalid'), 'true');
    assert.equal(counter.hasAttribute('data-bgdr-over'), true);
    fill(opened, 'textarea[data-bgdr-text="3"]', '\u{1F600}'.repeat(5));
    assert.equal(counter.textContent, '5 / 5', 'counted in code points');
    assert.equal(field.hasAttribute('aria-invalid'), false);
    assert.equal(counter.hasAttribute('data-bgdr-over'), false);
    assert.equal(doc.querySelectorAll('[data-bgdr-count]').length, 1, 'only an item with maxLength has a count');
  } finally {
    opened.close();
  }
  const ko = DECISION_EXPORT_STRINGS.ko.labels as unknown as Record<string, string>;
  assert.equal(ko.textCount, '{count} / {max}자');
  assert.match(ko.textOver, /\{count\} \/ \{max\}자/);
});

test('FR-DEC-017 AC-9: a result above 64 KiB keeps the buttons off and asks to shorten the notes', async () => {
  const { file } = await registered();
  const opened = openFile(file.html);
  try {
    fill(opened, '#bgdr-name', 'Kim');
    const note = '\u{1F600}'.repeat(2000);
    for (const selector of ['textarea[data-bgdr-note="1"]', 'textarea[data-bgdr-note="2"]', 'textarea[data-bgdr-note="3"]']) fill(opened, selector, note);
    assert.equal(buttons(opened).copy.disabled, false, 'three long notes still fit');
    fill(opened, '#bgdr-overall', note);
    const now = buttons(opened);
    assert.equal(now.copy.disabled && now.save.disabled, true);
    assert.ok(now.status.includes(labels.tooLarge), now.status.slice(0, 200));
  } finally {
    opened.close();
  }
});

test('FR-DEC-017 AC-11 AC-12 AC-13: copy writes a parsable result to the clipboard, save offers the same text as DR-<n>-결과-<name>.txt', async () => {
  const { file, decision, service } = await registered();
  const opened = openFile(file.html);
  try {
    fill(opened, '#bgdr-name', 'Kim Lee');
    check(opened, 'input[data-bgdr-option="1"][value="a"]');
    fill(opened, 'textarea[data-bgdr-note="1"]', 'because');
    fill(opened, '#bgdr-overall', 'thanks');
    buttons(opened).copy.click();
    await tick();
    assert.equal(opened.copied.length, 1);
    const text = opened.copied[0];
    assert.match(text.split('\n').at(-1) ?? '', /^BGDR1:[A-Za-z0-9_-]+;$/);
    assert.ok(Buffer.byteLength(text, 'utf8') < DECISION_RESULT_MAX_BYTES);
    const parsed = parseDecisionResultText(text);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    const result = (parsed as { ok: true; result: { id: string; hash: string; by: string; lang: string; overallNote: string | null; answers: DecisionAnswerInput[] } }).result;
    assert.deepEqual([result.id, result.hash, result.by, result.lang, result.overallNote], [decision.id, decision.docHash, 'Kim Lee', 'en', 'thanks']);
    assert.deepEqual(result.answers, [answer(1, { itemKey: 'store', selectedOptionKeys: ['a'], note: 'because' })]);
    assert.equal(service.checkImportedResult(decision.id, text).ok, true);
    assert.ok(buttons(opened).status.includes(labels.copied), buttons(opened).status);
    buttons(opened).save.click();
    await tick();
    assert.equal(opened.downloads.length, 1);
    assert.equal(opened.downloads[0].name, decision.id + '-결과-Kim-Lee.txt');
    assert.ok(opened.downloads[0].size > 0);
    assert.ok(buttons(opened).status.includes(labels.saved), buttons(opened).status);
  } finally {
    opened.close();
  }
});

test('FR-DEC-017 AC-11: when the clipboard refuses, the result text stays selected in a read-only textarea', async () => {
  const { file } = await registered();
  const opened = openFile(file.html, 'refuses');
  try {
    fill(opened, '#bgdr-name', 'Kim');
    buttons(opened).copy.click();
    await tick();
    await tick();
    const area = opened.window.document.getElementById('bgdr-result') as HTMLTextAreaElement;
    assert.equal(area.hidden, false);
    assert.equal(area.readOnly, true);
    assert.match(area.value.split('\n').at(-1) ?? '', /^BGDR1:[A-Za-z0-9_-]+;$/);
    assert.equal(area.selectionEnd - area.selectionStart, area.value.length);
    assert.ok(buttons(opened).status.includes(labels.copyManually), buttons(opened).status);
  } finally {
    opened.close();
  }
});

test('FR-MSG-039 AC-5: inside a frame the form shows one send action that posts {type: bgdr-result, text} to the parent', async () => {
  const { file, decision } = await registered();
  const posts: Array<{ message: unknown; origin: string }> = [];
  const opened = openFile(file.html, 'works', { postMessage: (message, origin) => { posts.push({ message, origin }); } });
  try {
    const doc = opened.window.document;
    assert.equal(doc.querySelectorAll('#bgdr-send').length, 1);
    const send = doc.getElementById('bgdr-send') as HTMLButtonElement;
    assert.equal(send.textContent, labels.sendToRoom);
    assert.equal(send.closest('.bgdr-actions') !== null, true, 'next to copy and save');
    assert.equal(send.disabled, true, 'off like copy until the result is valid');
    fill(opened, '#bgdr-name', 'Kim Lee');
    check(opened, 'input[data-bgdr-option="1"][value="a"]');
    assert.equal(send.disabled, false);
    send.click();
    await tick();
    assert.equal(posts.length, 1);
    const message = posts[0].message as { type?: unknown; text?: unknown };
    assert.equal(message.type, 'bgdr-result');
    assert.equal(typeof message.text, 'string');
    const parsed = parseDecisionResultText(message.text);
    assert.equal(parsed.ok, true, JSON.stringify(parsed));
    assert.equal(parsed.ok && parsed.result.id, decision.id);
    assert.equal(opened.copied.length + opened.downloads.length, 0, 'sending neither copies nor saves');
  } finally {
    opened.close();
  }
  assert.equal(DECISION_EXPORT_STRINGS.ko.labels.sendToRoom.length > 0, true);
});

test('FR-MSG-039 AC-5: a file opened outside a frame has no send action and behaves as before', async () => {
  const { file } = await registered();
  const opened = openFile(file.html);
  try {
    assert.equal(opened.window.document.getElementById('bgdr-send'), null);
    assert.equal(opened.window.document.querySelectorAll('.bgdr-actions button').length, 2);
  } finally {
    opened.close();
  }
});

test('FR-MSG-039 AC-8: decisionResultFileName is the save rule of the form script, DR-<n>-결과-<name>.txt', () => {
  const context = vm.createContext({});
  vm.runInContext(DECISION_EXPORT_FORM_SCRIPT, context);
  const scriptPart = (context as unknown as { bgdrFileNamePart(text: string): string }).bgdrFileNamePart;
  for (const name of ['Kim Lee', 'a/b\\c:d*e?f"g<h>i|j', 'tab\there', '홍 길동', 'x\u202ey']) {
    assert.equal(decisionResultFileName('DR-0012', name), 'DR-0012-결과-' + scriptPart(name) + '.txt', name);
  }
  assert.equal(decisionResultFileName('DR-0012', 'Kim Lee'), 'DR-0012-결과-Kim-Lee.txt');
});
