// IR-DEC-002: the format and the size limits of a decision request, checked before anything is stored (design D-023,
// D-024, D-025). A failure names where the request went wrong, so the agent can fix it without the user seeing anything.
import { isLongerThan } from './decisionRequestText.js';

/** The tool that teaches the request format; every DECISION_INVALID answer names it. */
export const DECISION_GUIDE_TOOL = 'buildergate.decision.guide';

// @req IR-DEC-002 AC-4 AC-5
export const DECISION_REQUEST_LIMITS = {
  items: 20,
  optionsPerItem: 10,
  minOptions: 2,
  markdownCharacters: 20_000,
  totalBytes: 256 * 1024,
  mermaidBlockBytes: 20 * 1024,
  mermaidBlocks: 10,
} as const;

export const DECISION_ITEM_TYPES = ['single', 'multiple', 'text'] as const;

export type DecisionRequestInvalid = { ok: false; code: 'DECISION_INVALID'; path: string; reason: string; guide: typeof DECISION_GUIDE_TOOL };
export type DecisionRequestTooLarge = { ok: false; code: 'DECISION_TOO_LARGE'; field: string; limit: number; reason: string };
export type DecisionRequestCheck =
  | { ok: true; body: string; replaces: string | null }
  | DecisionRequestInvalid
  | DecisionRequestTooLarge;

type Rec = Record<string, unknown>;

const REQUEST_FIELDS = ['title', 'lang', 'background', 'references', 'items', 'replaces'];
const REFERENCE_FIELDS = ['key', 'title', 'body', 'source'];
const ITEM_FIELDS = ['key', 'type', 'title', 'question', 'detail', 'min', 'max', 'placeholder', 'maxLength', 'allowOther', 'options'];
const OPTION_FIELDS = ['key', 'label', 'description', 'pros', 'cons', 'recommended', 'recommendReason', 'kind'];
/** Item fields that belong to some item types only. */
const TYPE_ONLY_FIELDS: Readonly<Record<string, readonly string[]>> = {
  options: ['single', 'multiple'],
  allowOther: ['single', 'multiple'],
  min: ['multiple'],
  max: ['multiple'],
  placeholder: ['text'],
  maxLength: ['text'],
};

const QUOTE_MARKER = /^ {0,3}>[ \t]?/;
const LIST_MARKER = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+/;
const OPENING_FENCE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** A line with the quote markers in front of it removed, up to max of them, and how many there were. */
function unquote(line: string, max = Infinity): { quotes: number; rest: string } {
  let quotes = 0;
  let rest = line;
  for (let marker = QUOTE_MARKER.exec(rest); marker && quotes < max; marker = QUOTE_MARKER.exec(rest)) {
    quotes += 1;
    rest = rest.slice(marker[0].length);
  }
  return { quotes, rest };
}

const indentOf = (text: string): number => /^[ \t]*/.exec(text)![0].length;

/** The first word of a fence info string with backslash escapes and numeric character references read, lower case. */
function infoWord(info: string): string {
  const word = info.trim().split(/[ \t]/)[0] ?? '';
  return word
    .replace(/&#[xX]([0-9a-fA-F]{1,6});|&#(\d{1,7});/g, (_whole, hex: string | undefined, dec: string | undefined) => {
      const code = hex !== undefined ? parseInt(hex, 16) : Number(dec);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
    })
    .replace(/\\([!-/:-@[-`{-~])/g, '$1')
    .toLowerCase();
}

type OpenFence = { marker: string; mermaid: boolean; quotes: number; column: number; lines: string[] };

// @req IR-DEC-002 AC-4
/**
 * The mermaid diagrams of a markdown text, one string each, as CommonMark would find them closely enough to keep the
 * limits: a fence may sit in quotes and list items; it ends at a fence of the same character at least as long, at the
 * end of its quote or list item, or at the end of the text; a fence inside another code block is text of that block.
 * Where the column of a list item cannot be known, the measure errs on the larger side.
 */
function mermaidDiagrams(markdown: string): string[] {
  const diagrams: string[] = [];
  let open: OpenFence | undefined;
  const close = () => {
    if (open?.mermaid) diagrams.push(open.lines.join('\n'));
    open = undefined;
  };
  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (open) {
      const { quotes, rest } = unquote(line, open.quotes);
      const blank = rest.trim() === '';
      const leftContainer = quotes < open.quotes || (!blank && indentOf(rest) < open.column);
      if (!leftContainer) {
        const content = rest.slice(Math.min(open.column, indentOf(rest)));
        const fence = CLOSING_FENCE.exec(content);
        if (fence && fence[1][0] === open.marker[0] && fence[1].length >= open.marker.length) close();
        else open.lines.push(content);
        continue;
      }
      close();
    }
    const { quotes, rest } = unquote(line);
    let column = 0;
    let body = rest;
    for (let marker = LIST_MARKER.exec(body); marker; marker = LIST_MARKER.exec(body)) {
      column += marker[0].length;
      body = body.slice(marker[0].length);
    }
    const fence = OPENING_FENCE.exec(body);
    if (!fence || (fence[2][0] === '`' && fence[3].includes('`'))) continue;
    const indent = fence[1].length;
    open = {
      marker: fence[2],
      mermaid: infoWord(fence[3]) === 'mermaid',
      quotes,
      column: column > 0 ? column + indent : Math.max(0, indent - 3),
      lines: [],
    };
  }
  close();
  return diagrams;
}

type Refusal = DecisionRequestInvalid | DecisionRequestTooLarge;

const invalid = (path: string, reason: string): DecisionRequestInvalid => ({ ok: false, code: 'DECISION_INVALID', path, reason, guide: DECISION_GUIDE_TOOL });
const tooLarge = (field: string, limit: number, reason: string): DecisionRequestTooLarge => ({ ok: false, code: 'DECISION_TOO_LARGE', field, limit, reason });

const isRecord = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isFilledText = (value: unknown): value is string => isText(value) && value.trim() !== '';
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

// @req IR-DEC-002 AC-3 AC-4 AC-5 AC-8 AC-9
/** The request as it will be stored (its JSON text) and the id it replaces, or the first thing wrong with it. */
export function checkDecisionRequest(request: unknown): DecisionRequestCheck {
  if (!isRecord(request)) return invalid('$', 'the request must be a JSON object');
  const body = JSON.stringify(request);
  const { totalBytes } = DECISION_REQUEST_LIMITS;
  if (Buffer.byteLength(body, 'utf8') > totalBytes) {
    return tooLarge('request', totalBytes, `the request is larger than ${totalBytes} bytes`);
  }
  const problem = new RequestWalk().request(request);
  if (problem) return problem;
  return { ok: true, body, replaces: isText(request.replaces) ? request.replaces : null };
}

/** One pass over a request; the first problem found stops it. */
class RequestWalk {
  private mermaidBlocks = 0;

  request(request: Rec): Refusal | undefined {
    return this.fields(request, REQUEST_FIELDS, '')
      ?? (isFilledText(request.title) ? undefined : invalid('title', 'title is required text'))
      ?? this.optionalText(request, 'lang', '')
      ?? this.markdown(request, 'background', '')
      ?? this.references(request.references)
      ?? this.items(request.items)
      ?? (request.replaces === undefined || isFilledText(request.replaces) ? undefined : invalid('replaces', 'replaces must be the id of an earlier request, like DR-0040'));
  }

  private references(references: unknown): Refusal | undefined {
    if (references === undefined) return undefined;
    if (!Array.isArray(references)) return invalid('references', 'references must be an array');
    for (const [index, reference] of references.entries()) {
      const path = `references[${index}]`;
      if (!isRecord(reference)) return invalid(path, 'a reference must be an object');
      const problem = this.fields(reference, REFERENCE_FIELDS, path)
        ?? (isFilledText(reference.key) ? undefined : invalid(`${path}.key`, 'key is required text'))
        ?? this.optionalText(reference, 'title', path)
        ?? this.optionalText(reference, 'source', path)
        ?? this.markdown(reference, 'body', path);
      if (problem) return problem;
    }
    return undefined;
  }

  private items(items: unknown): Refusal | undefined {
    if (!Array.isArray(items)) return invalid('items', 'items must be an array');
    if (items.length === 0) return invalid('items', 'at least 1 item required');
    const { items: maxItems } = DECISION_REQUEST_LIMITS;
    if (items.length > maxItems) return tooLarge('items', maxItems, `at most ${maxItems} items`);
    const keys = new Set<string>();
    for (const [index, item] of items.entries()) {
      const path = `items[${index}]`;
      if (!isRecord(item)) return invalid(path, 'an item must be an object');
      const problem = this.item(item, path);
      if (problem) return problem;
      if (isText(item.key)) {
        if (keys.has(item.key)) return invalid(`${path}.key`, `the item key ${item.key} is used twice`);
        keys.add(item.key);
      }
    }
    return undefined;
  }

  private item(item: Rec, path: string): Refusal | undefined {
    const type = item.type;
    if (!DECISION_ITEM_TYPES.includes(type as (typeof DECISION_ITEM_TYPES)[number])) {
      return this.fields(item, ITEM_FIELDS, path) ?? invalid(`${path}.type`, `type must be one of ${DECISION_ITEM_TYPES.join(', ')}`);
    }
    const misplaced = Object.keys(TYPE_ONLY_FIELDS).find((field) => item[field] !== undefined && !TYPE_ONLY_FIELDS[field].includes(type as string));
    return this.fields(item, ITEM_FIELDS, path)
      ?? (misplaced ? invalid(`${path}.${misplaced}`, `${misplaced} does not apply to a ${type as string} item`) : undefined)
      ?? this.optionalText(item, 'key', path)
      ?? this.optionalText(item, 'title', path)
      ?? this.optionalText(item, 'question', path)
      ?? (isFilledText(item.title) || isFilledText(item.question) ? undefined : invalid(`${path}.title`, 'an item needs a title or a question'))
      ?? this.markdown(item, 'detail', path)
      ?? this.optionalText(item, 'placeholder', path)
      ?? (item.maxLength === undefined || (isCount(item.maxLength) && item.maxLength > 0) ? undefined : invalid(`${path}.maxLength`, 'maxLength must be a positive integer'))
      ?? (item.allowOther === undefined || typeof item.allowOther === 'boolean' ? undefined : invalid(`${path}.allowOther`, 'allowOther must be true or false'))
      ?? (type === 'text' ? undefined : this.options(item, path));
  }

  private options(item: Rec, path: string): Refusal | undefined {
    const { options } = item;
    const { minOptions, optionsPerItem } = DECISION_REQUEST_LIMITS;
    if (!Array.isArray(options)) return invalid(`${path}.options`, `options must be an array; at least ${minOptions} required`);
    if (options.length < minOptions) return invalid(`${path}.options`, `at least ${minOptions} required`);
    if (options.length > optionsPerItem) return tooLarge(`${path}.options`, optionsPerItem, `at most ${optionsPerItem} options per item`);
    const keys = new Set<string>();
    for (const [index, option] of options.entries()) {
      const at = `${path}.options[${index}]`;
      if (!isRecord(option)) return invalid(at, 'an option must be an object');
      const problem = this.option(option, at);
      if (problem) return problem;
      const key = option.key as string;
      if (keys.has(key)) return invalid(`${at}.key`, `the option key ${key} is used twice in this item`);
      keys.add(key);
    }
    const { min, max } = item;
    if (min !== undefined && !isCount(min)) return invalid(`${path}.min`, 'min must be a whole number');
    if (max !== undefined && !(isCount(max) && max > 0)) return invalid(`${path}.max`, 'max must be a positive whole number');
    if (isCount(min) && min > options.length) return invalid(`${path}.min`, 'min is more than the number of options');
    if (isCount(min) && isCount(max) && min > max) return invalid(`${path}.min`, 'min is more than max');
    return undefined;
  }

  private option(option: Rec, path: string): Refusal | undefined {
    return this.fields(option, OPTION_FIELDS, path)
      ?? (isFilledText(option.key) ? undefined : invalid(`${path}.key`, 'key is required text'))
      ?? (isFilledText(option.label) ? undefined : invalid(`${path}.label`, 'label is required text'))
      ?? this.optionalText(option, 'description', path)
      ?? this.textList(option, 'pros', path)
      ?? this.textList(option, 'cons', path)
      ?? (option.recommended === undefined || typeof option.recommended === 'boolean' ? undefined : invalid(`${path}.recommended`, 'recommended must be true or false'))
      ?? this.optionalText(option, 'recommendReason', path)
      ?? (option.kind === undefined || option.kind === 'decline' ? undefined : invalid(`${path}.kind`, 'kind can only be "decline"'));
  }

  /** additionalProperties false: a field the format does not have is a mistake, not something to ignore. */
  private fields(value: Rec, known: readonly string[], path: string): Refusal | undefined {
    const unknown = Object.keys(value).find((field) => !known.includes(field));
    return unknown === undefined ? undefined : invalid(join(path, unknown), `${unknown} is not a field of the request format`);
  }

  private optionalText(value: Rec, field: string, path: string): Refusal | undefined {
    return value[field] === undefined || isText(value[field]) ? undefined : invalid(join(path, field), `${field} must be text`);
  }

  private textList(value: Rec, field: string, path: string): Refusal | undefined {
    const list = value[field];
    return list === undefined || (Array.isArray(list) && list.every(isText)) ? undefined : invalid(join(path, field), `${field} must be an array of text`);
  }

  // @req IR-DEC-002 AC-4
  private markdown(value: Rec, field: string, path: string): Refusal | undefined {
    const text = value[field];
    const at = join(path, field);
    if (text === undefined) return undefined;
    if (!isText(text)) return invalid(at, `${field} must be markdown text`);
    const { markdownCharacters, mermaidBlockBytes, mermaidBlocks } = DECISION_REQUEST_LIMITS;
    if (isLongerThan(text, markdownCharacters)) return tooLarge(at, markdownCharacters, `at most ${markdownCharacters} characters`);
    for (const diagram of mermaidDiagrams(text)) {
      if (Buffer.byteLength(diagram, 'utf8') > mermaidBlockBytes) {
        return tooLarge(at, mermaidBlockBytes, `a mermaid block is larger than ${mermaidBlockBytes} bytes`);
      }
      this.mermaidBlocks += 1;
      if (this.mermaidBlocks > mermaidBlocks) return tooLarge('mermaid', mermaidBlocks, `at most ${mermaidBlocks} mermaid blocks in a request`);
    }
    return undefined;
  }
}

const join = (path: string, field: string): string => (path === '' ? field : `${path}.${field}`);
