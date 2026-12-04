// FR-DEC-005: the one formatter of the text typed into the agent terminal from a decision. The window preview
// (PUT draft previewText) and the delivery both call it, so what the window shows is what the agent receives.
// The frame strings live here, outside the frontend catalogs, because the server does not know the UI language.
import type { DecisionAnswerRecord } from './decisionDatabase.js';
import { isLongerThan, textOf } from './decisionRequestText.js';

// @req FR-DEC-005 AC-5
export const DECISION_RESULT_MAX_CHARS = 4000;
// @req FR-DEC-005 AC-5
export const DECISION_NOTE_CUT_CHARS = 300;

export const DECISION_TERMINAL_LANGS = ['en', 'ko'] as const;
export type DecisionTerminalLang = (typeof DECISION_TERMINAL_LANGS)[number];

export interface DecisionTerminalFrame {
  header(id: string, title: string, decided: number, total: number): string;
  /** FR-DEC-013 AC-3: the header of a correction, which replaces the decision typed before it. */
  correctionHeader(id: string, title: string, decided: number, total: number): string;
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
  reread(id: string): string;
  cut: string;
}

// @req FR-DEC-005 AC-2 AC-4
/** Every header starts with "[BuilderGate", so no result text can start with the server-only sender mark "[from:". */
export const DECISION_TERMINAL_FRAME: Readonly<Record<DecisionTerminalLang, DecisionTerminalFrame>> = {
  en: {
    header: (id, title, decided, total) => `[BuilderGate decision request ${id} answer] ${title} — the user decided ${decided} of ${total} items.`,
    correctionHeader: (id, title, decided, total) =>
      `[BuilderGate decision request ${id} correction] ${title} — the user changed the earlier decision; this answer replaces it. The user decided ${decided} of ${total} items.`,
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
    reread: (id) => `Original request and every option: MCP buildergate.decision.get {"id":"${id}"}`,
    cut: '…(full text: decision.get)',
  },
  ko: {
    header: (id, title, decided, total) => `[BuilderGate 결정 요청 ${id} 답변] ${title} — 사용자가 ${total}개 항목 중 ${decided}개를 결정했습니다.`,
    correctionHeader: (id, title, decided, total) =>
      `[BuilderGate 결정 요청 ${id} 정정] ${title} — 사용자가 앞의 결정을 바꿨습니다. 이 답이 앞의 답을 대신합니다. 사용자가 ${total}개 항목 중 ${decided}개를 결정했습니다.`,
    changedItems: (itemNos) => `바뀐 항목: ${itemNos.length === 0 ? '없음' : itemNos.join(', ')}`,
    noAnswer: '(답 없음)',
    deferred: '미정 — 이 항목은 진행하지 말고, 필요하면 결정 요청을 다시 올릴 것',
    ownText: '직접 적음: ',
    selectedCount: (count) => `(${count}개 선택)`,
    recommendedFill: '[권장안으로 채움]',
    note: '사용자 요청: ',
    overallNote: '전체 요청: ',
    explanations: (count, itemNos) => `결정 전 설명 요청 ${count}건(항목 ${itemNos.join(', ')}) — 기록은 decision.get 에 있음`,
    reread: (id) => `원문과 선택지 전체: MCP buildergate.decision.get {"id":"${id}"}`,
    cut: '…(전문은 decision.get)',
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
  /** FR-DEC-013 AC-3: the answers of the revision a correction replaces; absent when the text is no correction. */
  previousAnswers?: readonly DecisionResultAnswer[];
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

interface RequestOption { key: string; label: string }
interface RequestItem { title: string; type: unknown; options: RequestOption[] }

const recordOf = (value: unknown): Record<string, unknown> =>
  (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {});

function readItems(request: Record<string, unknown>): RequestItem[] {
  const items = Array.isArray(request.items) ? request.items : [];
  return items.map((raw, index) => {
    const item = recordOf(raw);
    const options = Array.isArray(item.options) ? item.options.map((option) => {
      const fields = recordOf(option);
      return { key: textOf(fields.key), label: textOf(fields.label) };
    }) : [];
    return { title: textOf(item.title ?? item.question ?? item.key ?? `#${index + 1}`), type: item.type, options };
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
    return `(${sanitizeTerminalText(key)})${label === undefined ? '' : ` ${sanitizeTerminalText(label)}`}`;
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

/** At most DECISION_NOTE_CUT_CHARS characters (code points, so no surrogate pair is split) and the pointer. */
function cutNote(note: string, frame: DecisionTerminalFrame): string {
  return isLongerThan(note, DECISION_NOTE_CUT_CHARS) ? `${[...note].slice(0, DECISION_NOTE_CUT_CHARS).join('')}${frame.cut}` : note;
}

// @req FR-DEC-005 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
// @req FR-DEC-013 AC-3
/**
 * The text that stands on its own for the agent: header, one numbered line per item (with its note under it),
 * the overall note, the explanation count and, last, the decision.get line that leads back to the original.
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
    ? [frame.header(id, title, decided, items.length)]
    : [frame.correctionHeader(id, title, decided, items.length), frame.changedItems(changedItemNos(items.length, previous, source.answers))];
  const build = (note: (text: string) => string): string => [
    ...opening,
    ...rows.flatMap((row) => (row.note ? [row.line, `   ${frame.note}${note(row.note)}`] : [row.line])),
    ...(overall ? [`${frame.overallNote}${overall}`] : []),
    ...(source.explanationItems.length > 0 ? [frame.explanations(source.explanationItems.length, explained)] : []),
    frame.reread(id),
  ].join('\n');
  const whole = build((text) => text);
  return isLongerThan(whole, DECISION_RESULT_MAX_CHARS) ? build((text) => cutNote(text, frame)) : whole;
}
