// IR-DEC-002: the format and the size limits of a decision request, checked before anything is stored (design D-023,
// D-024, D-025). A failure names where the request went wrong, so the agent can fix it without the user seeing anything.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { parse, preprocess } from 'micromark';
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

/**
 * Turns off the inline constructs. Code blocks are block structure, which CommonMark settles before it reads any inline
 * text, and some inline constructs (emphasis, links) cost time that grows faster than the text.
 */
const BLOCKS_ONLY = { disable: { null: ['attention', 'autolink', 'codeText', 'htmlText', 'labelStartImage', 'labelStartLink', 'labelEnd'] } };

/**
 * How long one request may spend parsing its markdown. On some shapes (containers reopened on every line, long lazy
 * paragraphs, many setext headings, deep nesting) the parser takes time that grows faster than the text; markdown that
 * does not parse within the budget is measured without parsing.
 */
const PARSE_BUDGET_MS = 200;
/** Characters fed to the parser between two looks at the clock. */
const PARSE_STEP = 256;
/**
 * A line starting with more than 500 characters of quote markers, list markers and white space, which may nest containers
 * over 1,000 deep (a tab can stand for two list levels); the parser closes such nesting at the end of the text in one
 * step whose time grows with the square of the depth, so it is not parsed.
 */
const DEEP_NESTING = /^(?:[ \t>]|(?:[-*+]|\d{1,9}[.)])(?=[ \t]|$)){501}/m;
/** A run of fence characters; every fenced code block opens on a line that holds one. */
const FENCE_RUN = /`{3,}|~{3,}/g;

/** The part of an mdast node the mermaid count reads. */
type MarkdownNode = { type: string; lang?: string | null; value?: string; children?: MarkdownNode[] };

// @req IR-DEC-002 AC-4
/**
 * The mermaid diagrams of a markdown text, one string each, as a CommonMark parser finds them: every code block whose
 * info word, after CommonMark decoding, reads `mermaid` in any letter case. Without parsing, every fence run counts as a
 * diagram as large as the whole text with each tab widened to four spaces, which no diagram in it can outgrow.
 */
function mermaidDiagrams(markdown: string, deadline: number): string[] {
  const fences = markdown.match(FENCE_RUN)?.length ?? 0;
  if (fences === 0) return [];
  if (DEEP_NESTING.test(markdown) || !parsesBefore(markdown, deadline)) {
    const widest = markdown.replaceAll('\t', '    ');
    return Array.from({ length: fences }, () => widest);
  }
  const diagrams: string[] = [];
  const pending: MarkdownNode[] = [fromMarkdown(markdown, { extensions: [BLOCKS_ONLY] })];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === 'code' && node.lang?.toLowerCase() === 'mermaid') diagrams.push(node.value ?? '');
    if (node.children) pending.push(...node.children.slice().reverse());
  }
  return diagrams;
}

/** Whether the markdown parses before the deadline; the parse is fed in steps, so a slow one stops soon after it. */
function parsesBefore(markdown: string, deadline: number): boolean {
  const tokenizer = parse({ extensions: [BLOCKS_ONLY] }).document();
  const toChunks = preprocess();
  for (let at = 0; at < markdown.length; at += PARSE_STEP) {
    if (performance.now() > deadline) return false;
    const step = markdown.slice(at, at + PARSE_STEP);
    tokenizer.write(toChunks(step, undefined, at + PARSE_STEP >= markdown.length));
  }
  return performance.now() <= deadline;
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
  private readonly parseDeadline = performance.now() + PARSE_BUDGET_MS;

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
    for (const diagram of mermaidDiagrams(text, this.parseDeadline)) {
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
