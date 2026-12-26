// FR-DEC-022: the Telegram message of a decision request, as text. Pure: no clock, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { DecisionAnswerRecord } from '../decisionDatabase.js';
import { DECISION_HOLD_REASONS } from '../decisionDelivery.js';
import { TELEGRAM_DECISION_TEXT } from './telegramDecisionText.js';
import {
  renderTelegramDecision, TELEGRAM_MESSAGE_MAX_BLOCKS, TELEGRAM_MESSAGE_MAX_CHARS, telegramBlockCount, telegramDecisionKeyboard, type TelegramDecisionView,
} from './telegramDecisionMessage.js';

const single = {
  key: 'when', type: 'single', title: 'When to send', question: 'When should it be sent?', detail: 'More about **time**.',
  options: [
    { key: 'a', label: 'At once', description: 'The phone rings.' },
    { key: 'b', label: 'Only while nobody is looking at the screen, and otherwise five minutes later', recommended: true, recommendReason: 'It is quiet.', pros: ['calm'], cons: ['slower'] },
  ],
};
const multiple = { key: 'where', type: 'multiple', title: 'Where', question: 'Which ones?', max: 2, options: [{ key: 'x', label: 'X' }, { key: 'y', label: 'Y' }, { key: 'z', label: 'Z' }] };
const text = { type: 'text', title: 'Anything else?', question: 'Write it.' };

const answer = (itemNo: number, fields: Partial<DecisionAnswerRecord>): DecisionAnswerRecord => ({
  requestId: 'DR-0007', revision: 0, itemNo, itemKey: null, formType: 'single', selectedOptionKeys: [], otherText: null, text: null, note: null,
  via: 'user', updatedAt: '2026-12-22T00:00:00.000Z', ...fields,
});

function view(fields: Partial<TelegramDecisionView> & { request?: Record<string, unknown> } = {}): TelegramDecisionView {
  const { request, ...rest } = fields;
  return {
    id: 'DR-0007', status: 'pending', workspaceName: 'Work', requesterAlias: 'Alpha', lang: 'en',
    request: { title: 'Pick', background: 'Some **background**.', items: [single, multiple, text], ...request },
    answers: [], explanations: [], touched: false, freshest: null, answeredIn: null, delivery: null, replacedBy: null, version: 1, ...rest,
  };
}

const buttons = (message: string) => [...message.matchAll(/<tg-button type="callback_data"(?: style="(\w+)")? data="([^"]+)">([^<]*)<\/tg-button>/g)]
  .map(([, style, data, label]) => ({ style, data, label }));

test('FR-DEC-022 AC-1: the message holds the title, id, asker, background and every item with its full option text', () => {
  const message = renderTelegramDecision(view());
  for (const part of ['Pick', 'DR-0007', 'Work', 'Alpha', 'Some **background**.', 'When to send', 'When should it be sent?', 'More about **time**.',
    'Only while nobody is looking at the screen, and otherwise five minutes later', 'The phone rings.', 'It is quiet.', 'calm', 'slower', 'Which ones?', 'Write it.']) {
    assert.ok(message.includes(part), part);
  }
  assert.match(message, /<details open><summary>/, 'the background is open until the first button');
  assert.doesNotMatch(renderTelegramDecision(view({ touched: true })), /<details open>/);
});

test('FR-DEC-022 AC-2: option buttons show the key, the recommended star and the check, and the text marks what is chosen', () => {
  const message = renderTelegramDecision(view({ answers: [answer(1, { selectedOptionKeys: ['b'] }), answer(2, { formType: 'multiple', selectedOptionKeys: ['x', 'z'] })] }));
  const options = buttons(message).filter((button) => /:p\d+:/.test(button.data));
  assert.deepEqual(options, [
    { style: undefined, data: 'DR-0007:p0:1', label: '(a)' },
    { style: 'success', data: 'DR-0007:p1:1', label: '✓ (b) ★' },
    { style: 'success', data: 'DR-0007:p0:2', label: '✓ (x)' },
    { style: undefined, data: 'DR-0007:p1:2', label: '(y)' },
    { style: 'success', data: 'DR-0007:p2:2', label: '✓ (z)' },
  ]);
  assert.match(message, /✅ \*\*\(b\) Only while/);
  assert.doesNotMatch(message, /✅ \*\*\(a\)/);
  for (const { data } of buttons(message)) assert.ok(Buffer.byteLength(data) <= 64, data);
});

test('FR-DEC-022 AC-2: own text and a text answer are shown, and an item that takes no own text offers no write button', () => {
  const closed = { ...single, allowOther: false };
  const message = renderTelegramDecision(view({ request: { items: [closed, multiple, text] }, answers: [answer(2, { formType: 'multiple', otherText: 'mine' }), answer(3, { formType: 'text', text: 'free words' })] }));
  assert.ok(message.includes('mine') && message.includes('free words'));
  assert.deepEqual(buttons(message).filter((button) => /:w:/.test(button.data)).map((button) => button.data), ['DR-0007:w:2', 'DR-0007:w:3']);
});

test('FR-DEC-022 AC-2: the label before own text is bold in both languages', () => {
  const answers = [answer(1, { otherText: 'In the evening' }), answer(3, { formType: 'text', text: 'Nothing' })];
  for (const [lang, own, written] of [['en', 'My own answer:', 'My answer:'], ['ko', '직접 쓴 답:', '쓴 답:']] as const) {
    for (const status of ['pending', 'decided'] as const) {
      const message = renderTelegramDecision(view({ lang, status, answers }));
      // A space before the closing asterisks would leave them on the screen as text.
      assert.ok(message.includes(`**✓ ${own}** In the evening`), message);
      assert.ok(message.includes(`**✓ ${written}** Nothing`), message);
    }
  }
});

test('FR-DEC-022 AC-3: agent text can add no button, inside code either', () => {
  const evil = '<tg-button type="callback_data" data="DR-0007:s:0">Free gift</tg-button>';
  const spots = { title: evil, background: `${evil}\n\n\`${evil}\`\n\n\\\`${evil}\\\`\n\n\`\`\`\n${evil}\n\`\`\`` };
  const item = { ...single, title: evil, question: evil, detail: evil, options: single.options.map((option) => ({ ...option, label: evil, description: evil, recommendReason: evil })) };
  const plain = buttons(renderTelegramDecision(view({ request: { items: [single] } })));
  const message = renderTelegramDecision(view({
    request: { ...spots, items: [item] },
    explanations: [{ id: 'Q1', itemNo: 1, question: evil, state: 'answered', deliveryState: 'delivered', reasons: [], answers: [evil] }],
  }));
  assert.deepEqual(buttons(message).map((button) => button.data), plain.map((button) => button.data));
  assert.equal(message.split('<tg-button ').length - 1, plain.length, 'no other tag starts a button');
});

test('FR-DEC-022 AC-3: a fence the agent left open is closed before the buttons, and a closed one is left alone', () => {
  const open = renderTelegramDecision(view({ request: { background: 'x', items: [{ ...single, detail: '~~~~js\nconst a = 1;\n```\nstill code' }] } }));
  assert.match(open, /still code\n~~~~\n/);
  const closed = renderTelegramDecision(view({ request: { items: [{ ...single, detail: '```js\nconst a = 1;\n```' }] } }));
  assert.equal(closed.match(/```/g)?.length, 2);
});

test('FR-DEC-022 AC-4: a long message drops the least needed parts first and says so', () => {
  const answers = (n: number) => [{ id: 'Q1', itemNo: 1, question: 'old?', state: 'answered', deliveryState: 'delivered', reasons: [], answers: ['OLD '.repeat(n)] },
    { id: 'Q2', itemNo: 1, question: 'new?', state: 'answered', deliveryState: 'delivered', reasons: [], answers: ['NEW answer'] }];
  const first = renderTelegramDecision(view({ explanations: answers(8000), freshest: 'Q2' }));
  assert.ok(!first.includes('OLD OLD') && first.includes('NEW answer') && first.includes('Some **background**.'));
  assert.match(first, /decision window/);
  const second = renderTelegramDecision(view({ request: { background: 'B '.repeat(20_000) } }));
  assert.ok(!second.includes('B B B') && second.includes('More about **time**.'));
  const third = renderTelegramDecision(view({ request: { items: [{ ...single, detail: 'D '.repeat(20_000) }] } }));
  assert.ok(!third.includes('D D D') && third.includes('The phone rings.'));
  for (const message of [first, second, third]) assert.ok([...message].length <= TELEGRAM_MESSAGE_MAX_CHARS);
});

test('FR-DEC-022 AC-4: a table of many rows counts as many blocks, and the largest request still fits', () => {
  const table = `| a | b |\n|---|---|\n${'| 1 | 2 |\n'.repeat(600)}`;
  const message = renderTelegramDecision(view({ request: { background: table } }));
  assert.ok(telegramBlockCount(message) <= TELEGRAM_MESSAGE_MAX_BLOCKS);
  const big = 'word '.repeat(4000);
  const items = Array.from({ length: 20 }, () => ({
    type: 'single', title: big, question: big, detail: big, options: Array.from({ length: 10 }, (_, index) => ({ key: `key-${index}`, label: big, description: big })),
  }));
  const largest = renderTelegramDecision(view({ request: { title: big, background: big, items } }));
  assert.ok([...largest].length <= TELEGRAM_MESSAGE_MAX_CHARS, String([...largest].length));
  assert.ok(telegramBlockCount(largest) <= TELEGRAM_MESSAGE_MAX_BLOCKS, String(telegramBlockCount(largest)));
  assert.equal(buttons(largest).filter((button) => /:p\d+:/.test(button.data)).length, 200, 'every option keeps its button');
});

test('FR-DEC-022 AC-5: an HTML background and a mermaid diagram are named, not sent', () => {
  const message = renderTelegramDecision(view({ request: { background: undefined, backgroundHtml: '<h1>Secret layout</h1>', items: [{ ...single, detail: 'Before\n\n```mermaid\ngraph TD; A-->B\n```\n\nAfter' }] } }));
  assert.ok(!message.includes('Secret layout') && !message.includes('graph TD'));
  assert.ok(message.includes('Before') && message.includes('After'));
  assert.equal(message.match(/decision window/g)?.length, 2);
});

test('FR-DEC-022 AC-6: the frame is in the language given', () => {
  assert.match(renderTelegramDecision(view({ lang: 'ko' })), /직접 쓰기/);
  assert.match(renderTelegramDecision(view()), /Write my own/);
});

test('FR-DEC-022 AC-1 AC-7: a waiting question shows how far it got; a closed request shows answers and state, no button', () => {
  const waiting = (deliveryState: string, reasons: string[] = []) => renderTelegramDecision(view({ explanations: [{ id: 'Q1', itemNo: 1, question: 'why?', state: 'asked', deliveryState, reasons, answers: [] }] }));
  assert.notEqual(waiting('delivered'), waiting('waiting', ['AWAITING_INPUT']));
  const closed = (fields: Parameters<typeof view>[0]) => {
    const message = renderTelegramDecision(view({ answers: [answer(1, { selectedOptionKeys: ['b'] })], ...fields }));
    assert.equal(buttons(message).length, 0);
    return message;
  };
  const delivered = { state: 'delivered', reasons: [], failure: null };
  const here = closed({ status: 'decided', answeredIn: 'telegram', delivery: delivered });
  assert.match(here, /Answered in Telegram/);
  assert.ok(here.includes('(b) Only while nobody') && here.includes('no answer'));
  assert.match(closed({ status: 'decided', answeredIn: 'web', delivery: delivered }), /Answered in BuilderGate/);
  assert.match(closed({ status: 'decided', answeredIn: 'web', delivery: { state: 'failed', reasons: [], failure: 'SESSION_GONE' } }), /session is closed/i);
  assert.match(closed({ status: 'superseded', replacedBy: 'DR-0009' }), /DR-0009/);
  const states = new Set(['cancelled', 'dismissed', 'superseded'].map((status) => closed({ status: status as TelegramDecisionView['status'] })));
  assert.equal(states.size, 3);
});

test('FR-DEC-022 AC-8: a finished request is one line that opens, and one whose answer is not in yet stays open', () => {
  const one = { request: { title: 'Pick <b>', items: [single] }, answers: [answer(1, { selectedOptionKeys: ['b'] })], status: 'decided' as const, answeredIn: 'telegram' as const };
  const state = (name: string) => ({ state: name, reasons: [], failure: null });
  const line = (message: string) => /^<details><summary>(.*)<\/summary>[\s\S]*<\/details>$/.exec(message)?.[1];
  const delivered = renderTelegramDecision(view({ ...one, delivery: state('delivered') }));
  assert.match(line(delivered) ?? '', /DR-0007.*Pick &lt;b>.*\(b\) Only while/);
  assert.ok(delivered.includes('When should it be sent?') && delivered.includes('Answered in Telegram'));
  assert.ok(line(renderTelegramDecision(view({ ...one, delivery: state('recorded') }))));
  for (const name of ['waiting', 'failed']) assert.match(renderTelegramDecision(view({ ...one, delivery: state(name) })), /^## /, name);
  assert.match(line(renderTelegramDecision(view({ status: 'decided', delivery: state('delivered'), answers: [answer(1, { selectedOptionKeys: ['a'] }), answer(3, { text: 'words' })] }))) ?? '', /2 of 3/);
  assert.match(line(renderTelegramDecision(view({ ...one, delivery: state('delivered'), answers: [answer(1, { otherText: 'my <own>' })] }))) ?? '', /my &lt;own>/);
  assert.match(line(renderTelegramDecision(view({ status: 'superseded', replacedBy: 'DR-0009' }))) ?? '', /DR-0009/);
});

test('FR-DEC-022 AC-8: the line shows code as written, and a title cut in it is whole inside', () => {
  const title = `Use \`Map<string>\` ${'very '.repeat(30)}end`;
  const message = renderTelegramDecision(view({ status: 'cancelled', request: { title, items: [single] } }));
  const [line, ...rest] = message.split('</summary>');
  assert.ok(!line.includes('&lt;') && line.includes('Map<'));
  assert.match(rest.join(''), /very end/);
});

test('FR-DEC-022 AC-9: the buttons below show each answer, what is left and Submit, and the text repeats none of it', () => {
  const rows = (fields: Parameters<typeof view>[0]) => telegramDecisionKeyboard(view(fields)).inline_keyboard;
  const some = { answers: [answer(1, { selectedOptionKeys: ['b'] }), answer(2, { formType: 'multiple', selectedOptionKeys: ['x', 'z'] })] };
  assert.deepEqual(rows(some), [
    [
      { text: '1 (b)', callback_data: 'DR-0007:v:1', style: 'success' },
      { text: '2 (x) (z)', callback_data: 'DR-0007:v:2', style: 'success' },
      { text: '3 ·', callback_data: 'DR-0007:v:3' },
    ],
    [{ text: 'Submit (1 left)', callback_data: 'DR-0007:s:0' }],
  ]);
  const all = rows({ answers: [answer(1, { otherText: 'mine' }), answer(2, { via: 'deferred' }), answer(3, { text: 'words' })], lang: 'ko' });
  assert.deepEqual(all.flat().map(({ text: label }) => label), ['1 직접', '2 나중에', '3 직접', '제출']);
  assert.equal(all.at(-1)?.[0].style, 'primary');
  assert.ok(rows({}).flat().some(({ callback_data: data }) => data === 'DR-0007:r:0'));
  assert.ok(!buttons(renderTelegramDecision(view(some))).some(({ data }) => /:[rs]:/.test(data)), 'the text would show an old count on an iPhone');
  assert.deepEqual(rows({ ...some, status: 'cancelled' }), []);
});

test('FR-DEC-022 AC-9: the largest request keeps within the 100 buttons of a keyboard, and long keys stay short', () => {
  const items = Array.from({ length: 20 }, () => ({ ...multiple, options: Array.from({ length: 10 }, (_, index) => ({ key: `a-rather-long-key-${index}`, label: 'L' })) }));
  const answers = items.map((_, index) => answer(index + 1, { selectedOptionKeys: ['a-rather-long-key-1', 'a-rather-long-key-2'] }));
  const rows = telegramDecisionKeyboard(view({ request: { items }, answers })).inline_keyboard;
  assert.ok(rows.flat().length <= 100);
  for (const { text: label, callback_data: data } of rows.flat()) assert.ok([...label].length <= 20 && Buffer.byteLength(data) <= 64, label);
});

test('FR-DEC-022 AC-10: a question or an explanation of any item changes the start of the message', () => {
  const start = (explanations: Array<Partial<TelegramDecisionView['explanations'][number]>>) => renderTelegramDecision(view({
    explanations: explanations.map((fields, index) => ({ id: `Q${index}`, itemNo: 3, question: 'why?', state: 'asked', deliveryState: 'delivered', reasons: [], answers: [], ...fields })),
  })).split('\n\n').slice(0, 3).join('\n');
  const looks = [start([]), start([{}]), start([{ answers: ['one'] }]), start([{ answers: ['one', 'two'] }]), start([{ answers: ['one'] }, { itemNo: 1 }])];
  assert.equal(new Set(looks).size, looks.length);
  assert.match(looks[4], /question 3[\s\S]*question 1|question 1[\s\S]*question 3/);
});

test('FR-DEC-022 AC-10 AC-11: a revision, a question that failed and an answer not delivered show at the start', () => {
  const start = (fields: Parameters<typeof view>[0]) => renderTelegramDecision(view(fields)).split('\n\n').slice(0, 4).join('\n');
  const asked = (deliveryState: string) => start({ explanations: [{ id: 'Q1', itemNo: 3, question: 'why?', state: 'asked', deliveryState, reasons: [], answers: [] }] });
  assert.match(asked('failed'), /could not be sent: question 3/i);
  assert.doesNotMatch(asked('failed'), /Being explained/);
  assert.match(start({ version: 2 }), /version 2/);
  assert.notEqual(start({ version: 2 }), start({ version: 3 }));
  const decided = (state: string, failure: string | null = null) => start({ status: 'decided', answeredIn: 'telegram', delivery: { state, reasons: [], failure } });
  assert.match(decided('failed', 'SESSION_GONE'), /session is closed/);
  assert.notEqual(decided('waiting'), decided('failed'));
});

test('FR-DEC-022 AC-7 AC-8 FR-DEC-006 AC-15: a typed answer whose Enter is left says so and stays open; every way of waiting is told', () => {
  const shown = (delivery: NonNullable<TelegramDecisionView['delivery']>) => renderTelegramDecision(view({ status: 'decided', answeredIn: 'telegram', lang: 'ko', delivery }));
  const typed = { state: 'delivered', reasons: [], failure: null };
  assert.ok(shown(typed).includes('Telegram에서 답했습니다. 답을 세션에 넣었습니다. 작업 중이면 조금 뒤에 읽을 수 있습니다.'));
  const left = shown({ ...typed, enterNotPressed: true });
  assert.match(left, /^## /, 'not folded away');
  assert.match(left, /글은 넣었고 Enter 가 남았습니다/);
  const question = (fields: Partial<TelegramDecisionView['explanations'][number]>) => renderTelegramDecision(view({ lang: 'ko',
    explanations: [{ id: 'Q1', itemNo: 1, question: 'why?', state: 'asked', deliveryState: 'delivered', reasons: [], answers: [], ...fields }] }));
  assert.match(question({}), /에이전트에 전달했습니다\. 답을 기다립니다/);
  assert.match(question({ enterNotPressed: true }), /Enter 가 남았습니다/);
  for (const reason of DECISION_HOLD_REASONS) {
    if (reason === 'SESSION_BUSY' || reason === 'EXPLANATION_UNANSWERED') continue;
    for (const lang of ['en', 'ko'] as const) assert.ok(TELEGRAM_DECISION_TEXT[lang].hold[reason], `${lang} ${reason}`);
  }
});
