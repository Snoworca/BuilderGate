// FR-DEC-022: a decision request as one Telegram rich message (Bot API 10.1 markdown with details and button rows).
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { DecisionAnswerRecord, DecisionStatus } from '../decisionDatabase.js';
import { isFilledText, optionKeyMark, textOf } from '../decisionRequestText.js';
import type { DecisionTerminalLang } from '../decisionTerminalText.js';
import { TELEGRAM_DECISION_TEXT, type TelegramDecisionText } from './telegramDecisionText.js';

// @req FR-DEC-022 AC-4
/** Below the limits of Telegram (32,768 characters, 500 blocks), which counts blocks its own way. */
export const TELEGRAM_MESSAGE_MAX_CHARS = 30_000;
export const TELEGRAM_MESSAGE_MAX_BLOCKS = 450;

export type TelegramAnswer = Pick<DecisionAnswerRecord, 'itemNo' | 'selectedOptionKeys' | 'otherText' | 'text' | 'via'>;

export interface TelegramExplanation {
  id: string;
  itemNo: number;
  question: string;
  state: string;
  deliveryState: string;
  enterNotPressed?: boolean;
  reasons: readonly string[];
  answers: readonly string[];
}

export interface TelegramDecisionView {
  id: string;
  status: DecisionStatus;
  request: unknown;
  workspaceName: string | null;
  requesterAlias: string;
  lang: DecisionTerminalLang;
  /** The draft while pending, the decided answers afterwards. */
  answers: readonly TelegramAnswer[];
  explanations: readonly TelegramExplanation[];
  /** Whether a button was pressed; the background is open until then. */
  touched: boolean;
  /** The question whose explanation came last, shown open. */
  freshest: string | null;
  answeredIn: 'telegram' | 'web' | null;
  delivery: { state: string; reasons: readonly string[]; failure: string | null; enterNotPressed?: boolean } | null;
  replacedBy: string | null;
  /** The requestVersion shown; an agent may revise a pending request. */
  version: number;
}

export interface TelegramItem {
  key: string | null;
  type: string;
  title: string;
  question: string;
  detail: string;
  min: number;
  max: number | null;
  allowOther: boolean;
  options: Array<{ key: string; label: string; description: string; pros: string[]; cons: string[]; recommended: boolean; recommendReason: string }>;
}

type Rec = Record<string, unknown>;
const recordsOf = (value: unknown): Rec[] => (Array.isArray(value) ? value.filter((entry): entry is Rec => typeof entry === 'object' && entry !== null) : []);
const textsOf = (value: unknown): string[] => (Array.isArray(value) ? value : [value]).map(textOf).filter(isFilledText);
const wholeOr = <T>(value: unknown, otherwise: T): number | T => (Number.isInteger(value) && (value as number) >= 1 ? (value as number) : otherwise);

/** The items of a stored request with every field the message and the buttons read. */
export function telegramItems(request: unknown): TelegramItem[] {
  return recordsOf((request as Rec | null)?.items).map((item) => ({
    key: typeof item.key === 'string' ? item.key : null,
    type: textOf(item.type),
    title: textOf(item.title),
    question: textOf(item.question),
    detail: textOf(item.detail),
    min: wholeOr(item.min, 1),
    max: wholeOr(item.max, null),
    allowOther: item.allowOther !== false,
    options: recordsOf(item.options).map((option) => ({
      key: textOf(option.key),
      label: textOf(option.label),
      description: textOf(option.description),
      pros: textsOf(option.pros),
      cons: textsOf(option.cons),
      recommended: option.recommended === true,
      recommendReason: textOf(option.recommendReason),
    })),
  }));
}

// @req FR-DEC-022 AC-3
/** An invisible word joiner after "<" keeps a tag from being one where an entity would show as written: inside code. */
const NO_TAG = '<\u2060';
const TAG_START = /<(?=[a-z/!?])/gi;
const INLINE_CODE = /(`[^`\n]*`)/;

const html = (text: string): string => text.replace(/\s+/g, ' ').trim().replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Agent text that shares a line with other text. */
const inline = (text: string): string => text.replace(/\s+/g, ' ').trim().split(INLINE_CODE)
  .map((part, index) => (index % 2 ? part.replace(TAG_START, NO_TAG) : part.replace(/</g, '&lt;'))).join('');

interface Span { start: number; end: number; mermaid: boolean }

function codeSpans(node: { type: string; lang?: string | null; position?: { start: { offset?: number }; end: { offset?: number } }; children?: unknown[] }, spans: Span[]): void {
  if (node.type === 'code' || node.type === 'inlineCode') {
    spans.push({ start: node.position?.start.offset ?? 0, end: node.position?.end.offset ?? 0, mermaid: node.type === 'code' && node.lang?.toLowerCase() === 'mermaid' });
    return;
  }
  for (const child of node.children ?? []) codeSpans(child as Parameters<typeof codeSpans>[0], spans);
}

/** What closes the code block a text leaves open at its end, or nothing. */
function openFence(block: string): string {
  const fence = /^(`{3,}|~{3,})/.exec(block)?.[1];
  if (!fence) return '';
  const last = block.includes('\n') ? block.slice(block.lastIndexOf('\n') + 1).trim() : '';
  const closed = last.length >= fence.length && [...last].every((character) => character === fence[0]);
  return closed ? '' : `\n${fence}`;
}

// @req FR-DEC-022 AC-3 AC-5
/** Agent markdown as blocks of its own; the last texts are kept, since every button press renders the same ones again. */
function blocks(source: string, text: TelegramDecisionText): string {
  const known = rendered.get(text)?.get(source);
  if (known !== undefined) return known;
  const result = renderBlocks(source, text);
  const kept = rendered.get(text) ?? new Map<string, string>();
  if (kept.size >= RENDERED_TEXTS_KEPT) kept.clear();
  rendered.set(text, kept.set(source, result));
  return result;
}

const RENDERED_TEXTS_KEPT = 300;
const rendered = new Map<TelegramDecisionText, Map<string, string>>();

/** The tags are defused before parsing, so the code found is the code Telegram finds. */
function renderBlocks(source: string, text: TelegramDecisionText): string {
  const markdown = source.replace(/\r\n?/g, '\n').trim().replace(TAG_START, NO_TAG);
  if (!markdown) return '';
  const tree = fromMarkdown(markdown);
  const spans: Span[] = [];
  codeSpans(tree, spans);
  const prose = (part: string) => part.replaceAll(NO_TAG, '&lt;').replace(/^(#{1,4}) /gm, (_, marks: string) => `${'#'.repeat(marks.length + 2)} `);
  let out = '';
  let at = 0;
  for (const span of spans) {
    out += prose(markdown.slice(at, span.start)) + (span.mermaid ? `*${text.seeWindowMermaid}*` : markdown.slice(span.start, span.end));
    at = span.end;
  }
  out += prose(markdown.slice(at));
  const last = tree.children.at(-1);
  if (last?.type !== 'code' || spans.at(-1)?.mermaid) return out;
  return out + openFence(markdown.slice(last.position?.start.offset ?? 0));
}

const button = (data: string, label: string, style = ''): string =>
  `<tg-button type="callback_data"${style ? ` style="${style}"` : ''} data="${data}">${html(label)}</tg-button>`;
// @req FR-DEC-024 AC-13
/** Names the version from the second on, since a phone may still show a button of the one before. */
const buttonData = ({ id, version }: TelegramDecisionView, action: string, no: number): string => `${id}:${action}:${no}${version > 1 ? `:${version}` : ''}`;
const row = (...buttons: string[]): string => `<tg-button-row>${buttons.join('')}</tg-button-row>`;
const rowsOf = (buttons: readonly string[], perRow: number): string[] =>
  Array.from({ length: Math.ceil(buttons.length / perRow) }, (_, index) => row(...buttons.slice(index * perRow, (index + 1) * perRow)));
const details = (summary: string, body: string, open: boolean): string => `<details${open ? ' open' : ''}><summary>${summary}</summary>\n\n${body}\n\n</details>`;

/** An upper estimate: every line with text, so each table row and list line counts. */
export const telegramBlockCount = (message: string): number => message.split('\n').filter((line) => line.trim() !== '').length;

/** What a shorter version leaves out; each step leaves out what the steps before it do too. */
const FULL = 0;
const NEWEST_EXPLANATION_ONLY = 1;
const NO_BACKGROUND = 2;
const NO_REFERENCES = 3;
const NO_DETAILS = 4;
const NO_DESCRIPTIONS = 5;
const CUT_TEXT = 6;
const CUT_MORE = 7;
/** The longest title, question and label of the last two steps. */
const CUTS: Readonly<Record<number, { title: number; question: number; label: number }>> = {
  [CUT_TEXT]: { title: 120, question: 400, label: 120 },
  [CUT_MORE]: { title: 40, question: 60, label: 12 },
};

// @req FR-DEC-022 AC-4
/** The fullest version that fits; the shortest one is also what is sent when Telegram refuses the fuller one. */
export function renderTelegramDecision(view: TelegramDecisionView): string {
  for (let step = FULL; step < CUT_MORE; step += 1) {
    const message = render(view, step);
    if ([...message].length <= TELEGRAM_MESSAGE_MAX_CHARS && telegramBlockCount(message) <= TELEGRAM_MESSAGE_MAX_BLOCKS) return message;
  }
  return renderShortestTelegramDecision(view);
}

export const renderShortestTelegramDecision = (view: TelegramDecisionView): string => render(view, CUT_MORE);

const cut = (value: string, limit: number | undefined): string => {
  const characters = [...value];
  return limit === undefined || characters.length <= limit ? value : `${characters.slice(0, limit).join('')}…`;
};

function render(view: TelegramDecisionView, step: number): string {
  const text = TELEGRAM_DECISION_TEXT[view.lang];
  const request = (view.request ?? {}) as Rec;
  const items = telegramItems(view.request);
  const open = view.status === 'pending';
  const limits = CUTS[step];
  const asker = [view.workspaceName, view.requesterAlias].filter(isFilledText).join(' / ');
  const folded = isFinished(view);
  const title = textOf(request.title);
  const heading = folded && cut(title, FOLDED_TITLE_CHARS) === title ? '' : `## ${inline(cut(title, limits?.title))}`;
  const out = [heading, inline(text.meta(view.id, items.length, cut(asker, limits?.title)))];
  out.push(...(open ? [view.version > 1 ? `*${text.revisedTo(view.version)}*` : '', explanationLine(view, text)] : folded ? [] : [`**${inline(closingLine(view, text))}**`]));
  if (step > FULL) out.push(`*${text.shortened}*`);
  if (open) out.push(...introduction(request, view, text, step));
  for (const [index, item] of items.entries()) out.push(...itemBlocks(view, item, index + 1, text, step));
  if (folded) out.push('---', `**${inline(closingLine(view, text))}**`);
  const body = out.filter((part) => part !== '').join('\n\n');
  return folded ? details(foldedLine(view, title, items, text, limits), body, false) : body;
}

// @req FR-DEC-006 AC-15
/** One whose Enter is left still needs the user. */
export const isDeliveryOver = (delivery: TelegramDecisionView['delivery']): boolean =>
  delivery?.state === 'recorded' || (delivery?.state === 'delivered' && !delivery.enterNotPressed);

// @req FR-DEC-022 AC-8
/** Whether nothing more happens to a closed request; an answer that waits or failed still needs a look. */
const isFinished = ({ status, delivery }: TelegramDecisionView): boolean =>
  status !== 'pending' && (status !== 'decided' || isDeliveryOver(delivery));

const FOLDED_TITLE_CHARS = 90;
const FOLDED_ANSWER_CHARS = 60;

function foldedLine(view: TelegramDecisionView, title: string, items: readonly TelegramItem[], text: TelegramDecisionText, limits: { title: number; label: number } | undefined): string {
  const head = `${view.id} ${cut(title, Math.min(FOLDED_TITLE_CHARS, limits?.title ?? FOLDED_TITLE_CHARS))}`;
  if (view.status !== 'decided') return `✖️ ${inline(head)} · ${inline(closingLine(view, text))}`;
  return `✅ ${inline(head)} → <b>${inline(cut(foldedAnswer(view, items, text), Math.min(FOLDED_ANSWER_CHARS, limits ? limits.label * 2 : FOLDED_ANSWER_CHARS)))}</b>`;
}

function foldedAnswer(view: TelegramDecisionView, items: readonly TelegramItem[], text: TelegramDecisionText): string {
  return items.length === 1 ? telegramAnswerText(items[0], view.answers.find(({ itemNo }) => itemNo === 1), text) : text.answeredItems(telegramAnsweredCount(items, view.answers), items.length);
}

export function telegramAnswerText(item: TelegramItem, answer: TelegramAnswer | undefined, text: TelegramDecisionText): string {
  if (answer?.via === 'deferred') return text.deferred;
  const chosen = item.options.filter((option) => answer?.selectedOptionKeys.includes(option.key)).map((option) => `${optionKeyMark(option.key)} ${option.label}`);
  return [...chosen, answer?.otherText, answer?.text].filter(isFilledText).join(', ') || text.noAnswer;
}

export const telegramAnsweredCount = (items: readonly TelegramItem[], answers: readonly TelegramAnswer[]): number =>
  items.filter((item, index) => telegramItemAnswered(item, answers.find(({ itemNo }) => itemNo === index + 1))).length;

/** The most requests one list shows. */
const LISTED_REQUESTS = 30;

export interface TelegramWaitingRequest { id: string; title: string; workspaceName: string | null; requesterAlias: string }

// @req FR-DEC-028 AC-4
/** The numbers are the buttons, since a title does not fit into one on a phone. */
export function renderTelegramWaitingList(requests: readonly TelegramWaitingRequest[], text: TelegramDecisionText): string {
  if (requests.length === 0) return text.pendingNone;
  const listed = requests.slice(0, LISTED_REQUESTS);
  const lines = listed.map(({ id, title, workspaceName, requesterAlias }, index) =>
    `**${index + 1}.** ${inline(cut(title, FOLDED_TITLE_CHARS))}<br>${[id, workspaceName, requesterAlias].filter(isFilledText).map(inline).join(' · ')}`);
  const buttons = listed.map(({ id }, index) => button(`${id}:g:0`, String(index + 1)));
  return [
    `**${text.pendingTitle(requests.length)}**`, ...lines,
    ...(requests.length > listed.length ? [text.pendingMore(requests.length - listed.length)] : []),
    text.pendingHint, ...rowsOf(buttons, 5),
  ].join('\n\n');
}

// @req FR-DEC-022 AC-1 AC-5
function introduction(request: Rec, view: TelegramDecisionView, text: TelegramDecisionText, step: number): string[] {
  const out: string[] = [];
  const background = [step < NO_BACKGROUND ? blocks(textOf(request.background), text) : '', isFilledText(request.backgroundHtml) ? `*${text.seeWindowHtml}*` : '']
    .filter((part) => part !== '').join('\n\n');
  if (background) out.push(details(`<b>${text.background}</b>`, background, !view.touched));
  const references = recordsOf(request.references);
  if (references.length > 0 && step < NO_REFERENCES) {
    const body = references.map((reference) => [`**${inline(textOf(reference.key))}** ${inline(textOf(reference.title))}`, blocks(textOf(reference.body), text), inline(textOf(reference.source))]
      .filter((part) => part !== '').join('\n\n')).join('\n\n');
    out.push(details(`<b>${text.references}</b>`, body, false));
  }
  return out;
}

function itemBlocks(view: TelegramDecisionView, item: TelegramItem, no: number, text: TelegramDecisionText, step: number): string[] {
  const limits = CUTS[step];
  const answer = view.answers.find((candidate) => candidate.itemNo === no);
  const out = ['---', `### ${no}. ${inline(cut(item.title, limits?.title))}`, blocks(cut(item.question, limits?.question), text)];
  if (view.status === 'pending') {
    if (step < NO_DETAILS) out.push(blocks(item.detail, text));
    if (item.type === 'multiple') out.push(text.chooseUpTo(item.min, item.max));
    for (const option of item.options) out.push(optionLine(option, answer?.selectedOptionKeys.includes(option.key) ?? false, text, step));
    out.push(...optionRows(view, item, no, answer));
    out.push(...ownWords(answer, text, limits?.question));
    const write = item.allowOther || item.type === 'text' ? [button(buttonData(view, 'w', no), text.write)] : [];
    out.push(row(...write, button(buttonData(view, 'q', no), text.askMore)));
  } else {
    out.push(...decidedLines(item, answer, text, limits?.label));
  }
  const explanations = view.explanations.filter((explanation) => explanation.itemNo === no && (explanation.answers.length > 0 || explanation.state === 'asked'));
  out.push(...explanations.map((explanation) => explanationBlock(view, explanation, text, step)));
  return out;
}

function optionLine(option: TelegramItem['options'][number], chosen: boolean, text: TelegramDecisionText, step: number): string {
  const head = `${chosen ? '✅ ' : ''}**${inline(optionKeyMark(option.key))} ${inline(cut(option.label, CUTS[step]?.label))}**${option.recommended ? ' ★' : ''}`;
  if (step >= NO_DESCRIPTIONS) return head;
  const lines = [
    inline(option.description),
    ...(option.pros.length > 0 ? [`${text.pros}${option.pros.map(inline).join(' · ')}`] : []),
    ...(option.cons.length > 0 ? [`${text.cons}${option.cons.map(inline).join(' · ')}`] : []),
    ...(isFilledText(option.recommendReason) ? [`${text.reason}${inline(option.recommendReason)}`] : []),
  ];
  return [head, ...lines.filter((line) => line !== '')].join('<br>');
}

// @req FR-DEC-022 AC-2
function optionRows(view: TelegramDecisionView, item: TelegramItem, no: number, answer: TelegramAnswer | undefined): string[] {
  const longest = Math.max(0, ...item.options.map((option) => [...option.key].length));
  const perRow = longest > 6 ? 1 : longest > 3 ? 2 : 4;
  const buttons = item.options.map((option, index) => {
    const chosen = answer?.selectedOptionKeys.includes(option.key) ?? false;
    return button(buttonData(view, `p${index}`, no), `${chosen ? '✓ ' : ''}${optionKeyMark(cut(option.key, 24))}${option.recommended ? ' ★' : ''}`, chosen ? 'success' : '');
  });
  return rowsOf(buttons, perRow);
}

function ownWords(answer: TelegramAnswer | undefined, text: TelegramDecisionText, limit?: number): string[] {
  if (answer?.via === 'deferred') return [`**✓ ${text.deferred}**`];
  if (isFilledText(answer?.otherText)) return [`**✓ ${text.ownAnswer}** ${inline(cut(answer.otherText, limit))}`];
  if (isFilledText(answer?.text)) return [`**✓ ${text.textAnswer}** ${inline(cut(answer.text, limit))}`];
  return [];
}

// @req FR-DEC-022 AC-7
function decidedLines(item: TelegramItem, answer: TelegramAnswer | undefined, text: TelegramDecisionText, limit: number | undefined): string[] {
  const chosen = item.options.filter((option) => answer?.selectedOptionKeys.includes(option.key))
    .map((option) => `**→ ${inline(optionKeyMark(option.key))} ${inline(cut(option.label, limit))}**`);
  const lines = [...chosen, ...ownWords(answer, text, limit)];
  return lines.length > 0 ? lines : [`**→ ${text.noAnswer}**`];
}

// @req FR-DEC-022 AC-1 AC-4
function explanationBlock(view: TelegramDecisionView, explanation: TelegramExplanation, text: TelegramDecisionText, step: number): string {
  const asked = `💬 ${html(cut(explanation.question, CUTS[step]?.question)) || text.defaultQuestion}`;
  if (explanation.answers.length === 0) {
    const state = explanation.deliveryState === 'delivered' ? (explanation.enterNotPressed ? text.questionEnterLeft : text.questionDelivered)
      : explanation.deliveryState === 'failed' ? text.questionFailed : text.hold[explanation.reasons[0] ?? ''] ?? text.questionSending;
    return `> ${asked}\n>\n> ⏳ ${state}`;
  }
  const newest = explanation.id === view.freshest;
  if (step >= CUT_TEXT || (step >= NEWEST_EXPLANATION_ONLY && !newest)) return `> ${asked}`;
  return details(asked, explanation.answers.map((answer) => blocks(answer, text)).join('\n\n'), newest && view.status === 'pending');
}

/** Whether an answer answers its item, by the rule the decision window counts with (min counts options and own text). */
export function telegramItemAnswered(item: TelegramItem, answer: TelegramAnswer | undefined): boolean {
  if (!answer) return false;
  if (answer.via === 'deferred' || isFilledText(answer.text)) return true;
  return answer.selectedOptionKeys.length + (isFilledText(answer.otherText) ? 1 : 0) >= (item.type === 'multiple' ? item.min : 1);
}

/** Whether nothing is chosen or written yet, by the rule Fill with recommendations of the decision window follows. */
export const telegramItemUntouched = (answer: TelegramAnswer | undefined): boolean =>
  !answer || (answer.via !== 'deferred' && answer.selectedOptionKeys.length === 0 && answer.otherText === null && !isFilledText(answer.text));

export interface TelegramKeyboard { inline_keyboard: Array<Array<{ text: string; callback_data: string; style?: string }>> }

const KEYBOARD_STATE_CHARS = 14;

// @req FR-DEC-022 AC-9
/**
 * The buttons Telegram keeps apart from the text. An iPhone loads the end of a long message once and shows that copy until
 * the start of the message changes, so what is chosen has to be readable here.
 */
export function telegramDecisionKeyboard(view: TelegramDecisionView): TelegramKeyboard {
  if (view.status !== 'pending') return { inline_keyboard: [] };
  const text = TELEGRAM_DECISION_TEXT[view.lang];
  const items = telegramItems(view.request);
  const answerOf = (index: number) => view.answers.find(({ itemNo }) => itemNo === index + 1);
  const states = items.map((item, index) => ({
    text: `${index + 1} ${cut(shortAnswer(answerOf(index), text), KEYBOARD_STATE_CHARS)}`, callback_data: buttonData(view, 'v', index + 1),
    ...(telegramItemAnswered(item, answerOf(index)) ? { style: 'success' } : {}),
  }));
  const longest = Math.max(0, ...states.map((state) => [...state.text].length));
  const perRow = longest <= 6 ? 5 : longest <= 10 ? 3 : 2;
  const left = items.length - telegramAnsweredCount(items, view.answers);
  const canFill = items.some((item, index) => item.options.some((option) => option.recommended) && telegramItemUntouched(answerOf(index)));
  return {
    inline_keyboard: [
      ...Array.from({ length: Math.ceil(states.length / perRow) }, (_, index) => states.slice(index * perRow, (index + 1) * perRow)),
      ...(canFill ? [[{ text: text.fillRest, callback_data: buttonData(view, 'r', 0) }]] : []),
      [{ text: left === 0 ? text.submit : text.submitLeft(left), callback_data: buttonData(view, 's', 0), ...(left === 0 ? { style: 'primary' } : {}) }],
    ],
  };
}

function shortAnswer(answer: TelegramAnswer | undefined, text: TelegramDecisionText): string {
  if (answer?.via === 'deferred') return text.deferredShort;
  const own = isFilledText(answer?.otherText) || isFilledText(answer?.text) ? [text.ownShort] : [];
  return [...(answer?.selectedOptionKeys ?? []).map(optionKeyMark), ...own].join(' ') || '·';
}

// @req FR-DEC-022 AC-10
/** At the start of the message, so an iPhone loads the rest again and shows the explanation. */
function explanationLine(view: TelegramDecisionView, text: TelegramDecisionText): string {
  const arrived = new Map<number, number>();
  const waiting = new Set<number>();
  const failed = new Set<number>();
  for (const { itemNo, answers, state, deliveryState } of view.explanations) {
    if (answers.length > 0) arrived.set(itemNo, (arrived.get(itemNo) ?? 0) + answers.length);
    else if (state === 'asked') (deliveryState === 'failed' ? failed : waiting).add(itemNo);
  }
  const parts = [
    ...(arrived.size > 0 ? [text.explained([...arrived])] : []),
    ...(waiting.size > 0 ? [text.explaining([...waiting])] : []),
    ...(failed.size > 0 ? [text.askingFailed([...failed])] : []),
  ];
  return parts.length > 0 ? `💬 ${parts.join(' · ')}` : '';
}

// @req FR-DEC-022 AC-7
function closingLine(view: TelegramDecisionView, text: TelegramDecisionText): string {
  if (view.status === 'cancelled') return text.cancelled;
  if (view.status === 'dismissed') return text.dismissed;
  if (view.status === 'superseded') return text.superseded(view.replacedBy);
  return `✅ ${text.answeredIn[view.answeredIn ?? 'web']} ${deliveryLine(view, text)}`;
}

function deliveryLine({ delivery }: TelegramDecisionView, text: TelegramDecisionText): string {
  if (delivery?.state === 'delivered') return delivery.enterNotPressed ? text.enterLeft : text.delivered;
  if (delivery?.state === 'recorded') return text.recorded;
  if (delivery?.state === 'failed') return text.failed(text.failure[delivery.failure ?? ''] ?? '');
  return text.hold[delivery?.reasons[0] ?? ''] ?? text.delivering;
}
