// FR-DEC-017 AC-13, SEC-DEC-003 AC-9 AC-10: the result text a decider sends back (BGDR1). A human summary, a fixed
// separator line and one machine line; only the machine line is ever read. Pure: no file, network, clock or DOM.
import type { DecisionAnswerInput, DecisionFormType } from './decisionDatabase.js';
import { optionKeyMark } from './decisionRequestText.js';

// @req IR-DEC-006 AC-11
/** The longest result text taken, in bytes of UTF-8, counted before anything is decoded. */
export const DECISION_RESULT_MAX_BYTES = 64 * 1024;
/** The longest decider name, in code points after trimming. */
export const DECISION_DECIDER_NAME_MAX_CHARS = 80;
export const DECISION_RESULT_VERSION = 1;

/** The fixed strings the form script writes with; one set per file language (DECISION_EXPORT_STRINGS). */
export interface DecisionExportLabels {
  summaryHeader: string;
  summaryBy: string;
  ownText: string;
  later: string;
  noAnswer: string;
  note: string;
  overallNote: string;
  separator: string;
  needName: string;
  itemProblem: string;
  /** The count under a text item with maxLength: {count} of {max} code points. */
  textCount: string;
  /** The same line once the text is over maxLength, {over} code points too long. */
  textOver: string;
  noteTooLong: string;
  tooLarge: string;
  remaining: string;
  unanswered: string;
  copied: string;
  copyManually: string;
  saved: string;
  /** @req FR-MSG-039 AC-5: the action shown only when the file is opened inside a frame. */
  sendToRoom: string;
}

export interface DecisionExportManifestItem {
  no: number;
  key: string | null;
  type: DecisionFormType;
  min: number | null;
  max: number | null;
  maxLength: number | null;
  allowOther: boolean;
  options: Array<{ key: string; label: string }>;
}

// @req SEC-DEC-003 AC-5
/** The request data the form script reads from the JSON block of the file; nothing else of the request is in it. */
export interface DecisionExportManifest {
  v: 1;
  id: string;
  hash: string;
  title: string;
  lang: string;
  savedAt: string;
  items: DecisionExportManifestItem[];
  labels: DecisionExportLabels;
}

/** What the decider entered in the file. */
export interface DecisionResultState {
  by: string;
  at: string;
  answers: readonly DecisionAnswerInput[];
  overallNote: string | null;
}

/** The JSON of the machine line. */
export interface DecisionResultPayload {
  v: 1;
  id: string;
  hash: string;
  by: string;
  at: string;
  lang: string;
  /** Shaped like the answers of a submit; the service judges them. */
  answers: unknown[];
  overallNote: string | null;
}

export type DecisionResultParse =
  | { ok: true; result: DecisionResultPayload }
  | { ok: false; code: 'DECISION_RESULT_TOO_LARGE' | 'DECISION_RESULT_UNREADABLE'; reason: string };

/** A catalog line with each {name} it holds written as the value of that name; a name without a value stays as written. */
export const fillTemplate = (template: string, values: Readonly<Record<string, string | number>>): string =>
  template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in values ? String(values[name]) : whole));

const textOrNull = (value: string | null | undefined): string | null => (value === undefined || value === null || value === '' ? null : value);

function answerLine(item: DecisionExportManifestItem, answer: DecisionAnswerInput | undefined, labels: DecisionExportLabels): string {
  if (!answer) return labels.noAnswer;
  if (answer.via === 'deferred') return labels.later;
  if (item.type === 'text') return answer.text ? '"' + answer.text + '"' : labels.noAnswer;
  const parts = answer.selectedOptionKeys.map((key) => {
    const option = item.options.find((candidate) => candidate.key === key);
    return optionKeyMark(key) + (option ? ' ' + option.label : '');
  });
  if (answer.otherText) parts.push(labels.ownText + answer.otherText);
  return parts.length === 0 ? labels.noAnswer : parts.join(' + ');
}

// @req FR-DEC-017 AC-13
/**
 * The result text of a file: summary, separator, machine line. The form script (bgdrResultText) writes the same bytes
 * for the same input; decisionExportForm.test.ts holds the two together.
 */
export function formatDecisionResultText(manifest: DecisionExportManifest, state: DecisionResultState): string {
  const { labels } = manifest;
  const answers = state.answers.map((answer) => ({
    itemNo: answer.itemNo,
    itemKey: manifest.items[answer.itemNo - 1]?.key ?? null,
    selectedOptionKeys: [...answer.selectedOptionKeys],
    otherText: textOrNull(answer.otherText),
    text: textOrNull(answer.text),
    note: textOrNull(answer.note),
    via: answer.via ?? 'user',
  }));
  const overallNote = textOrNull(state.overallNote);
  const lines = [
    fillTemplate(labels.summaryHeader, { id: manifest.id, title: manifest.title }),
    fillTemplate(labels.summaryBy, { name: state.by, at: state.at }),
  ];
  for (const item of manifest.items) {
    const answer = answers.find((candidate) => candidate.itemNo === item.no);
    lines.push(item.no + '. ' + answerLine(item, answer, labels));
    if (answer?.note) lines.push('   ' + labels.note + answer.note);
  }
  if (overallNote !== null) lines.push(labels.overallNote + overallNote);
  lines.push(labels.separator);
  const payload = { v: DECISION_RESULT_VERSION, id: manifest.id, hash: manifest.hash, by: state.by, at: state.at, lang: manifest.lang, answers, overallNote };
  lines.push('BGDR' + DECISION_RESULT_VERSION + ':' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url') + ';');
  return lines.join('\n');
}

/** CR, LF, the C0 and C1 controls, the line and paragraph separators and the bidi controls. */
const NAME_FORBIDDEN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029‪-‮⁦-⁩]/;

// @req SEC-DEC-003 AC-10
/** Why a decider name is refused, or undefined: 1 to 80 code points after trimming, on one line, no control character. */
export function deciderNameProblem(by: unknown): string | undefined {
  if (typeof by !== 'string') return 'by must be text';
  const name = by.trim();
  if (name === '') return 'by is empty';
  if ([...name].length > DECISION_DECIDER_NAME_MAX_CHARS) return 'by is longer than ' + DECISION_DECIDER_NAME_MAX_CHARS + ' characters';
  if (NAME_FORBIDDEN.test(name)) return 'by holds a line break or a control character';
  return undefined;
}

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
const AT_MAX_CHARS = 30;
const AT_SECONDS_CHARS = 'YYYY-MM-DDTHH:MM:SS'.length;

// @req SEC-DEC-003 AC-10
/** Whether at is a UTC time that exists: Date rolls a day such as 02-30 over, so the fields must come back as written. */
function isRealUtcTime(at: string): boolean {
  if (at.length > AT_MAX_CHARS || !ISO_UTC.test(at)) return false;
  const time = Date.parse(at);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, AT_SECONDS_CHARS) === at.slice(0, AT_SECONDS_CHARS);
}
const HASH = /^[0-9a-f]{64}$/i;
const MACHINE_LINE = /BGDR(\d+):/g;
const RESULT_FIELDS = ['v', 'id', 'hash', 'by', 'at', 'lang', 'answers', 'overallNote'] as const;

const unreadable = (reason: string): DecisionResultParse => ({ ok: false, code: 'DECISION_RESULT_UNREADABLE', reason });

function decodeToken(token: string): unknown {
  if (!/^[A-Za-z0-9_-]+$/.test(token)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(token, 'base64url'));
  } catch {
    return undefined;
  }
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

// @req SEC-DEC-003 AC-9 AC-10
// @req IR-DEC-006 AC-11
/**
 * Reads the machine line of a pasted result: the text between the last BGDR<n>: and the first ; after it, with the
 * white space and quote marks a mail client put into it removed. Everything else, the summary included, is not data.
 */
export function parseDecisionResultText(text: unknown): DecisionResultParse {
  if (typeof text !== 'string') return unreadable('the result must be text');
  if (Buffer.byteLength(text, 'utf8') > DECISION_RESULT_MAX_BYTES) {
    return { ok: false, code: 'DECISION_RESULT_TOO_LARGE', reason: 'the result text is larger than ' + DECISION_RESULT_MAX_BYTES + ' bytes' };
  }
  const marks = [...text.matchAll(MACHINE_LINE)];
  const mark = marks[marks.length - 1];
  if (!mark) return unreadable('no BGDR line was found in the text');
  const rest = text.slice(mark.index + mark[0].length);
  const end = rest.indexOf(';');
  if (end < 0) return unreadable('the BGDR line is cut off: its closing semicolon is missing');
  if (Number(mark[1]) !== DECISION_RESULT_VERSION) return unreadable('unknown result version BGDR' + mark[1]);
  const decoded = decodeToken(rest.slice(0, end).replace(/[\s>]/g, ''));
  if (typeof decoded !== 'string') return unreadable('the BGDR line is not base64url of UTF-8 text');
  const fields = parseJsonObject(decoded);
  if (!fields) return unreadable('the BGDR line does not hold a JSON object');
  const missing = RESULT_FIELDS.find((name) => !(name in fields));
  if (missing) return unreadable('the field ' + missing + ' is missing');
  const { v, id, hash, by, at, lang, answers, overallNote } = fields;
  if (v !== DECISION_RESULT_VERSION) return unreadable('unknown result version ' + String(v));
  if (typeof id !== 'string' || id === '') return unreadable('id must name a request');
  if (typeof hash !== 'string' || !HASH.test(hash)) return unreadable('hash must be 64 hex characters');
  const nameProblem = deciderNameProblem(by);
  if (nameProblem) return unreadable(nameProblem);
  if (typeof at !== 'string' || !isRealUtcTime(at)) return unreadable('at must be an ISO 8601 UTC time');
  if (typeof lang !== 'string') return unreadable('lang must be text');
  if (!Array.isArray(answers)) return unreadable('answers must be an array');
  if (overallNote !== null && typeof overallNote !== 'string') return unreadable('overallNote must be text or null');
  return { ok: true, result: { v: 1, id, hash: hash.toLowerCase(), by: (by as string).trim(), at, lang, answers, overallNote } };
}
