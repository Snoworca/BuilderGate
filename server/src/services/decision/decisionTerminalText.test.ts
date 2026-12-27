// FR-DEC-005: the one server-side formatter of the text typed into the agent terminal from a decision. Pure
// function over a parsed request and its answers, so these tests need no database, terminal or clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DECISION_NOTE_CUT_CHARS,
  DECISION_RESULT_MAX_CHARS,
  DECISION_TERMINAL_FRAME,
  decisionTerminalLang,
  formatDecisionResult,
  formatExplanationPrompt,
  sanitizeTerminalText,
  type DecisionResultSource,
} from './decisionTerminalText.js';

const request = (lang?: string, title = 'Login persistence') => ({
  title,
  ...(lang === undefined ? {} : { lang }),
  items: [
    { key: 'store', type: 'single', title: 'Token store',
      options: [{ key: 'a', label: 'httpOnly cookie', recommended: true }, { key: 'b', label: 'localStorage' }] },
    { key: 'scope', type: 'multiple', title: 'ACs to include',
      options: [{ key: 'AC-2', label: 'Stay signed in' }, { key: 'AC-5', label: 'Sign out elsewhere' }] },
    { key: 'copy', type: 'text', title: 'Expiry message' },
    { key: 'later', type: 'single', title: 'Rollout', options: [{ key: 'x', label: 'Now' }, { key: 'y', label: 'Next week' }] },
  ],
});

const answer = (itemNo: number, fields: Partial<DecisionResultSource['answers'][number]> = {}) => ({
  itemNo, selectedOptionKeys: [], otherText: null, text: null, note: null, via: 'user' as const, ...fields,
});

const source = (overrides: Partial<DecisionResultSource> = {}): DecisionResultSource => ({
  id: 'DR-0042',
  request: request('en'),
  answers: [
    answer(1, { selectedOptionKeys: ['a'], via: 'recommended-fill', note: 'Document the rollback.' }),
    answer(2, { selectedOptionKeys: ['AC-2', 'AC-5'], otherText: 'Also audit logs' }),
    answer(3, { text: 'You were signed out after 7 days.' }),
    answer(4, { via: 'deferred' }),
  ],
  overallNote: 'Thanks',
  explanationItems: [2, 4, 2],
  ...overrides,
});

const CONTROLS_BUT_LF = /[\u0000-\u0009\u000b-\u001f]/;

test('FR-DEC-005 AC-1 the result text has the header with the DR id, every item with its chosen options, own text, notes, deferred and recommended-fill marks, the overall note, the explanation count and a closing decision.get line', () => {
  assert.deepEqual(formatDecisionResult(source()).split('\n'), [
    '[BuilderGate decision request DR-0042 answer] Login persistence — the user decided 3 of 4 items.',
    '1. Token store → (a) httpOnly cookie [filled with the recommendation]',
    '   User note: Document the rollback.',
    '2. ACs to include → (AC-2) Stay signed in + (AC-5) Sign out elsewhere + Own text: Also audit logs (3 selected)',
    '3. Expiry message → "You were signed out after 7 days."',
    '4. Rollout → Undecided — do not act on this item; raise a new decision request if needed',
    'Overall note: Thanks',
    'Explanation requests before deciding: 3 (items 2, 4) — the record is in decision.get',
    'After applying this decision, mark it applied: MCP buildergate.decision.ack {"id":"DR-0042"}',
    'Original request and every option: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
});

test('FR-DEC-005 AC-1 an item title is the first non-blank of title, question and key, then its number', () => {
  const asked = request('en');
  asked.items = [
    { ...asked.items[0], title: '', question: 'Where should the login token be kept?' },
    { ...asked.items[1], title: '  ', question: '', key: 'scope' },
    { ...asked.items[2], title: '', key: '' },
    asked.items[3],
  ] as typeof asked.items;
  const lines = formatDecisionResult(source({ request: asked })).split('\n');
  assert.equal(lines[1], '1. Where should the login token be kept? → (a) httpOnly cookie [filled with the recommendation]');
  assert.match(lines[3], /^2\. scope → /);
  assert.match(lines[4], /^3\. #3 → /);
});

test('FR-DEC-005 AC-1 the last line names buildergate.decision.get with the id and the text carries no file path', () => {
  const text = formatDecisionResult(source());
  const lines = text.split('\n');
  assert.match(lines.at(-1) ?? '', /buildergate\.decision\.get \{"id":"DR-0042"\}$/);
  assert.equal(lines.filter((line) => line.includes('buildergate.decision.get')).length, 1, 'one line names decision.get');
  for (const pathLike of ['docPath', 'data/decisions', 'request.json', '\\decisions\\']) {
    assert.equal(text.includes(pathLike), false, `no file path (${pathLike})`);
  }
});

test('FR-DEC-005 AC-1 an item with no answer reads as not answered and is not counted as decided; no explanation line without explanation requests', () => {
  const text = formatDecisionResult(source({ answers: [answer(1, { selectedOptionKeys: ['b'] })], overallNote: null, explanationItems: [] }));
  assert.deepEqual(text.split('\n'), [
    '[BuilderGate decision request DR-0042 answer] Login persistence — the user decided 1 of 4 items.',
    '1. Token store → (b) localStorage',
    '2. ACs to include → (no answer)',
    '3. Expiry message → (no answer)',
    '4. Rollout → (no answer)',
    'After applying this decision, mark it applied: MCP buildergate.decision.ack {"id":"DR-0042"}',
    'Original request and every option: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
});

test('FR-DEC-005 AC-1 one explanation request names its single item', () => {
  const text = formatDecisionResult(source({ explanationItems: [3] }));
  assert.ok(text.split('\n').includes('Explanation requests before deciding: 1 (item 3) — the record is in decision.get'), text);
});

test('FR-DEC-005 AC-2 the frame follows the request lang over the uiLang of the draft or submit call', () => {
  const text = formatDecisionResult(source({ request: request('ko', '로그인 유지'), uiLang: 'en' }));
  assert.deepEqual(text.split('\n'), [
    '[BuilderGate 결정 요청 DR-0042 답변] 로그인 유지 — 사용자가 4개 항목 중 3개를 결정했습니다.',
    '1. Token store → (a) httpOnly cookie [권장안으로 채움]',
    '   사용자 요청: Document the rollback.',
    '2. ACs to include → (AC-2) Stay signed in + (AC-5) Sign out elsewhere + 직접 적음: Also audit logs (3개 선택)',
    '3. Expiry message → "You were signed out after 7 days."',
    '4. Rollout → 미정 — 이 항목은 진행하지 말고, 필요하면 결정 요청을 다시 올릴 것',
    '전체 요청: Thanks',
    '결정 전 설명 요청 3건(항목 2, 4) — 기록은 decision.get 에 있음',
    '이 결정을 반영했으면 완료로 표시: MCP buildergate.decision.ack {"id":"DR-0042"}',
    '원문과 선택지 전체: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
});

test('FR-DEC-005 AC-2 without a usable request lang the frame follows the uiLang the client sent, else English', () => {
  assert.equal(decisionTerminalLang(undefined, 'ko'), 'ko');
  assert.equal(decisionTerminalLang('fr', 'ko'), 'ko', 'a request lang with no frame falls back to the UI language');
  assert.equal(decisionTerminalLang('ko-KR', 'en'), 'ko', 'a region tag still names the language');
  assert.equal(decisionTerminalLang('EN', 'ko'), 'en');
  assert.equal(decisionTerminalLang(undefined, undefined), 'en');
  assert.equal(decisionTerminalLang(42, { lang: 'ko' }), 'en', 'values that are not text are ignored');
  const ui = formatDecisionResult(source({ request: request(undefined), uiLang: 'ko' }));
  assert.ok(ui.startsWith('[BuilderGate 결정 요청 DR-0042 답변] Login persistence'), ui);
  const none = formatDecisionResult(source({ request: request(undefined) }));
  assert.ok(none.startsWith('[BuilderGate decision request DR-0042 answer]'), none);
});

test('FR-DEC-005 AC-2 the ko and en frame strings come from one server-side table with the same entries', () => {
  assert.deepEqual(Object.keys(DECISION_TERMINAL_FRAME).sort(), ['en', 'ko']);
  assert.deepEqual(Object.keys(DECISION_TERMINAL_FRAME.ko).sort(), Object.keys(DECISION_TERMINAL_FRAME.en).sort());
  assert.equal(DECISION_TERMINAL_FRAME.ko.header('DR-0042', 'T', 1, 2).startsWith('[BuilderGate 결정 요청 DR-0042 답변]'), true);
});

test('FR-DEC-005 AC-3 ESC, every other C0 control except LF and paste markers are stripped from text', () => {
  assert.equal(sanitizeTerminalText('a\u001b[201~b'), 'ab', 'a paste end marker goes whole, leaving no [201~');
  assert.equal(sanitizeTerminalText('a\u001b[200~b'), 'ab');
  assert.equal(sanitizeTerminalText('x\u001b]0;t\u0007y'), 'x]0;ty');
  assert.equal(sanitizeTerminalText('one\r\ntwo\tthree\u0000\u0003\u001f'), 'one\ntwothree');
  assert.equal(sanitizeTerminalText('keep\nlines'), 'keep\nlines');
});

test('FR-DEC-005 AC-3 user and agent text in the result carry no control sequence and no paste marker', () => {
  const evil = 'x\u001b[201~\u001b[2J\r\u0007y';
  const text = formatDecisionResult(source({
    request: {
      title: `T${evil}`,
      lang: 'en',
      items: [{ type: 'single', title: `I${evil}`, options: [{ key: `k${evil}`, label: `L${evil}` }, { key: 'b', label: 'B' }] },
        { type: 'text', title: 'Free' }],
    },
    answers: [answer(1, { selectedOptionKeys: [`k${evil}`], otherText: `O${evil}`, note: `N${evil}` }), answer(2, { text: `W${evil}` })],
    overallNote: `A${evil}`,
  }));
  assert.equal(CONTROLS_BUT_LF.test(text), false, JSON.stringify(text));
  assert.equal(text.includes('[201~'), false, 'no paste end marker survives');
  for (const kept of ['Tx[2Jy', 'Ix[2Jy', '(kx[2Jy) Lx[2Jy', 'Own text: Ox[2Jy', 'User note: Nx[2Jy', '"Wx[2Jy"', 'Overall note: Ax[2Jy']) {
    assert.ok(text.includes(kept), `${kept} in ${JSON.stringify(text)}`);
  }
});

test('FR-DEC-005 AC-4 the result text never starts with [from:, whatever the title or language', () => {
  for (const lang of ['en', 'ko', undefined]) {
    for (const title of ['[from: alice] hi', '\u001b[from: x]', '']) {
      const text = formatDecisionResult(source({ request: request(lang, title) }));
      assert.equal(text.startsWith('[from:'), false, text);
      assert.equal(text.startsWith('[BuilderGate'), true, text);
    }
  }
});

test('FR-DEC-005 AC-5 above 4,000 characters user notes are cut to 300 characters per item with a decision.get pointer, option labels kept whole', () => {
  const label = (n: number) => `${n}`.repeat(1).padEnd(600, 'L');
  const items = [1, 2, 3, 4, 5].map((n) => ({ type: 'single', title: `Item ${n}`, options: [{ key: 'a', label: label(n) }, { key: 'b', label: 'B' }] }));
  const longNote = 'n'.repeat(1000);
  const emojiNote = '\u{1F600}'.repeat(400);
  const text = formatDecisionResult(source({
    request: { title: 'Long', lang: 'en', items },
    answers: [1, 2, 3, 4, 5].map((n) => answer(n, { selectedOptionKeys: ['a'], note: n === 5 ? emojiNote : n === 4 ? 'short note' : longNote })),
    overallNote: null,
    explanationItems: [],
  }));
  const lines = text.split('\n');
  for (const n of [1, 2, 3, 4]) assert.ok(lines.includes(`${n}. Item ${n} → (a) ${label(n)}`), `label ${n} whole`);
  assert.equal(lines.filter((line) => line === `   User note: ${'n'.repeat(300)}…(full text: decision.get)`).length, 3);
  assert.ok(lines.includes('   User note: short note'), 'a note of at most 300 characters stays whole, with no pointer');
  assert.ok(lines.includes(`   User note: ${'\u{1F600}'.repeat(300)}…(full text: decision.get)`),
    'cut by characters, not UTF-16 units, so no emoji is split');
});

test('FR-DEC-005 AC-5 a result of at most 4,000 characters keeps every note whole', () => {
  const note = 'm'.repeat(350);
  const text = formatDecisionResult(source({ answers: [answer(1, { selectedOptionKeys: ['a'], note })] }));
  assert.ok([...text].length <= DECISION_RESULT_MAX_CHARS);
  assert.ok(text.split('\n').includes(`   User note: ${note}`), text);
});

test('FR-DEC-005 AC-5 the cut uses the frame language of the result', () => {
  const items = [1, 2, 3, 4, 5].map((n) => ({ type: 'text', title: `Item ${n}` }));
  const text = formatDecisionResult(source({
    request: { title: 'Long', lang: 'ko', items },
    answers: [1, 2, 3, 4, 5].map((n) => answer(n, { text: 't', note: 'k'.repeat(1000) })),
    explanationItems: [],
  }));
  assert.ok(text.split('\n').includes(`   사용자 요청: ${'k'.repeat(DECISION_NOTE_CUT_CHARS)}…(전문은 decision.get)`), text.slice(0, 600));
});

test('FR-DEC-005 AC-5 the limits are 4,000 characters for the result and 300 characters per note', () => {
  assert.equal(DECISION_RESULT_MAX_CHARS, 4000);
  assert.equal(DECISION_NOTE_CUT_CHARS, 300);
});

test('FR-DEC-005 AC-5 a result of exactly 4,000 characters keeps its notes, one of 4,001 characters cuts them', () => {
  const withNote = (length: number) => formatDecisionResult(source({
    answers: [answer(1, { selectedOptionKeys: ['a'], note: 'q'.repeat(length) })], overallNote: null, explanationItems: [],
  }));
  const base = [...withNote(1)].length - 1;
  const atLimit = withNote(4000 - base);
  assert.equal([...atLimit].length, 4000);
  assert.ok(atLimit.includes(`User note: ${'q'.repeat(4000 - base)}\n`), 'not cut at 4,000');
  const overLimit = withNote(4001 - base);
  assert.ok([...overLimit].length < 4000, 'the uncut text would be 4,001 characters');
  assert.ok(overLimit.includes(`User note: ${'q'.repeat(300)}…(full text: decision.get)\n`), 'cut at 4,001');
});

test('FR-DEC-005 AC-1 a multiple item filled with the recommendation carries the mark after its count', () => {
  const text = formatDecisionResult(source({ answers: [answer(2, { selectedOptionKeys: ['AC-2', 'AC-5'], via: 'recommended-fill' })] }));
  assert.ok(text.split('\n').includes(
    '2. ACs to include → (AC-2) Stay signed in + (AC-5) Sign out elsewhere (2 selected) [filled with the recommendation]'), text);
});

test('FR-DEC-005 AC-3 DEL, C1 controls (8-bit CSI included) and nested paste markers leave no control in the text', () => {
  assert.equal(sanitizeTerminalText('abc\u007f\u007fX'), 'abcX');
  assert.equal(sanitizeTerminalText('a\u009b201~b\u009d0;t\u009c'), 'ab0;t', 'an 8-bit CSI paste marker goes whole');
  const nested = sanitizeTerminalText('a\u001b[20\u001b[201~1~b');
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(nested), false, JSON.stringify(nested));
  const text = formatDecisionResult(source({ answers: [answer(1, { selectedOptionKeys: ['a'], note: 'ok\u007f\u009b201~\u0085' })] }));
  assert.equal(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text), false, JSON.stringify(text));
  assert.ok(text.includes('   User note: ok\n'), text);
});


// ---- FR-DEC-013 AC-3: the text of a correction ----------------------------------------------------------------------

test('FR-DEC-013 AC-3 a correction is the full result text under a correction header, then a line naming the items whose answer changed', () => {
  const earlier = source().answers;
  const answers = [
    answer(1, { selectedOptionKeys: ['b'] }),
    earlier[1],
    answer(3, { text: 'You were signed out after 7 days.', note: 'A note of its own' }),
    earlier[3],
  ];
  const text = formatDecisionResult(source({ answers, previousAnswers: earlier }));
  const frame = DECISION_TERMINAL_FRAME.en;
  const lines = text.split('\n');
  assert.equal(lines[0], frame.correctionHeader('DR-0042', 'Login persistence', 3, 4));
  assert.ok(lines[0].startsWith('[BuilderGate'), 'a correction header starts as every header does');
  assert.equal(lines[1], frame.changedItems([1, 3]), 'item 1 changed its option, item 3 its note');
  const whole = formatDecisionResult(source({ answers })).split('\n');
  assert.deepEqual(lines.slice(2), whole.slice(1), 'below the two lines it is the full result text');
});

test('FR-DEC-013 AC-3 a correction framed in Korean, and one that changed nothing says so', () => {
  const ko = DECISION_TERMINAL_FRAME.ko;
  const korean = formatDecisionResult(source({ request: request('ko'), previousAnswers: source().answers }));
  const [header, changed] = korean.split('\n');
  assert.equal(header, ko.correctionHeader('DR-0042', 'Login persistence', 3, 4));
  assert.equal(changed, ko.changedItems([]));
  assert.notEqual(ko.changedItems([]), ko.changedItems([1]));
  const en = DECISION_TERMINAL_FRAME.en;
  assert.equal(formatDecisionResult(source({ previousAnswers: [] })).split('\n')[1], en.changedItems([1, 2, 3, 4]), 'an item with no earlier answer changed');
  assert.notEqual(en.correctionHeader('DR-0042', 'T', 1, 2), en.header('DR-0042', 'T', 1, 2));
  assert.equal(formatDecisionResult(source()).split('\n')[0], en.header('DR-0042', 'Login persistence', 3, 4), 'without previousAnswers it is no correction');
});

test('FR-DEC-013 AC-3 the same options chosen in another order are no change', () => {
  const earlier = source().answers;
  const reordered = [earlier[0], answer(2, { selectedOptionKeys: ['AC-5', 'AC-2'], otherText: 'Also audit logs' }), earlier[2], earlier[3]];
  const text = formatDecisionResult(source({ answers: reordered, previousAnswers: earlier }));
  assert.equal(text.split('\n')[1], DECISION_TERMINAL_FRAME.en.changedItems([]));
});

test('FR-DEC-014 AC-2 the result text marks exactly the items filled with recommendations, in each frame language', () => {
  const answers = [
    answer(1, { selectedOptionKeys: ['a'], via: 'recommended-fill' }),
    answer(2, { selectedOptionKeys: ['AC-2'] }),
    answer(3, { text: 'Bye' }),
    answer(4, { selectedOptionKeys: ['x'], via: 'recommended-fill' }),
  ];
  for (const lang of ['en', 'ko'] as const) {
    const mark = DECISION_TERMINAL_FRAME[lang].recommendedFill;
    const lines = formatDecisionResult(source({ request: request(lang), answers })).split('\n');
    const marked = lines.filter((line) => line.includes(mark)).map((line) => line.split('.')[0]);
    assert.deepEqual(marked, ['1', '4'], lang + ': ' + lines.join(' | '));
  }
});

const prompt = (overrides: Partial<Parameters<typeof formatExplanationPrompt>[0]> = {}) => formatExplanationPrompt({
  id: 'DR-0042', request: request('ko'), itemNo: 2, questionId: 'Q2', question: 'AC-5 를 빼면 어떤 테스트가 빠지나요?', ...overrides,
});

test('FR-DEC-012 AC-3 the explanation prompt is the design §4.2 text: header, item, options, question, the explain tool, a source line naming only decision.get, and the not-a-decision line last', () => {
  assert.deepEqual(prompt().split('\n'), [
    '[BuilderGate 결정 요청 DR-0042 설명 요청 Q2] Login persistence — 사용자가 결정하기 전에 항목 2의 설명을 요청했습니다.',
    '항목 2: ACs to include',
    '선택지: AC-2 Stay signed in / AC-5 Sign out elsewhere',
    '사용자 질문: AC-5 를 빼면 어떤 테스트가 빠지나요?',
    '답하는 방법: MCP buildergate.decision.explain {"id":"DR-0042","item":2,"question":"Q2","markdown":"…"} — 터미널에 쓰지 말고 이 도구로 답하세요. 표와 mermaid 를 쓸 수 있습니다.',
    '원문: MCP buildergate.decision.get {"id":"DR-0042"}',
    '아직 결정이 아닙니다. 이 항목을 진행하지 말고 설명만 하세요.',
  ]);
});

test('FR-DEC-012 AC-3 an empty question asks for the whole item; the frame follows the request lang, else uiLang; recommended options are marked and a text item has no options line', () => {
  assert.deepEqual(prompt({ request: request(), uiLang: 'en-US', itemNo: 1, questionId: 'Q1', question: '  ' }).split('\n'), [
    '[BuilderGate decision request DR-0042 explanation request Q1] Login persistence — before deciding, the user asked for an explanation of item 1.',
    'Item 1: Token store',
    'Options: a httpOnly cookie [recommended] / b localStorage',
    'User question: (none — explain this whole item more simply and in more detail, including what changes with each option and why one is recommended)',
    'How to answer: MCP buildergate.decision.explain {"id":"DR-0042","item":1,"question":"Q1","markdown":"…"} — do not write the answer in the terminal; answer with this tool. Tables and mermaid can be used.',
    'Original: MCP buildergate.decision.get {"id":"DR-0042"}',
    'This is not a decision yet. Do not act on this item; only explain it.',
  ]);
  const ko = prompt({ itemNo: 3, questionId: 'Q3', question: '' }).split('\n');
  assert.equal(ko[1], '항목 3: Expiry message');
  assert.equal(ko.some((line) => line.startsWith('선택지')), false, 'a text item has no options line');
  assert.equal(ko[2], '사용자 질문: (없음 — 이 항목 전체를 더 쉽고 자세히 설명해 주세요. 선택지마다 무엇이 달라지는지, 권장 이유를 포함해서)');
});

test('FR-DEC-012 AC-3 the prompt names only buildergate.decision.get as its source, no file path, and strips terminal controls from the question', () => {
  const text = prompt({ question: 'why\u001b[201~ now\u0007?\nsecond line' });
  for (const pathLike of ['docPath', 'data/decisions', 'request.json', 'answers/', '\\decisions\\', '<']) {
    assert.equal(text.includes(pathLike), false, `no file path (${pathLike})`);
  }
  assert.equal(text.split('\n').filter((line) => line.includes('buildergate.decision.get')).length, 1);
  assert.equal(CONTROLS_BUT_LF.test(text), false, 'no control but LF');
  assert.ok(text.includes('사용자 질문: why now?\nsecond line'), text);
});

test('FR-DEC-012 AC-11 a result whose delivered questions were withdrawn by deciding adds one withdrawn line for each, before the decision.get line', () => {
  const lines = formatDecisionResult(source({ withdrawnQuestions: [{ itemNo: 2, questionId: 'Q2' }, { itemNo: 4, questionId: 'Q5' }] })).split('\n');
  assert.deepEqual(lines.slice(-5), [
    'Explanation requests before deciding: 3 (items 2, 4) — the record is in decision.get',
    'Explanation request Q2 of item 2 was withdrawn by the user; no answer is needed.',
    'Explanation request Q5 of item 4 was withdrawn by the user; no answer is needed.',
    'After applying this decision, mark it applied: MCP buildergate.decision.ack {"id":"DR-0042"}',
    'Original request and every option: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
  const ko = formatDecisionResult(source({ request: request('ko'), withdrawnQuestions: [{ itemNo: 2, questionId: 'Q2' }] })).split('\n');
  assert.equal(ko.at(-3), '항목 2 의 설명 요청 Q2 는 사용자가 거두었습니다. 답하지 않아도 됩니다.');
  assert.equal(formatDecisionResult(source()).includes('withdrawn'), false, 'no line without withdrawn questions');
});

test('FR-DEC-005 AC-1: an option key that already has brackets is not wrapped in brackets again', () => {
  const bracketed = { title: 'Deploy', lang: 'en', items: [{ type: 'multiple', title: 'Way',
    options: [{ key: '(a)', label: 'Blue' }, { key: '[b]', label: 'Green' }, { key: 'c', label: 'Red' }, { key: '(d', label: 'Odd' }] }] };
  const text = formatDecisionResult({ id: 'DR-0001', request: bracketed, answers: [answer(1, { selectedOptionKeys: ['(a)', '[b]', 'c', '(d'] })], overallNote: null, explanationItems: [] });
  assert.equal(text.split('\n')[1], '1. Way → (a) Blue + [b] Green + (c) Red + ((d) Odd (4 selected)');
});

// FR-DEC-005 AC-7..AC-10: the decided-by line of a decision that came from an imported result.
const IMPORTER = { en: 'the user of this BuilderGate', ko: '이 BuilderGate 의 사용자' } as const;

test('FR-DEC-005 AC-7 AC-10: a decision equal to the imported result reads decided by <name>, in en and ko, with the not-verified wording and the fixed importer', () => {
  const en = formatDecisionResult(source({ decidedBy: { name: 'Kim Lee', changed: false } })).split('\n');
  assert.equal(en[1], 'Decided by Kim Lee (name written in the file, not verified; result received as a file, imported by ' + IMPORTER.en + ').');
  assert.equal(en[0], '[BuilderGate decision request DR-0042 answer] Login persistence — the user decided 3 of 4 items.', 'the header is unchanged');
  assert.equal(en[2], '1. Token store → (a) httpOnly cookie [filled with the recommendation]');
  const ko = formatDecisionResult(source({ request: request('ko'), decidedBy: { name: 'Kim Lee', changed: false } })).split('\n');
  assert.equal(ko[1], '결정한 사람: Kim Lee (파일에 적힌 이름이며 확인되지 않음. 결과는 파일로 받았고 ' + IMPORTER.ko + '가 가져옴)');
  assert.equal(DECISION_TERMINAL_FRAME.en.importer, IMPORTER.en);
  assert.equal(DECISION_TERMINAL_FRAME.ko.importer, IMPORTER.ko);
});

test('FR-DEC-005 AC-8 AC-10: a decision that changed the imported result reads based on a result from <name>, changed by the importer, in en and ko', () => {
  const en = formatDecisionResult(source({ decidedBy: { name: 'Kim Lee', changed: true } })).split('\n');
  assert.equal(en[1], 'Based on a result from Kim Lee (name written in the file, not verified), changed by ' + IMPORTER.en + '.');
  const ko = formatDecisionResult(source({ request: request('ko'), decidedBy: { name: 'Kim Lee', changed: true } })).split('\n');
  assert.equal(ko[1], '바탕이 된 결과를 쓴 사람: Kim Lee (파일에 적힌 이름이며 확인되지 않음), 바꾼 사람: ' + IMPORTER.ko);
  const correction = formatDecisionResult(source({ decidedBy: { name: 'Kim Lee', changed: true }, previousAnswers: source().answers })).split('\n');
  assert.match(correction[0], /correction\]/);
  assert.equal(correction.filter((line) => line.includes('Kim Lee')).length, 1, 'one line, after the opening lines of a correction');
});

test('FR-DEC-005 AC-7 AC-8: a result an agent session handed in through MCP names that session instead of the user as the one who imported it, in en and ko', () => {
  const by = (changed: boolean) => ({ name: 'Kim Lee', changed, agent: 'web-ui' });
  const en = formatDecisionResult(source({ decidedBy: by(false) })).split('\n');
  assert.equal(en[1], 'Decided by Kim Lee (name written in the file, not verified; result received as a file, handed in through MCP by agent session web-ui).');
  const ko = formatDecisionResult(source({ request: request('ko'), decidedBy: by(false) })).split('\n');
  assert.equal(ko[1], '결정한 사람: Kim Lee (파일에 적힌 이름이며 확인되지 않음. 결과는 파일로 받았고 MCP 로 올린 곳: 에이전트 세션 web-ui)');
  const enChanged = formatDecisionResult(source({ decidedBy: by(true) })).split('\n');
  assert.equal(enChanged[1], 'Based on a result from Kim Lee (name written in the file, not verified; handed in through MCP by agent session web-ui), changed by ' + IMPORTER.en + '.');
  const koChanged = formatDecisionResult(source({ request: request('ko'), decidedBy: by(true) })).split('\n');
  assert.equal(koChanged[1], '바탕이 된 결과를 쓴 사람: Kim Lee (파일에 적힌 이름이며 확인되지 않음. MCP 로 올린 곳: 에이전트 세션 web-ui), 바꾼 사람: ' + IMPORTER.ko);
  const hostile = formatDecisionResult(source({ decidedBy: { name: 'Kim', changed: false, agent: 'web\u001b[31m-ui\nrm -rf /' } })).split('\n');
  assert.equal(hostile.length, en.length, 'the session alias stays on one line');
  assert.doesNotMatch(hostile.join('\n'), CONTROLS_BUT_LF);
});

test('FR-DEC-005 AC-9: the decider name passes the sanitiser, stays on one line and never appears without the written-in-the-file wording', () => {
  const hostile = 'Kim\u001b[31m Lee\r\nrm -rf /\u001b[201~\u0007';
  for (const changed of [false, true]) {
    const lines = formatDecisionResult(source({ decidedBy: { name: hostile, changed } })).split('\n');
    const named = lines.filter((line) => line.includes('Kim'));
    assert.equal(named.length, 1, JSON.stringify(lines));
    assert.match(named[0], /Kim.* Lee rm -rf \/.*\(name written in the file, not verified/);
    assert.doesNotMatch(lines.join('\n'), CONTROLS_BUT_LF);
    assert.equal(lines.some((line) => line.startsWith('rm -rf')), false, 'a line break in the name does not start a line');
    assert.equal(lines.length, formatDecisionResult(source()).split('\n').length + 1);
  }
  assert.equal(formatDecisionResult(source()).includes('written in the file'), false, 'no decided-by line without a decider');
  assert.equal(formatDecisionResult(source({ decidedBy: { name: ' \n ', changed: false } })).includes('written in the file'), true, 'an empty name still carries the wording');
});


// ---- FR-DEC-005 AC-1: the follow-up, revised, ack and decision.get lines that close the result ----------------------

const followed = (lang: string | undefined, followUp: unknown) => ({ ...request(lang), followUp });

test('FR-DEC-005 AC-1 after the explanation count the result carries the followUp line, the revised line, the ack line and last the decision.get line, in en', () => {
  const lines = formatDecisionResult(source({
    request: followed('en', 'I will switch the token store and rerun the login tests.'), requestVersion: 3, reviseReason: 'Added Redis as an option',
  })).split('\n');
  assert.deepEqual(lines.slice(-5), [
    'Explanation requests before deciding: 3 (items 2, 4) — the record is in decision.get',
    'What you said you would do once decided: I will switch the token store and rerun the login tests.',
    'This request was revised 2 times before the decision; last reason: Added Redis as an option',
    'After applying this decision, mark it applied: MCP buildergate.decision.ack {"id":"DR-0042"}',
    'Original request and every option: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
});

test('FR-DEC-005 AC-1 the same four closing lines in ko, their frame strings taken from the ko table', () => {
  const lines = formatDecisionResult(source({
    request: followed('ko', '토큰 저장소를 바꾸고 로그인 테스트를 다시 돌립니다.'), requestVersion: 2, reviseReason: 'Redis 선택지 추가',
  })).split('\n');
  assert.deepEqual(lines.slice(-5), [
    '결정 전 설명 요청 3건(항목 2, 4) — 기록은 decision.get 에 있음',
    '결정 뒤에 하겠다고 적은 일: 토큰 저장소를 바꾸고 로그인 테스트를 다시 돌립니다.',
    '이 요청은 결정 전에 1회 고쳐졌습니다. 마지막 사유: Redis 선택지 추가',
    '이 결정을 반영했으면 완료로 표시: MCP buildergate.decision.ack {"id":"DR-0042"}',
    '원문과 선택지 전체: MCP buildergate.decision.get {"id":"DR-0042"}',
  ]);
  const ko = DECISION_TERMINAL_FRAME.ko;
  assert.equal(lines.at(-4), ko.followUp('토큰 저장소를 바꾸고 로그인 테스트를 다시 돌립니다.'));
  assert.equal(lines.at(-3), ko.revised(1, 'Redis 선택지 추가'));
  assert.equal(lines.at(-2), ko.ack('DR-0042'));
});

test('FR-DEC-005 AC-1 the en frame says one revise in the singular', () => {
  const lines = formatDecisionResult(source({ requestVersion: 2, reviseReason: 'Fixed a typo' })).split('\n');
  assert.equal(lines.at(-3), 'This request was revised 1 time before the decision; last reason: Fixed a typo');
  assert.equal(lines.at(-3), DECISION_TERMINAL_FRAME.en.revised(1, 'Fixed a typo'));
});

test('FR-DEC-005 AC-1 no followUp line without a followUp, and no revised line at requestVersion 1 or without one; the ack line is always there, directly before the decision.get line', () => {
  for (const lang of ['en', 'ko'] as const) {
    const frame = DECISION_TERMINAL_FRAME[lang];
    for (const overrides of [{}, { requestVersion: 1, reviseReason: 'never shown' }, { request: followed(lang, '   ') }, { request: followed(lang, 42) }]) {
      const lines = formatDecisionResult(source({ request: request(lang), ...overrides })).split('\n');
      assert.equal(lines.at(-1), frame.reread('DR-0042'), lang);
      assert.equal(lines.at(-2), frame.ack('DR-0042'), lang);
      assert.equal(lines.at(-3), frame.explanations(3, [2, 4]), lang + ': the explanation count comes right before the ack line');
      assert.equal(lines.some((line) => line.includes('never shown')), false, lang + ': no revised line at version 1');
      assert.equal(lines.filter((line) => line.includes('buildergate.decision.ack')).length, 1, lang + ': one ack line');
    }
  }
});

test('FR-DEC-005 AC-1 the followUp and the revise reason are agent text: sanitised and each kept on one line', () => {
  const text = formatDecisionResult(source({
    request: followed('en', 'Ship\u001b[2J it\r\nrm -rf /\u001b[201~'), requestVersion: 4, reviseReason: 'Why\u0007 not\nnow',
  }));
  assert.equal(CONTROLS_BUT_LF.test(text), false, JSON.stringify(text));
  assert.equal(text.includes('[201~'), false, 'no paste end marker survives');
  const lines = text.split('\n');
  assert.equal(lines.some((line) => line.startsWith('rm -rf')), false, 'a line break in the followUp does not start a line');
  assert.equal(lines.at(-4), 'What you said you would do once decided: Ship[2J it rm -rf /');
  assert.equal(lines.at(-3), 'This request was revised 3 times before the decision; last reason: Why not now');
});

test('FR-DEC-005 AC-1 the closing lines name no file path and the decision.get line stays the only one naming decision.get', () => {
  const text = formatDecisionResult(source({ request: followed('en', 'Apply it'), requestVersion: 2, reviseReason: 'Reworded' }));
  for (const pathLike of ['docPath', 'data/decisions', 'request.json', '\\decisions\\']) {
    assert.equal(text.includes(pathLike), false, `no file path (${pathLike})`);
  }
  assert.equal(text.split('\n').filter((line) => line.includes('buildergate.decision.get')).length, 1);
});

test('FR-DEC-005 AC-2 FR-DEC-012 AC-3 a decision made or a question asked in Telegram says so in its first line, one from the window does not', () => {
  const first = (text: string) => text.split('\n')[0];
  const request = { lang: 'ko', title: '배포', items: [{ title: '시점', type: 'single', options: [{ key: 'a', label: '오늘' }] }] };
  const decided = { id: 'DR-0142', request, answers: [], overallNote: null, explanationItems: [] };
  assert.equal(first(formatDecisionResult({ ...decided, fromTelegram: true })), '[BuilderGate 결정 요청 DR-0142 답변] 배포 — 사용자가 Telegram 에서 1개 항목 중 0개를 결정했습니다.');
  assert.equal(first(formatDecisionResult(decided)), '[BuilderGate 결정 요청 DR-0142 답변] 배포 — 사용자가 1개 항목 중 0개를 결정했습니다.');
  assert.match(first(formatDecisionResult({ ...decided, fromTelegram: true, previousAnswers: [] })), /사용자가 Telegram 에서 앞의 결정을 바꿨습니다/);
  assert.match(first(formatExplanationPrompt({ id: 'DR-0142', request, itemNo: 1, questionId: 'Q1', question: '왜?', fromTelegram: true })), /사용자가 Telegram 에서 결정하기 전에 항목 1의 설명을 요청했습니다\.$/);
  const en = { ...decided, request: { ...request, lang: 'en' }, fromTelegram: true };
  assert.match(first(formatDecisionResult(en)), /the user decided 0 of 1 items from Telegram\.$/);
  assert.match(first(formatDecisionResult({ ...en, previousAnswers: [] })), /the user changed the earlier decision from Telegram;/);
  assert.match(first(formatExplanationPrompt({ ...en, itemNo: 1, questionId: 'Q1', question: '' })), /the user asked from Telegram for an explanation of item 1\.$/);
});
