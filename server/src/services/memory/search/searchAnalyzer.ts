// FR-MEM-017: one analyzer turns memory items and recall queries into search terms. Code identifiers
// are split here (Kiwi misreads them and the particle after them); the remaining Korean goes to Kiwi.
// FR-MEM-020 AC-2: the basic analyzer follows the same identifier rules when Kiwi cannot be loaded.
import { stemmer } from 'stemmer';

export interface MorphemeToken {
  str: string;
  tag: string;
  /** Where the morpheme starts in the text given to tokenize, in UTF-16 code units. */
  position: number;
}

/** One Kiwi tokenize call: the morphemes of a text, in order. */
export type KoreanTokenizer = (text: string) => readonly MorphemeToken[];

export type SearchAnalyzerKind = 'kiwi' | 'basic';

export interface SearchAnalyzer {
  readonly id: string;
  readonly kind: SearchAnalyzerKind;
  /** The terms of a text in the order they occur, repeats kept. */
  analyze(text: string): string[];
  // @req FR-DEC-024 AC-1
  /**
   * Where the earliest term of the text that is one of terms starts, in UTF-16 code units of text.normalize('NFC');
   * null when no term of the text is one of them. It reads the same terms analyze gives.
   */
  firstTermAt(text: string, terms: ReadonlySet<string>): number | null;
}

/** Takes each term with the UTF-16 offset in the NFC text where it starts. */
type TermSink = (term: string, at: number) => void;

/** One analyzer path over a text already in NFC, giving every term with its offset to emit. */
function analyzerOf(id: string, kind: SearchAnalyzerKind, visit: (text: string, emit: TermSink) => void): SearchAnalyzer {
  return {
    id,
    kind,
    analyze(text) {
      const terms: string[] = [];
      visit(text.normalize('NFC'), (term) => { terms.push(term); });
      return terms;
    },
    firstTermAt(text, terms) {
      let first: number | null = null;
      visit(text.normalize('NFC'), (term, at) => {
        if (terms.has(term) && (first === null || at < first)) first = at;
      });
      return first;
    },
  };
}

// @req FR-MEM-017 AC-7
// Rules version 2: words outside Hangul, Han and ASCII, and adverbs, are terms (#300 review H-1);
// the basic analyzer also keeps a word before its particle is taken off (review L-1).
export const KIWI_ANALYZER_ID = 'kiwi-0.25.0/2';
export const BASIC_ANALYZER_ID = 'basic/2';

// @req FR-MEM-017 AC-4
export const PARTICLES: readonly string[] = [
  '은', '는', '이', '가', '을', '를', '의', '에', '로', '으로', '와', '과', '도', '만', '랑', '나',
  '에서', '에게', '한테', '까지', '부터', '처럼', '보다', '이나', '이랑', '이고', '이며', '이다', '이라', '라고', '로서', '로써',
  '으로서', '으로써', '에게서', '이라고', '이라는', '이라면',
];

// @req FR-MEM-017 AC-6
const TERM_MAX = 64;
const QUERY_TERMS_MAX = 32;

const LONGEST_FIRST = [...PARTICLES].sort((a, b) => b.length - a.length);
// @req FR-MEM-017 AC-2
const IDENTIFIER = /[A-Za-z0-9_]+(?:[.-][A-Za-z0-9_]+)*/g;
/** The pieces of an identifier between its dots, underscores and hyphens. */
const IDENTIFIER_PIECE = /[^._-]+/g;
const PARTICLE_AFTER_IDENTIFIER = new RegExp(`^ ?(?:${LONGEST_FIRST.join('|')})(?=[\\s\\p{P}\\p{S}]|$)`, 'u');
// @req FR-MEM-018 AC-9: a word that is only a particle (Kiwi reads a lone 를 as 르/NNG).
const LONE_PARTICLE = new RegExp(`(?<=^|[\\s\\p{P}\\p{S}])(?:${LONGEST_FIRST.join('|')})(?=[\\s\\p{P}\\p{S}]|$)`, 'gu');
const PART_BOUNDARY = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/;
// @req FR-MEM-017 AC-5
const KEPT_TAG = /^(?:NNG|NNP|NR|VV|VA|XR|SH|MAG|SL)/;
/** Kiwi's other-symbol tag: kept only when it holds a letter or a digit (ㅋㅋ, not ★). */
const SYMBOL_TAG = 'SW';
const LIGHT_STEMS = new Set(['하', '되']);
const HAS_WORD = /[\p{L}\p{N}]/u;
const KOREAN_RUN = /[\p{Script=Hangul}\p{Script=Han}]+/gu;
const WORD = /[\p{L}\p{M}\p{N}_]+/gu;
const FOREIGN_LETTER = /[^\P{L}\p{Script=Hangul}\p{Script=Han}A-Za-z]/u;
const PROLONGED_SOUND_MARK = '\u30FC';

type ScriptClass = 'korean' | 'latin' | 'hiragana' | 'katakana' | 'mark' | 'other';

function scriptClass(char: string): ScriptClass {
  if (/[\p{Script=Hangul}\p{Script=Han}]/u.test(char)) return 'korean';
  if (/[\p{Script=Latin}0-9_]/u.test(char)) return 'latin';
  if (/\p{Script=Hiragana}/u.test(char)) return 'hiragana';
  if (char === PROLONGED_SOUND_MARK || /\p{Script=Katakana}/u.test(char)) return 'katakana';
  if (/\p{M}/u.test(char)) return 'mark';
  return 'other';
}

/**
 * #300 review H-1: a word in another script (Cyrillic, Greek, kana, accented Latin) is a lowercase
 * term, split where the script changes; Kiwi tags such words SW or SL or drops them. Hangul and Han
 * stay for the Korean path and plain ASCII stays for the identifier rules.
 */
function splitForeignWords(text: string, emit: TermSink): string {
  return text.replace(WORD, (word: string, offset: number) => {
    if (!FOREIGN_LETTER.test(word)) return word;
    const runs: Array<{ kind: ScriptClass; text: string }> = [];
    for (const char of word) {
      const kind = scriptClass(char);
      const last = runs[runs.length - 1];
      if (last && (kind === last.kind || kind === 'mark')) last.text += char;
      else runs.push({ kind: kind === 'mark' ? 'other' : kind, text: char });
    }
    let at = offset;
    return runs.map((run) => {
      const start = at;
      at += run.text.length;
      if (run.kind === 'korean' || !FOREIGN_LETTER.test(run.text)) return run.text;
      emit(cut(run.text.toLowerCase()), start);
      return ' '.repeat(run.text.length);
    }).join('');
  });
}

const cut = (term: string) => term.slice(0, TERM_MAX);

// @req FR-MEM-017 AC-3
function partTerm(part: string): string {
  const lower = part.toLowerCase();
  return /^[a-z]+$/.test(lower) ? stemmer(lower) : lower;
}

/**
 * Emits the identifier terms of a text and returns the text with each identifier (and its particle) blanked out. Each
 * blank is as long as what it replaces, so an offset in the rest is the same offset in the text.
 */
function splitIdentifiers(input: string, emit: TermSink): string {
  const text = splitForeignWords(input, emit);
  let rest = '';
  let last = 0;
  for (const match of text.matchAll(IDENTIFIER)) {
    const start = match.index ?? 0;
    let end = start + match[0].length;
    const particle = PARTICLE_AFTER_IDENTIFIER.exec(text.slice(end));
    if (particle) end += particle[0].length;
    rest += text.slice(last, start) + ' '.repeat(end - start);
    last = end;
    const parts: Array<[string, number]> = [];
    for (const piece of match[0].matchAll(IDENTIFIER_PIECE)) {
      let at = start + (piece.index ?? 0);
      for (const part of piece[0].split(PART_BOUNDARY)) {
        if (part) parts.push([part, at]);
        at += part.length;
      }
    }
    if (parts.length > 1) emit(cut(match[0].toLowerCase()), start);
    for (const [part, at] of parts) emit(cut(partTerm(part)), at);
  }
  rest += text.slice(last);
  return rest.replace(LONE_PARTICLE, (particle) => ' '.repeat(particle.length));
}

// @req FR-MEM-017 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6
export function createKiwiAnalyzer(tokenize: KoreanTokenizer): SearchAnalyzer {
  return analyzerOf(KIWI_ANALYZER_ID, 'kiwi', (text, emit) => {
    const rest = splitIdentifiers(text, emit);
    if (!HAS_WORD.test(rest)) return;
    for (const token of tokenize(rest)) {
      const symbolWithWord = token.tag === SYMBOL_TAG && HAS_WORD.test(token.str);
      if (!KEPT_TAG.test(token.tag) && !symbolWithWord) continue;
      const term = token.str.normalize('NFC').toLowerCase();
      if (token.tag.startsWith('V') && LIGHT_STEMS.has(term)) continue;
      emit(cut(term), token.position);
    }
  });
}

function stripParticle(word: string): string {
  const particle = LONGEST_FIRST.find((candidate) => word.length > candidate.length && word.endsWith(candidate));
  return particle ? word.slice(0, -particle.length) : word;
}

// @req FR-MEM-020 AC-2
export const basicAnalyzer: SearchAnalyzer = analyzerOf(BASIC_ANALYZER_ID, 'basic', (text, emit) => {
  const rest = splitIdentifiers(text, emit);
  for (const match of rest.matchAll(KOREAN_RUN)) {
    const word = match[0].toLowerCase();
    const stripped = stripParticle(word);
    const at = match.index ?? 0;
    emit(cut(word), at);
    // #300 review L-1: 회의 is also 회 and 회의를 is also 회의, so either query finds both.
    if (stripped !== word) emit(cut(stripped), at);
  }
});

// @req FR-MEM-017 AC-6
export function toQueryTerms(terms: readonly string[]): string[] {
  return [...new Set(terms)].slice(0, QUERY_TERMS_MAX);
}
