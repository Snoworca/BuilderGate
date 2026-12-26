// FR-DEC-005: the one formatter of the text typed into the agent terminal from a decision. The window preview
// (PUT draft previewText) and the delivery both call it, so what the window shows is what the agent receives.
// The frame strings live here, outside the frontend catalogs, because the server does not know the UI language.
import type { DecisionAnswerRecord } from './decisionDatabase.js';
import { isLongerThan, optionKeyMark, textOf } from './decisionRequestText.js';

// @req FR-DEC-005 AC-5
export const DECISION_RESULT_MAX_CHARS = 4000;
// @req FR-DEC-005 AC-5
export const DECISION_NOTE_CUT_CHARS = 300;

export const DECISION_TERMINAL_LANGS = ['en', 'ko'] as const;
export type DecisionTerminalLang = (typeof DECISION_TERMINAL_LANGS)[number];

// @req FR-DEC-005 AC-2
/** fromTelegram: the user answered or asked there, not in the window. */
export interface DecisionTerminalFrame {
  header(id: string, title: string, decided: number, total: number, fromTelegram?: boolean): string;
  /** FR-DEC-013 AC-3: the header of a correction, which replaces the decision typed before it. */
  correctionHeader(id: string, title: string, decided: number, total: number, fromTelegram?: boolean): string;
  /** FR-DEC-013 AC-3: the item numbers whose answer the correction changed; empty when none did. */
  changedItems(itemNos: readonly number[]): string;
  noAnswer: string;
  deferred: string;
  ownText: string;
  selectedCount(count: number): string;
  recommendedFill: string;
  note: string;
  overallNote: string;
  explanations(count: number, itemNos: readonly number[]): string;
  /** FR-DEC-005 AC-1: the followUp the agent wrote with the request. */
  followUp(text: string): string;
  /** FR-DEC-005 AC-1: how many times the request was revised (FR-DEC-026) and the reason of the last revise. */
  revised(times: number, lastReason: string): string;
  /** FR-DEC-005 AC-1: call buildergate.decision.ack after applying the decision (FR-DEC-025). */
  ack(id: string): string;
  reread(id: string): string;
  cut: string;
  /** FR-DEC-012 AC-11: a question delivered before the decision, which deciding withdrew. */
  withdrawnQuestion(questionId: string, itemNo: number): string;
  /** FR-DEC-005 AC-7: the decision equals the result a file carried; name is what that file says, importer who brought it in. */
  decidedBy(name: string, importer: string): string;
  /** FR-DEC-005 AC-8: the decision started from the result a file carried and was changed by the importer. */
  basedOn(name: string, importer: string): string;
  /** FR-DEC-005 AC-7: as decidedBy, for a result an agent session handed in through MCP; agent is that session's alias. */
  decidedByAgent(name: string, agent: string): string;
  /** FR-DEC-005 AC-8: as basedOn, for a result an agent session handed in through MCP; the user of this BuilderGate changed it. */
  basedOnAgent(name: string, agent: string, importer: string): string;
  /** FR-DEC-005 AC-10: who imports a result; the signed-in user has no account name. */
  importer: string;
  /** FR-DEC-012 AC-3: the lines of an explanation prompt (design §4.2). */
  prompt: DecisionPromptFrame;
}

/** FR-DEC-012 AC-3: the frame of the explanation prompt typed into the agent terminal. */
export interface DecisionPromptFrame {
  header(id: string, questionId: string, title: string, itemNo: number, fromTelegram?: boolean): string;
  item(itemNo: number, title: string): string;
  options: string;
  recommended: string;
  question: string;
  noQuestion: string;
  howToAnswer(call: string): string;
  source(call: string): string;
  notADecision: string;
}

// @req FR-DEC-005 AC-2 AC-4
/** Every header starts with "[BuilderGate", so no result text can start with the server-only sender mark "[from:". */
export const DECISION_TERMINAL_FRAME: Readonly<Record<DecisionTerminalLang, DecisionTerminalFrame>> = {
  en: {
    header: (id, title, decided, total, fromTelegram) =>
      `[BuilderGate decision request ${id} answer] ${title} — the user decided ${decided} of ${total} items${fromTelegram ? ' from Telegram' : ''}.`,
    correctionHeader: (id, title, decided, total, fromTelegram) =>
      `[BuilderGate decision request ${id} correction] ${title} — the user changed the earlier decision${fromTelegram ? ' from Telegram' : ''}; this answer replaces it. The user decided ${decided} of ${total} items.`,
    changedItems: (itemNos) => (itemNos.length === 0 ? 'Changed items: none' : `Changed ${itemNos.length === 1 ? 'item' : 'items'}: ${itemNos.join(', ')}`),
    noAnswer: '(no answer)',
    deferred: 'Undecided — do not act on this item; raise a new decision request if needed',
    ownText: 'Own text: ',
    selectedCount: (count) => `(${count} selected)`,
    recommendedFill: '[filled with the recommendation]',
    note: 'User note: ',
    overallNote: 'Overall note: ',
    explanations: (count, itemNos) =>
      `Explanation requests before deciding: ${count} (${itemNos.length === 1 ? 'item' : 'items'} ${itemNos.join(', ')}) — the record is in decision.get`,
    followUp: (text) => `What you said you would do once decided: ${text}`,
    revised: (times, lastReason) => `This request was revised ${times} ${times === 1 ? 'time' : 'times'} before the decision; last reason: ${lastReason}`,
    ack: (id) => `After applying this decision, mark it applied: MCP buildergate.decision.ack {"id":"${id}"}`,
    reread: (id) => `Original request and every option: MCP buildergate.decision.get {"id":"${id}"}`,
    cut: '…(full text: decision.get)',
    withdrawnQuestion: (questionId, itemNo) => `Explanation request ${questionId} of item ${itemNo} was withdrawn by the user; no answer is needed.`,
    decidedBy: (name, importer) => `Decided by ${name} (name written in the file, not verified; result received as a file, imported by ${importer}).`,
    basedOn: (name, importer) => `Based on a result from ${name} (name written in the file, not verified), changed by ${importer}.`,
    decidedByAgent: (name, agent) => `Decided by ${name} (name written in the file, not verified; result received as a file, handed in through MCP by agent session ${agent}).`,
    basedOnAgent: (name, agent, importer) =>
      `Based on a result from ${name} (name written in the file, not verified; handed in through MCP by agent session ${agent}), changed by ${importer}.`,
    importer: 'the user of this BuilderGate',
    prompt: {
      header: (id, questionId, title, itemNo, fromTelegram) =>
        `[BuilderGate decision request ${id} explanation request ${questionId}] ${title} — before deciding, the user asked${fromTelegram ? ' from Telegram' : ''} for an explanation of item ${itemNo}.`,
      item: (itemNo, title) => `Item ${itemNo}: ${title}`,
      options: 'Options: ',
      recommended: '[recommended]',
      question: 'User question: ',
      noQuestion: '(none — explain this whole item more simply and in more detail, including what changes with each option and why one is recommended)',
      howToAnswer: (call) => `How to answer: MCP ${call} — do not write the answer in the terminal; answer with this tool. Tables and mermaid can be used.`,
      source: (call) => `Original: MCP ${call}`,
      notADecision: 'This is not a decision yet. Do not act on this item; only explain it.',
    },
  },
  ko: {
    header: (id, title, decided, total, fromTelegram) =>
      `[BuilderGate 결정 요청 ${id} 답변] ${title} — 사용자가 ${fromTelegram ? 'Telegram 에서 ' : ''}${total}개 항목 중 ${decided}개를 결정했습니다.`,
    correctionHeader: (id, title, decided, total, fromTelegram) =>
      `[BuilderGate 결정 요청 ${id} 정정] ${title} — 사용자가 ${fromTelegram ? 'Telegram 에서 ' : ''}앞의 결정을 바꿨습니다. 이 답이 앞의 답을 대신합니다. 사용자가 ${total}개 항목 중 ${decided}개를 결정했습니다.`,
    changedItems: (itemNos) => `바뀐 항목: ${itemNos.length === 0 ? '없음' : itemNos.join(', ')}`,
    noAnswer: '(답 없음)',
    deferred: '미정 — 이 항목은 진행하지 말고, 필요하면 결정 요청을 다시 올릴 것',
    ownText: '직접 적음: ',
    selectedCount: (count) => `(${count}개 선택)`,
    recommendedFill: '[권장안으로 채움]',
    note: '사용자 요청: ',
    overallNote: '전체 요청: ',
    explanations: (count, itemNos) => `결정 전 설명 요청 ${count}건(항목 ${itemNos.join(', ')}) — 기록은 decision.get 에 있음`,
    followUp: (text) => `결정 뒤에 하겠다고 적은 일: ${text}`,
    revised: (times, lastReason) => `이 요청은 결정 전에 ${times}회 고쳐졌습니다. 마지막 사유: ${lastReason}`,
    ack: (id) => `이 결정을 반영했으면 완료로 표시: MCP buildergate.decision.ack {"id":"${id}"}`,
    reread: (id) => `원문과 선택지 전체: MCP buildergate.decision.get {"id":"${id}"}`,
    cut: '…(전문은 decision.get)',
    withdrawnQuestion: (questionId, itemNo) => `항목 ${itemNo} 의 설명 요청 ${questionId} 는 사용자가 거두었습니다. 답하지 않아도 됩니다.`,
    decidedBy: (name, importer) => `결정한 사람: ${name} (파일에 적힌 이름이며 확인되지 않음. 결과는 파일로 받았고 ${importer}가 가져옴)`,
    basedOn: (name, importer) => `바탕이 된 결과를 쓴 사람: ${name} (파일에 적힌 이름이며 확인되지 않음), 바꾼 사람: ${importer}`,
    decidedByAgent: (name, agent) => `결정한 사람: ${name} (파일에 적힌 이름이며 확인되지 않음. 결과는 파일로 받았고 MCP 로 올린 곳: 에이전트 세션 ${agent})`,
    basedOnAgent: (name, agent, importer) => `바탕이 된 결과를 쓴 사람: ${name} (파일에 적힌 이름이며 확인되지 않음. MCP 로 올린 곳: 에이전트 세션 ${agent}), 바꾼 사람: ${importer}`,
    importer: '이 BuilderGate 의 사용자',
    prompt: {
      header: (id, questionId, title, itemNo, fromTelegram) =>
        `[BuilderGate 결정 요청 ${id} 설명 요청 ${questionId}] ${title} — 사용자가 ${fromTelegram ? 'Telegram 에서 ' : ''}결정하기 전에 항목 ${itemNo}의 설명을 요청했습니다.`,
      item: (itemNo, title) => `항목 ${itemNo}: ${title}`,
      options: '선택지: ',
      recommended: '[권장]',
      question: '사용자 질문: ',
      noQuestion: '(없음 — 이 항목 전체를 더 쉽고 자세히 설명해 주세요. 선택지마다 무엇이 달라지는지, 권장 이유를 포함해서)',
      howToAnswer: (call) => `답하는 방법: MCP ${call} — 터미널에 쓰지 말고 이 도구로 답하세요. 표와 mermaid 를 쓸 수 있습니다.`,
      source: (call) => `원문: MCP ${call}`,
      notADecision: '아직 결정이 아닙니다. 이 항목을 진행하지 말고 설명만 하세요.',
    },
  },
};

/** One stored answer, as decision_answers keeps it. */
export type DecisionResultAnswer = Pick<DecisionAnswerRecord, 'itemNo' | 'selectedOptionKeys' | 'otherText' | 'text' | 'note' | 'via'>;

export interface DecisionResultSource {
  id: string;
  /** The parsed request_json. */
  request: unknown;
  answers: readonly DecisionResultAnswer[];
  overallNote: string | null;
  /** The item number of every explanation request made before deciding. */
  explanationItems: readonly number[];
  /** The UI language the client sent with the draft or submit call. */
  uiLang?: unknown;
  /** FR-DEC-005 AC-2: decided in Telegram. */
  fromTelegram?: boolean;
  /** FR-DEC-013 AC-3: the answers of the revision a correction replaces; absent when the text is no correction. */
  previousAnswers?: readonly DecisionResultAnswer[];
  /** FR-DEC-012 AC-11: the questions delivered before deciding that deciding withdrew. */
  withdrawnQuestions?: readonly DecisionWithdrawnQuestion[];
  /** FR-DEC-005 AC-7 AC-8: the name an imported result carried, and whether the decision differs from that result. */
  decidedBy?: DecisionDecider;
  /** FR-DEC-005 AC-1 / FR-DEC-026: the version of the request body; above 1 the result says how often it was revised. */
  requestVersion?: number;
  /** FR-DEC-005 AC-1 / FR-DEC-026: the reason of the last revise. */
  reviseReason?: string | null;
}

/** The decider a result file names. The name is text from the file, never a verified identity. */
export interface DecisionDecider {
  name: string;
  changed: boolean;
  /** The alias of the agent session that handed the result in through MCP; absent when the user of this BuilderGate imported it. */
  agent?: string;
}

export interface DecisionWithdrawnQuestion {
  itemNo: number;
  questionId: string;
}

// @req FR-DEC-005 AC-2
/** The request lang when it has a frame, else the UI language the client sent, else English. */
export function decisionTerminalLang(requestLang: unknown, uiLang: unknown): DecisionTerminalLang {
  return frameLangOf(requestLang) ?? frameLangOf(uiLang) ?? 'en';
}

// @req FR-DEC-005 AC-2
/** The frame language a language tag names ("ko-KR" names ko), or undefined. */
export function frameLangOf(value: unknown): DecisionTerminalLang | undefined {
  if (typeof value !== 'string') return undefined;
  const primary = value.trim().toLowerCase().split(/[-_]/)[0];
  return DECISION_TERMINAL_LANGS.find((lang) => lang === primary);
}

const PASTE_MARKERS = /(?:\u001b\[|\u009b)20[01]~/g;
const CONTROLS_BUT_LF = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g;

// @req FR-DEC-005 AC-3
/**
 * Paste markers (7-bit and 8-bit CSI) go whole first, then ESC, every other C0 control except LF, DEL and the C1
 * controls. With no ESC and no CSI left, no paste marker can act, even one that a nested marker re-forms.
 */
export function sanitizeTerminalText(text: string): string {
  return text.replace(PASTE_MARKERS, '').replace(CONTROLS_BUT_LF, '');
}

interface RequestOption { key: string; label: string; recommended: boolean }
interface RequestItem { title: string; type: unknown; options: RequestOption[] }

const recordOf = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

function readItems(request: Record<string, unknown>): RequestItem[] {
  const items = Array.isArray(request.items) ? request.items : [];
  return items.map((raw, index) => {
    const item = recordOf(raw);
    const options = Array.isArray(item.options) ? item.options.map((option) => {
      const fields = recordOf(option);
      return { key: textOf(fields.key), label: textOf(fields.label), recommended: fields.recommended === true };
    }) : [];
    // @req FR-DEC-005 AC-1: an empty title gives way to the question, then the key, then the item number.
    const title = [item.title, item.question, item.key].map(textOf).find((text) => text.trim() !== '') ?? `#${index + 1}`;
    return { title, type: item.type, options };
  });
}

// @req FR-DEC-005 AC-1 AC-3
/** The answer of one item after its title, or undefined when the item has none. */
function answerText(item: RequestItem, answer: DecisionResultAnswer | undefined, frame: DecisionTerminalFrame): string | undefined {
  if (!answer) return undefined;
  if (answer.via === 'deferred') return frame.deferred;
  if (item.type === 'text') {
    const written = sanitizeTerminalText(textOf(answer.text));
    return written ? `"${written}"` : undefined;
  }
  const parts = answer.selectedOptionKeys.map((key) => {
    const label = item.options.find((option) => option.key === key)?.label;
    return `${optionKeyMark(sanitizeTerminalText(key))}${label === undefined ? '' : ` ${sanitizeTerminalText(label)}`}`;
  });
  const other = sanitizeTerminalText(textOf(answer.otherText));
  if (other) parts.push(`${frame.ownText}${other}`);
  if (parts.length === 0) return undefined;
  const chosen = item.type === 'multiple' ? `${parts.join(' + ')} ${frame.selectedCount(parts.length)}` : parts.join(' + ');
  return answer.via === 'recommended-fill' ? `${chosen} ${frame.recommendedFill}` : chosen;
}

// @req FR-DEC-005 AC-5
// @req FR-DEC-013 AC-3
/** The item numbers whose answer differs between two revisions (option keys as a set), an answer missing on one side counting as a change. */
function changedItemNos(itemCount: number, before: readonly DecisionResultAnswer[], after: readonly DecisionResultAnswer[]): number[] {
  const signature = (answers: readonly DecisionResultAnswer[], itemNo: number): string => {
    const answer = answers.find((candidate) => candidate.itemNo === itemNo);
    return answer === undefined ? '' : JSON.stringify([[...answer.selectedOptionKeys].sort(), answer.otherText, answer.text, answer.note, answer.via]);
  };
  return Array.from({ length: itemCount }, (_, index) => index + 1).filter((itemNo) => signature(before, itemNo) !== signature(after, itemNo));
}

// @req FR-DEC-005 AC-1 AC-3 AC-9
/** Sanitised text on one line: every line break with the blanks around it becomes one space. */
function oneLine(text: string): string {
  return sanitizeTerminalText(text).replace(/\s*\n\s*/g, ' ').trim();
}

// @req FR-DEC-005 AC-7 AC-8 AC-9 AC-10
/** The decided-by line: the name and, for a result an agent session handed in, that session, each sanitised and on one line. */
function deciderLine(decider: DecisionDecider, frame: DecisionTerminalFrame): string {
  const name = oneLine(decider.name);
  if (decider.agent === undefined) return (decider.changed ? frame.basedOn : frame.decidedBy)(name, frame.importer);
  const agent = oneLine(decider.agent);
  return decider.changed ? frame.basedOnAgent(name, agent, frame.importer) : frame.decidedByAgent(name, agent);
}

/** At most DECISION_NOTE_CUT_CHARS characters (code points, so no surrogate pair is split) and the pointer. */
function cutNote(note: string, frame: DecisionTerminalFrame): string {
  return isLongerThan(note, DECISION_NOTE_CUT_CHARS) ? `${[...note].slice(0, DECISION_NOTE_CUT_CHARS).join('')}${frame.cut}` : note;
}

// @req FR-DEC-005 AC-1
/** The lines between the explanation lines and the decision.get line: the followUp, the revised line, then the ack line. */
function closingLines(request: Record<string, unknown>, source: DecisionResultSource, frame: DecisionTerminalFrame, id: string): string[] {
  const followUp = typeof request.followUp === 'string' ? oneLine(request.followUp) : '';
  const version = source.requestVersion ?? 1;
  return [
    ...(followUp ? [frame.followUp(followUp)] : []),
    ...(version > 1 ? [frame.revised(version - 1, oneLine(textOf(source.reviseReason)))] : []),
    frame.ack(id),
  ];
}

// @req FR-DEC-005 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
// @req FR-DEC-013 AC-3
/**
 * The text that stands on its own for the agent: header, one numbered line per item (with its note under it),
 * the overall note, the explanation count, the followUp, the revised line, the ack line and, last, the decision.get
 * line that leads back to the original.
 * Above DECISION_RESULT_MAX_CHARS the item notes are cut; option labels and the rest stay whole.
 */
export function formatDecisionResult(source: DecisionResultSource): string {
  const request = recordOf(source.request);
  const frame = DECISION_TERMINAL_FRAME[decisionTerminalLang(request.lang, source.uiLang)];
  const id = sanitizeTerminalText(source.id);
  const items = readItems(request);
  const byItem = new Map(source.answers.map((answer) => [answer.itemNo, answer]));
  const rows = items.map((item, index) => {
    const answer = byItem.get(index + 1);
    const chosen = answerText(item, answer, frame);
    return {
      line: `${index + 1}. ${sanitizeTerminalText(item.title)} → ${chosen ?? frame.noAnswer}`,
      decided: chosen !== undefined && answer?.via !== 'deferred',
      note: sanitizeTerminalText(textOf(answer?.note)),
    };
  });
  const decided = rows.filter((row) => row.decided).length;
  const overall = sanitizeTerminalText(textOf(source.overallNote));
  const explained = [...new Set(source.explanationItems)].sort((a, b) => a - b);
  const title = sanitizeTerminalText(textOf(request.title));
  const previous = source.previousAnswers;
  const opening = previous === undefined
    ? [frame.header(id, title, decided, items.length, source.fromTelegram)]
    : [frame.correctionHeader(id, title, decided, items.length, source.fromTelegram), frame.changedItems(changedItemNos(items.length, previous, source.answers))];
  // @req FR-DEC-005 AC-7 AC-8 AC-9 AC-10
  const decider = source.decidedBy === undefined ? [] : [deciderLine(source.decidedBy, frame)];
  const closing = closingLines(request, source, frame, id);
  const build = (note: (text: string) => string): string => [
    ...opening,
    ...decider,
    ...rows.flatMap((row) => (row.note ? [row.line, `   ${frame.note}${note(row.note)}`] : [row.line])),
    ...(overall ? [`${frame.overallNote}${overall}`] : []),
    ...(source.explanationItems.length > 0 ? [frame.explanations(source.explanationItems.length, explained)] : []),
    ...(source.withdrawnQuestions ?? []).map((question) => frame.withdrawnQuestion(sanitizeTerminalText(question.questionId), question.itemNo)),
    ...closing,
    frame.reread(id),
  ].join('\n');
  const whole = build((text) => text);
  return isLongerThan(whole, DECISION_RESULT_MAX_CHARS) ? build((text) => cutNote(text, frame)) : whole;
}

/** FR-DEC-012 AC-3: what an explanation prompt is built from. */
export interface DecisionExplanationPromptSource {
  id: string;
  /** The parsed request_json. */
  request: unknown;
  itemNo: number;
  questionId: string;
  /** The user's question; empty asks for the whole item. */
  question: string;
  /** The UI language the client sent with the question. */
  uiLang?: unknown;
  /** Asked in Telegram. */
  fromTelegram?: boolean;
}

// @req FR-DEC-012 AC-3
/**
 * The prompt typed into the agent terminal for an explanation question (design §4.2): the header, the item and its
 * options, the question, how to answer with buildergate.decision.explain, the decision.get source line, and last the
 * line that this is not a decision yet. It names no file: the request lives in decisions.db.
 */
export function formatExplanationPrompt(source: DecisionExplanationPromptSource): string {
  const request = recordOf(source.request);
  const frame = DECISION_TERMINAL_FRAME[decisionTerminalLang(request.lang, source.uiLang)].prompt;
  const id = sanitizeTerminalText(source.id);
  const questionId = sanitizeTerminalText(source.questionId);
  const item = readItems(request)[source.itemNo - 1];
  const options = item?.options.map((option) => [option.key, option.label, ...(option.recommended ? [frame.recommended] : [])]
    .map(sanitizeTerminalText).filter((part) => part !== '').join(' ')) ?? [];
  const question = sanitizeTerminalText(source.question).trim();
  return [
    frame.header(id, questionId, sanitizeTerminalText(textOf(request.title)), source.itemNo, source.fromTelegram),
    frame.item(source.itemNo, sanitizeTerminalText(item?.title ?? '')),
    ...(options.length > 0 ? [`${frame.options}${options.join(' / ')}`] : []),
    `${frame.question}${question === '' ? frame.noQuestion : question}`,
    frame.howToAnswer(`buildergate.decision.explain ${JSON.stringify({ id, item: source.itemNo, question: questionId, markdown: '…' })}`),
    frame.source(`buildergate.decision.get ${JSON.stringify({ id })}`),
    frame.notADecision,
  ].join('\n');
}
