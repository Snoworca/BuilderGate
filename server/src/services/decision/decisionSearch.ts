// Searching decision requests by content (FR-DEC-024). The port to the search index is defined here, in the decision
// module, so DecisionService never reaches memory search code (AC-7); the parts of a request, the excerpts and the
// substring ranking used while the index cannot answer are plain functions over the stored request.
import { textOf } from './decisionRequestText.js';
import type { DecisionSearchPartInput, DecisionSearchPartRow } from './decisionDatabase.js';

// @req FR-DEC-024 AC-1
export const DECISION_SEARCH_LIMIT_DEFAULT = 10;
export const DECISION_SEARCH_LIMIT_MAX = 20;
export const DECISION_SEARCH_EXCERPT_MAX = 160;
export const DECISION_SEARCH_SUMMARY_MAX = 200;
/** At most this many matches are listed per request; the request is still ranked by all of them. */
export const DECISION_SEARCH_MATCHES_PER_REQUEST = 5;

/** The index answered with ranked part ids, or it cannot answer yet and the caller matches by substring. */
export type DecisionIndexAnswer = { mode: 'index'; total: number; hits: Array<{ id: number; score: number }> } | { mode: 'substring' };

// @req FR-DEC-024 AC-6 AC-7
/** The search index of decision_search_parts, as DecisionService sees it. */
export interface DecisionSearchIndex {
  /** The part was written or rewritten; the index analyzes it again. */
  changed(partId: number): void;
  removed(partId: number): void;
  /** scopeKeys: the workspace ids to search, '' for the requests with no workspace. */
  search(query: string, scopeKeys: readonly string[], limit: number): Promise<DecisionIndexAnswer>;
  // @req FR-MEM-019 AC-9
  /** At start: countStale tells how many parts an analyzer id has not analyzed, so the index starts only when needed. */
  boot(countStale: (analyzerId: string) => number): void;
  close(): void;
}

/** Builds the index over a decisions.db file; given to the decision feature by the composition root. */
export type DecisionSearchIndexFactory = (dbPath: string) => DecisionSearchIndex;

export interface DecisionSearchMatch {
  locator: string;
  excerpt: string;
}

export interface DecisionSearchResult {
  id: string;
  title: string;
  status: string;
  summary: string;
  matches: DecisionSearchMatch[];
}

/** The answers of an item as the parts need them. */
export interface DecisionSearchAnswerText {
  itemNo: number;
  selectedOptionKeys: readonly string[];
  otherText: string | null;
  text: string | null;
  note: string | null;
}

export interface DecisionSearchSources {
  request: unknown;
  answers: readonly DecisionSearchAnswerText[];
  overallNote: string | null;
  explanations: {
    questions: ReadonlyArray<{ id: string; question: string }>;
    answers: ReadonlyArray<{ questionId: string; seq: number; body: string }>;
  };
}

const record = (value: unknown): Record<string, unknown> => (value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const joined = (values: readonly unknown[]): string => values.flatMap((value) => (Array.isArray(value) ? value : [value]))
  .map(textOf).map((text) => text.trim()).filter((text) => text !== '').join('\n');

// @req FR-DEC-024 AC-3
/**
 * The parts of a request: title, background, each item, each option with its description, the answers with their
 * notes (the decided answers, or the draft while there are none), the overall note, and the explanation questions and
 * agent answers. Empty parts are left out.
 */
export function decisionSearchParts(sources: DecisionSearchSources): DecisionSearchPartInput[] {
  const request = record(sources.request);
  const parts: DecisionSearchPartInput[] = [
    { locator: 'title', content: joined([request.title]) },
    { locator: 'background', content: joined([request.background]) },
  ];
  const items = list(request.items).map(record);
  items.forEach((item, index) => {
    const itemNo = index + 1;
    parts.push({ locator: `item ${itemNo}`, content: joined([item.title, item.question, item.detail]) });
    for (const option of list(item.options).map(record)) {
      parts.push({
        locator: `item ${itemNo} option ${textOf(option.key)}`,
        content: joined([option.label, option.description, option.pros, option.cons, option.recommendReason]),
      });
    }
  });
  for (const answer of sources.answers) {
    const options = list(items[answer.itemNo - 1]?.options).map(record);
    const labels = answer.selectedOptionKeys.map((key) => options.find((option) => textOf(option.key) === key)?.label ?? key);
    parts.push({ locator: `item ${answer.itemNo} answer`, content: joined([...labels, answer.otherText, answer.text, answer.note]) });
  }
  parts.push({ locator: 'overall note', content: joined([sources.overallNote]) });
  for (const question of sources.explanations.questions) {
    parts.push({ locator: `explanation question ${question.id}`, content: joined([question.question]) });
  }
  for (const answer of sources.explanations.answers) {
    parts.push({ locator: `explanation answer ${answer.questionId}.${answer.seq}`, content: joined([answer.body]) });
  }
  return parts.filter((part) => part.content !== '');
}

/**
 * The code points of the text in NFC, each without case, as an agent types a query. The text is put in NFC once, before
 * it is split, so index i is the i-th code point of text.normalize('NFC') for both the excerpt and the match.
 */
const foldedCodePoints = (text: string): string[] => Array.from(text.normalize('NFC'), (character) => character.toLowerCase());
const folded = (text: string): string => foldedCodePoints(text).join('');

/** A Hangul word keeps at least 2 code points when its ending is cut, any other word at least 3. */
const shortestPrefix = (word: readonly string[]): number => (/\p{Script=Hangul}/u.test(word[0] ?? '') ? 2 : 3);

/** Only the first words of the query, and the first code points of each, are located, so the cost stays linear in the part. */
const LOCATED_WORDS_MAX = 8;
const LOCATED_WORD_CODE_POINTS_MAX = 32;
const wordCharacter = /[\p{L}\p{M}\p{N}]/u;

const occursAt = (haystack: readonly string[], needle: readonly string[], start: number): boolean => {
  for (let offset = 0; offset < needle.length; offset += 1) if (haystack[start + offset] !== needle[offset]) return false;
  return true;
};

/**
 * Where the query first occurs in the folded code points. The needles are tried by how many code points were dropped
 * from the end of a query word, fewest first and in query order on a tie: the whole query and each whole word anywhere,
 * then each word cut by one, two, ... code points down to its shortest prefix, a cut word only at the start of a word of
 * the text. So a word the index matched in another form (결정을 for 결정은, stores for store) is found before a longer
 * cut of another word (rele of release in relevant). -1 when none occurs.
 */
function locateQuery(haystack: readonly string[], query: string): number {
  const cap = (word: string[]): string[] => word.slice(0, LOCATED_WORD_CODE_POINTS_MAX);
  const words = query.trim().split(/\s+/).slice(0, LOCATED_WORDS_MAX).map((word) => cap(foldedCodePoints(word))).filter((word) => word.length > 0);
  const anywhere = (needle: readonly string[]): number => {
    if (needle.length === 0) return -1;
    for (let start = 0; start + needle.length <= haystack.length; start += 1) if (occursAt(haystack, needle, start)) return start;
    return -1;
  };
  for (const needle of [cap(foldedCodePoints(query.trim())), ...words]) {
    const at = anywhere(needle);
    if (at !== -1) return at;
  }
  const wordStarts = haystack.flatMap((character, index) => (
    wordCharacter.test(character) && (index === 0 || !wordCharacter.test(haystack[index - 1])) ? [index] : []));
  for (let drop = 1; drop < LOCATED_WORD_CODE_POINTS_MAX; drop += 1) {
    for (const word of words) {
      if (word.length - drop < shortestPrefix(word)) continue;
      const needle = word.slice(0, word.length - drop);
      const at = wordStarts.find((start) => occursAt(haystack, needle, start));
      if (at !== undefined) return at;
    }
  }
  return -1;
}

/** The first n code points. */
export function firstCodePoints(text: string, n: number): string {
  return Array.from(text).slice(0, n).join('');
}

// @req FR-DEC-024 AC-6
/** How often the query occurs in the text; 0 when it does not. */
export function substringScore(content: string, query: string): number {
  const needle = folded(query.trim());
  if (needle === '') return 0;
  const haystack = folded(content);
  let count = 0;
  for (let at = haystack.indexOf(needle); at !== -1; at = haystack.indexOf(needle, at + needle.length)) count += 1;
  return count;
}

// @req FR-DEC-024 AC-1
/**
 * At most DECISION_SEARCH_EXCERPT_MAX code points of the part, whitespace folded to single spaces, starting a little
 * before the first place the query (or else one of its words, or the least-cut prefix of a word) occurs.
 */
export function decisionSearchExcerpt(content: string, query: string): string {
  const text = content.normalize('NFC').replace(/\s+/g, ' ').trim();
  const characters = Array.from(text);
  const at = locateQuery(foldedCodePoints(text), query);
  const lead = Math.floor(DECISION_SEARCH_EXCERPT_MAX / 3);
  const start = at === -1 ? 0 : Math.max(0, Math.min(at - lead, characters.length - DECISION_SEARCH_EXCERPT_MAX));
  return characters.slice(start, start + DECISION_SEARCH_EXCERPT_MAX).join('');
}

/** A part matched by the search, in rank order. */
export interface RankedDecisionPart {
  part: DecisionSearchPartRow;
  score: number;
}

// @req FR-DEC-024 AC-1 AC-2
/**
 * Groups ranked parts by request in the order of each request's best part, keeps the requests the filter accepts and
 * only then cuts to limit, so a filter never shrinks the answer while more matching requests exist.
 */
export function groupDecisionMatches(
  ranked: readonly RankedDecisionPart[], accepts: (requestId: string) => boolean, limit: number, query: string,
): Array<{ requestId: string; matches: DecisionSearchMatch[] }> {
  const groups = new Map<string, DecisionSearchMatch[]>();
  const refused = new Set<string>();
  for (const { part } of ranked) {
    let matches = groups.get(part.requestId);
    if (!matches) {
      if (groups.size >= limit || refused.has(part.requestId)) continue;
      if (!accepts(part.requestId)) {
        refused.add(part.requestId);
        continue;
      }
      matches = [];
      groups.set(part.requestId, matches);
    }
    if (matches.length < DECISION_SEARCH_MATCHES_PER_REQUEST) matches.push({ locator: part.locator, excerpt: decisionSearchExcerpt(part.content, query) });
  }
  return [...groups].map(([requestId, matches]) => ({ requestId, matches }));
}
