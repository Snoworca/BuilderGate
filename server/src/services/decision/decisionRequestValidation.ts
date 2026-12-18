// IR-DEC-002: the format and the size limits of a decision request, checked before anything is stored (design D-023,
// D-024, D-025). A failure names where the request went wrong, so the agent can fix it without the user seeing anything.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { DECISION_ITEM_TYPES, isFilledText, isLongerThan } from './decisionRequestText.js';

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
  /** IR-DEC-002 AC-15: the HTML background, counted in UTF-8 bytes and not as a markdown field. */
  backgroundHtmlBytes: 131_072,
  /** IR-DEC-002 AC-3: what the agent will do once the decision arrives, counted in code points. */
  followUpCharacters: 500,
} as const;

export { DECISION_ITEM_TYPES };

export type DecisionRequestInvalid = { ok: false; code: 'DECISION_INVALID'; path: string; reason: string; guide: typeof DECISION_GUIDE_TOOL };
export type DecisionRequestTooLarge = { ok: false; code: 'DECISION_TOO_LARGE'; field: string; limit: number; reason: string };
export type DecisionRequestCheck =
  | { ok: true; body: string; replaces: string | null }
  | DecisionRequestInvalid
  | DecisionRequestTooLarge;

type Rec = Record<string, unknown>;

const REQUEST_FIELDS = ['title', 'lang', 'background', 'backgroundHtml', 'references', 'items', 'replaces', 'followUp'];
/** The fields of a reference, in a request and in an explanation answer alike. */
export const DECISION_REFERENCE_FIELDS = ['key', 'title', 'body', 'source'] as const;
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

/** A run of fence characters; every fenced code block opens on a line that holds one. */
const FENCE_RUN = /`{3,}|~{3,}/;

// @req IR-DEC-002 AC-4
/**
 * Limits on the shape of markdown, counted in one pass over its text before it is parsed, so the time a request takes
 * to check is bounded by its text and not by the clock. On some shapes the parser takes time that grows faster than
 * the text: a list item after another, a quote that opens, a setext underline or a lazy line each makes it go back over
 * what it holds of the field. The weight of a line is that work: the lines and markers before it in its field (times
 * its depth for a list or quote line), or before it in its paragraph for a lazy line. Ordinary documents (2,750 slices of
 * 20,000 characters from READMEs and design documents) have at most 1,044 lines, 4 levels and a weight of 239,338 a
 * field, and the 13 heaviest weigh 1,692,252 together; 12 fields of 19,000 characters of headings, short lists and code
 * blocks have 20,808 lines and a weight of 2,356,200 together.
 */
const MARKDOWN_SHAPE_LIMITS = {
  /** List and quote levels open on one line, counting the list items its indentation puts it in. */
  depth: 8,
  linesPerField: 3_000,
  linesPerRequest: 25_000,
  weightPerRequest: 3_000_000,
} as const;

const TAB = 9;
const LINE_FEED = 10;
const CARRIAGE_RETURN = 13;
const SPACE = 32;
const RIGHT_PAREN = 41;
const NUMBER_SIGN = 35;
const ASTERISK = 42;
const PLUS = 43;
const DASH = 45;
const DOT = 46;
const SLASH = 47;
const LESS_THAN = 60;
const EQUALS = 61;
const GREATER_THAN = 62;
const QUESTION_MARK = 63;
const EXCLAMATION_MARK = 33;
const BACKTICK = 96;
const TILDE = 126;
const DIGIT_0 = 48;
const DIGIT_9 = 57;

const isGap = (code: number): boolean => code === SPACE || code === TAB;
/** The column after a character of white space: one further for a space, the next multiple of four for a tab. */
const columnAfter = (column: number, code: number): number => (code === TAB ? column + 4 - (column % 4) : column + 1);
const isDigit = (code: number): boolean => code >= DIGIT_0 && code <= DIGIT_9;

/** A list item a line opens, placed in its frame: the line for an item in no quote, else the text after the last quote marker before it. */
interface OpenedItem {
  /** How many quote markers come before the item on its line. */
  frame: number;
  /** The columns from the start of the frame to the marker and to the content. */
  marker: number;
  content: number;
}

/** The quote and list markers that start a line, read with tabs widened to the next multiple of four columns. */
interface ContainerPrefix {
  quotes: number;
  items: OpenedItem[];
  /**
   * The columns of white space in front of each marker that an open list item may reach over: each quote marker up to
   * the first list marker, and that list marker. A list item an earlier line opened holds a marker of this line only
   * when its content starts within one of these gaps, and a marker after the first list marker is held by none. The
   * gap at index n lies in the frame after n quote markers.
   */
  gaps: number[];
  /** The column of the first character that is not white space; -1 for a line of white space. */
  textColumn: number;
  /** Where the text after the markers starts. */
  rest: number;
}

function containerPrefix(markdown: string, start: number, end: number): ContainerPrefix {
  const prefix: ContainerPrefix = { quotes: 0, items: [], gaps: [], textColumn: -1, rest: start };
  let column = 0;
  /** The column after the last quote marker and its one optional column of white space. */
  let quoteEnd = 0;
  let listed = false;
  let at = start;
  while (at < end) {
    const code = markdown.charCodeAt(at);
    if (code === SPACE || code === TAB) {
      column = columnAfter(column, code);
      at += 1;
      continue;
    }
    if (prefix.textColumn < 0) prefix.textColumn = column;
    if (code === GREATER_THAN) {
      if (!listed) prefix.gaps.push(column - quoteEnd);
      prefix.quotes += 1;
      column += 1;
      at += 1;
      quoteEnd = at < end && isGap(markdown.charCodeAt(at)) ? column + 1 : column;
      continue;
    }
    const width = listMarkerWidth(markdown, at, end);
    if (width === 0) break;
    const marker = Math.max(column - quoteEnd, 0);
    const content = listContentColumn(markdown, at + width, end, column + width);
    if (!listed) prefix.gaps.push(marker);
    listed = true;
    prefix.items.push({ frame: prefix.quotes, marker, content: Math.max(content - quoteEnd, 0) });
    column += width;
    at += width;
  }
  prefix.rest = at;
  return prefix;
}

/**
 * The column a list item puts its content at: that of the text after its marker when 1 to 4 columns of white space
 * come between, and one column after the marker when the rest of the line is blank or further away (indented code).
 */
function listContentColumn(markdown: string, at: number, end: number, markerEnd: number): number {
  let column = markerEnd;
  let next = at;
  while (next < end && isGap(markdown.charCodeAt(next))) {
    column = columnAfter(column, markdown.charCodeAt(next));
    next += 1;
  }
  return next >= end || column - markerEnd > 4 ? markerEnd + 1 : column;
}

// @req IR-DEC-002 AC-14
/**
 * The list items the lines so far may leave open in one frame, as the ascending content columns their markers put them
 * at. The frame is the line itself for the items in no quote, and for the others the text after the quote marker that
 * holds them, whose column may differ from line to line. An item leaves only where it is sure to be closed, so the
 * items really open are always among them.
 */
class OpenListItems {
  private readonly columns: number[] = [];
  /** For each content column, the least marker column of the items that have it. */
  private readonly markers: number[] = [];

  add(content: number, marker: number): void {
    let at = this.columns.length;
    while (at > 0 && this.columns[at - 1] > content) at -= 1;
    if (this.columns[at - 1] === content) {
      this.markers[at - 1] = Math.min(this.markers[at - 1], marker);
    } else {
      this.columns.splice(at, 0, content);
      this.markers.splice(at, 0, marker);
    }
  }

  /** Closes the items whose content starts beyond a column. */
  closeBeyond(column: number): void {
    while (this.columns.length > 0 && this.columns[this.columns.length - 1] > column) {
      this.columns.pop();
      this.markers.pop();
    }
  }

  closeAll(): void {
    this.columns.length = 0;
    this.markers.length = 0;
  }

  hasBeyond(column: number): boolean {
    return this.columns.length > 0 && this.columns[this.columns.length - 1] > column;
  }

  /** Whether an item has its marker before a column and its content beyond it. */
  spans(column: number): boolean {
    for (let at = this.columns.length - 1; at >= 0 && this.columns[at] > column; at -= 1) {
      if (this.markers[at] < column) return true;
    }
    return false;
  }

  /**
   * The most items that can hold a marker a number of columns in, one inside the other: each has its content at or
   * before that column, and at least two columns (a marker and a space) after the content of the item that holds it.
   */
  deepestAround(column: number): number {
    let count = 0;
    let last = -2;
    for (const content of this.columns) {
      if (content > column) break;
      if (content >= last + 2) {
        count += 1;
        last = content;
      }
    }
    return count;
  }
}

// @req IR-DEC-002 AC-13 AC-14
/**
 * The list items the lines so far may leave open, a frame for each number of quote markers that hold them, and the
 * lines that are sure to close some: no line they close is a lazy line, and each starts a block CommonMark cannot read
 * as the text of a paragraph.
 */
class OpenFrames {
  private readonly frames: OpenListItems[] = [];

  frame(quotes: number): OpenListItems {
    while (this.frames.length <= quotes) this.frames.push(new OpenListItems());
    return this.frames[quotes];
  }

  /** Closes the items in more quote markers than a number. */
  closeDeeper(quotes: number): void {
    for (let at = quotes + 1; at < this.frames.length; at += 1) this.frames[at].closeAll();
  }

  /**
   * Closes what the markers of a line close. A quote marker at most 3 columns in is a quote marker whatever is open,
   * so the items of its frame that start beyond it are closed. A list marker at most 3 columns in starts an item, or
   * is text of a paragraph that every open quote and item holds, where nothing is open beyond it: either way the
   * items of its frame beyond it and every item in more quote markers are closed. Further in it may be text 4 columns
   * into an item, a lazy line that closes nothing, but then an open item beyond it has its marker before it: with no
   * such item the close is safe on either reading.
   */
  closeByMarkers(prefix: ContainerPrefix): void {
    const leadQuotes = prefix.items.length > 0 ? prefix.gaps.length - 1 : prefix.gaps.length;
    for (let at = 0; at < leadQuotes; at += 1) {
      if (prefix.gaps[at] > 3) return;
      this.frame(at).closeBeyond(prefix.gaps[at]);
    }
    if (prefix.items.length === 0) return;
    const gap = prefix.gaps[leadQuotes];
    const frame = this.frame(leadQuotes);
    if (gap <= 3) {
      frame.closeBeyond(gap);
      this.closeDeeper(leadQuotes);
    } else if (!frame.spans(gap)) {
      frame.closeBeyond(gap);
    }
  }
}

/** The length of the list marker at a position (-, *, + or up to nine digits and . or ) before white space or the line end), or 0. */
function listMarkerWidth(markdown: string, at: number, end: number): number {
  const code = markdown.charCodeAt(at);
  let width = 0;
  if (code === DASH || code === ASTERISK || code === PLUS) width = 1;
  else if (isDigit(code)) {
    let digits = 1;
    while (digits < 9 && at + digits < end && isDigit(markdown.charCodeAt(at + digits))) digits += 1;
    const after = markdown.charCodeAt(at + digits);
    if (at + digits < end && (after === DOT || after === RIGHT_PAREN)) width = digits + 1;
  }
  return width > 0 && (at + width >= end || isGap(markdown.charCodeAt(at + width))) ? width : 0;
}

/** Whether an ATX heading starts at a position: 1 to 6 number signs, then white space or the line end. */
function isHeading(markdown: string, at: number, end: number): boolean {
  const run = runLength(markdown, at, end, NUMBER_SIGN);
  return run >= 1 && run <= 6 && (at + run >= end || isGap(markdown.charCodeAt(at + run)));
}

/** Whether the text from a position to the line end is a setext underline: a run of = or of - and white space. */
function isUnderline(markdown: string, at: number, end: number): boolean {
  const mark = markdown.charCodeAt(at);
  if (at >= end || (mark !== EQUALS && mark !== DASH)) return false;
  let next = at + runLength(markdown, at, end, mark);
  while (next < end && isGap(markdown.charCodeAt(next))) next += 1;
  return next >= end;
}

// @req IR-DEC-002 AC-14
/**
 * A fenced code block the shape count is sure of: on every reading CommonMark can make of the line of its fence, no
 * line taken as inside it opens a list item or a quote after the quote markers that hold the block. Any other fence is
 * left to be counted as if its lines were markdown, which never counts less than is there.
 */
interface OpenFence {
  /** The fence character, a backtick or a tilde. */
  mark: number;
  /** How many of them open the block; the closing run is at least as long. */
  length: number;
  /** The column of each quote marker in front of the fence; a line inside the block has the same ones. */
  quoteColumns: number[];
  /**
   * The least and the most columns between the last quote marker and the content of the list item or quote that holds
   * the block. A line inside is indented at least the most, and a closing run at most 3 columns more than the least.
   */
  holderLeast: number;
  holderMost: number;
}

/** The line of a fence: the block it opens and where the line puts it. */
interface FenceOpening extends OpenFence {
  /** The column of the first list marker of the line, or of the fence when it has none. */
  anchor: number;
  /** The columns of white space in front of the anchor, after the quote markers that lead the line. */
  anchorIndent: number;
  /** How many quote markers lead the line, in front of the anchor. */
  leadQuotes: number;
}

/** The quote markers that lead a line, up to a limit, and what follows them. */
interface QuoteLead {
  columns: number[];
  /** The columns of white space in front of each marker. */
  gaps: number[];
  /** The columns of white space between the last marker (after its one optional space) and the text. */
  indent: number;
  /** The column of the text. */
  restColumn: number;
  /** Where the text starts. */
  rest: number;
}

// @req IR-DEC-002 AC-14
/**
 * The leading quote markers of a line, at most limit of them, read as CommonMark is sure to read them: each at most 3
 * columns in from where the one before left off. Undefined when a marker is further in or is followed by a tab, since
 * what such a line belongs to depends on the list items that are open.
 */
function quoteLead(markdown: string, start: number, end: number, limit: number): QuoteLead | undefined {
  const columns: number[] = [];
  const gaps: number[] = [];
  let column = 0;
  let at = start;
  for (;;) {
    const from = column;
    while (at < end && isGap(markdown.charCodeAt(at))) {
      column = columnAfter(column, markdown.charCodeAt(at));
      at += 1;
    }
    if (at >= end || markdown.charCodeAt(at) !== GREATER_THAN || columns.length >= limit) return { columns, gaps, indent: column - from, restColumn: column, rest: at };
    if (column - from > 3) return undefined;
    columns.push(column);
    gaps.push(column - from);
    column += 1;
    at += 1;
    if (at < end && markdown.charCodeAt(at) === TAB) return undefined;
    if (at < end && markdown.charCodeAt(at) === SPACE) {
      column += 1;
      at += 1;
    }
  }
}

/** The length of the run of one character at a position. */
function runLength(markdown: string, at: number, end: number, mark: number): number {
  let next = at;
  while (next < end && markdown.charCodeAt(next) === mark) next += 1;
  return next - at;
}

// @req IR-DEC-002 AC-14
/**
 * The fence that starts at a position: three or more backticks or tildes, a backtick fence with no backtick in the rest
 * of its line. Every fenced code block opens with one, right after the quote and list markers of its line.
 */
function fenceAt(markdown: string, at: number, end: number): { mark: number; length: number } | undefined {
  const mark = markdown.charCodeAt(at);
  if (at >= end || (mark !== BACKTICK && mark !== TILDE)) return undefined;
  const length = runLength(markdown, at, end, mark);
  if (length < 3 || (mark === BACKTICK && markdown.slice(at + length, end).includes('`'))) return undefined;
  return { mark, length };
}

/** Whether the list marker at a position starts an item even right after a paragraph line: a bullet, or the number 1. */
function interruptsParagraph(markdown: string, at: number, width: number): boolean {
  return width === 1 || (width === 2 && markdown.charCodeAt(at) === DIGIT_0 + 1);
}

// @req IR-DEC-002 AC-14
/**
 * The fenced code block a line opens, when the count can be sure of its lines: quote markers, each at most 3 columns
 * in, then either the fence or list markers that start an item wherever a list can start (a bullet or the number 1,
 * with 1 to 4 spaces after it), each with quote markers after it or none, and the fence. The fence or the first list
 * marker (the anchor) may be indented any distance: 4 columns or more are either the content column of an open list
 * item, where the fence opens a block, or text, where the lines indented as far are text as well. Undefined for a line
 * the count cannot be sure of.
 */
function fenceOpening(markdown: string, start: number, end: number): FenceOpening | undefined {
  const quoteColumns: number[] = [];
  let column = 0;
  let at = start;
  /** The column after the last quote marker and its one optional space. */
  let quoteEnd = 0;
  let anchor = -1;
  let anchorIndent = 0;
  let leadQuotes = 0;
  /** What the last marker read is: a quote marker before any list marker, a list marker, or a quote marker after one. */
  let last: 'lead' | 'item' | 'quote' = 'lead';
  for (;;) {
    const from = column;
    while (at < end && isGap(markdown.charCodeAt(at))) {
      column = columnAfter(column, markdown.charCodeAt(at));
      at += 1;
    }
    if (at >= end) return undefined;
    const indent = column - from;
    const run = fenceAt(markdown, at, end);
    if (run) {
      if (anchor < 0) {
        anchor = column;
        anchorIndent = indent;
        leadQuotes = quoteColumns.length;
      } else if (indent > 3) return undefined;
      const holderMost = last === 'quote' ? 0 : column - quoteEnd;
      const holderLeast = last === 'lead' ? Math.max(holderMost - 3, 0) : holderMost;
      return { ...run, quoteColumns, holderLeast, holderMost, anchor, anchorIndent, leadQuotes };
    }
    if (markdown.charCodeAt(at) === GREATER_THAN) {
      if (indent > 3) return undefined;
      quoteColumns.push(column);
      column += 1;
      at += 1;
      if (at < end && markdown.charCodeAt(at) === TAB) return undefined;
      if (at < end && markdown.charCodeAt(at) === SPACE) {
        column += 1;
        at += 1;
      }
      quoteEnd = column;
      if (last !== 'lead') last = 'quote';
      continue;
    }
    const width = listMarkerWidth(markdown, at, end);
    if (width === 0 || !interruptsParagraph(markdown, at, width)) return undefined;
    if (anchor < 0) {
      anchor = column;
      anchorIndent = indent;
      leadQuotes = quoteColumns.length;
    } else if (indent > 3) return undefined;
    column += width;
    at += width;
    let gap = 0;
    while (at < end && markdown.charCodeAt(at) === SPACE) {
      gap += 1;
      at += 1;
    }
    if (at >= end || gap < 1 || gap > 4 || markdown.charCodeAt(at) === TAB) return undefined;
    column += gap;
    last = 'item';
  }
}

// @req IR-DEC-002 AC-14
/**
 * What a line is to the fenced block open above it: a line inside it, the line that closes it, or a line the count
 * cannot be sure of. A line with other quote markers or less indentation may end the item or the quote that holds the
 * block, and a closing run indented more than 3 columns may be code or not by the list item it sits in.
 */
function fenceLine(markdown: string, end: number, fence: OpenFence, lead: QuoteLead | undefined): 'inside' | 'closes' | 'unsure' {
  if (!lead || lead.columns.length !== fence.quoteColumns.length || lead.columns.some((column, index) => column !== fence.quoteColumns[index])) return 'unsure';
  if (lead.rest >= end) return 'inside';
  if (lead.indent < fence.holderMost) return 'unsure';
  const run = markdown.charCodeAt(lead.rest) === fence.mark ? runLength(markdown, lead.rest, end, fence.mark) : 0;
  let after = lead.rest + run;
  while (after < end && isGap(markdown.charCodeAt(after))) after += 1;
  if (run < fence.length || after < end) return 'inside';
  if (lead.indent <= fence.holderLeast + 3) return 'closes';
  return lead.indent <= fence.holderMost + 3 ? 'unsure' : 'inside';
}

const HTML_UNTIL_END_TAG = /^(?:script|pre|style|textarea)/i;
const isLetter = (code: number): boolean => (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

// @req IR-DEC-002 AC-14
/**
 * What a line that starts with < may leave open: an HTML block that lasts to the next blank line ('block'), one that
 * lasts to an end mark that may be many blank lines away ('open-ended'), or nothing. A fence run inside an HTML block
 * opens no code block, so the count takes no fence while one may be open. A comment whose end mark is on the line of
 * its start leaves nothing open: the block it starts ends with that line.
 */
function htmlStart(markdown: string, at: number, end: number): 'block' | 'open-ended' | undefined {
  const next = at + 1 < end ? markdown.charCodeAt(at + 1) : 0;
  if (next === EXCLAMATION_MARK && markdown.startsWith('<!--', at) && markdown.slice(at + 2, end).includes('-->')) return undefined;
  if (next === EXCLAMATION_MARK || next === QUESTION_MARK) return 'open-ended';
  if (next === SLASH) return 'block';
  if (!isLetter(next)) return undefined;
  return HTML_UNTIL_END_TAG.test(markdown.slice(at + 1, Math.min(end, at + 9))) ? 'open-ended' : 'block';
}

/** What the shape limits have counted of a request so far, across its markdown fields. */
interface MarkdownTally { lines: number; weight: number }

/** What is checked as one whole: a decision request, or an agent's answer to an explanation question (IR-DEC-004). */
type CheckedWhole = 'request' | 'answer';
const WHOLE_PHRASE = { request: 'a request', answer: 'an answer' } satisfies Record<CheckedWhole, string>;

// @req IR-DEC-002 AC-4
// @req IR-DEC-002 AC-14
/**
 * How much of the markdown, from its start, keeps within the shape limits with the request's tally so far, and the
 * refusal for the first line that does not. Adds what fits to the tally. On a line inside a fenced code block the
 * count is sure of, only the quote markers that hold the block are counted: the markers after them are code.
 */
function fitMarkdownShape(markdown: string, field: string, tally: MarkdownTally, whole: CheckedWhole): { fits: number; refusal?: DecisionRequestTooLarge } {
  const { depth: maxDepth, linesPerField, linesPerRequest, weightPerRequest } = MARKDOWN_SHAPE_LIMITS;
  const open = new OpenFrames();
  let lines = 0;
  let weight = 0;
  let before = 0;
  let paragraph = 0;
  let inContainer = false;
  let fence: OpenFence | undefined;
  /** Set once a line leaves the count unsure whether a fenced block is open; from there every line is counted as markdown. */
  let fencesOff = false;
  /** An HTML block may be open, up to the next blank line. */
  let html = false;
  /** The line before is white space alone, which ends every paragraph: the line after it cannot be a lazy line. */
  let afterBlankLine = false;
  for (let start = 0; start < markdown.length;) {
    let end = start;
    while (end < markdown.length && markdown.charCodeAt(end) !== LINE_FEED && markdown.charCodeAt(end) !== CARRIAGE_RETURN) end += 1;
    lines += 1;
    let prefix = containerPrefix(markdown, start, end);
    const whiteSpace = prefix.textColumn < 0;
    // A blank line closes every quote, and the line after it closes the list items it is not indented into: it is
    // no lazy line.
    if (!fence && afterBlankLine && !whiteSpace) {
      open.closeDeeper(0);
      open.frame(0).closeBeyond(prefix.textColumn);
    }
    const markerCount = prefix.quotes + prefix.items.length;
    if (!fence && markerCount > 0 && markerCount <= maxDepth) {
      open.closeByMarkers(prefix);
    } else if (!fence && markerCount === 0 && prefix.textColumn >= 0 && prefix.textColumn <= 3 && isHeading(markdown, prefix.rest, end)) {
      // A heading at most 3 columns in is a heading whatever is open, and closes all it is not indented into.
      open.closeDeeper(0);
      open.frame(0).closeBeyond(prefix.textColumn);
    }
    afterBlankLine = whiteSpace;
    if (fence) {
      const lead = quoteLead(markdown, start, end, fence.quoteColumns.length);
      const line = fenceLine(markdown, end, fence, lead);
      if (lead && line !== 'unsure') {
        prefix = { quotes: lead.columns.length, items: [], gaps: lead.gaps, textColumn: prefix.textColumn, rest: lead.rest };
      } else {
        fencesOff = true;
      }
      if (line !== 'inside') fence = undefined;
    } else if (!fencesOff) {
      if (whiteSpace) {
        html = false;
      } else if (prefix.rest >= end) {
        // A line of markers alone opens no fence and ends no HTML block.
      } else if (markdown.charCodeAt(prefix.rest) === LESS_THAN) {
        const opens = htmlStart(markdown, prefix.rest, end);
        if (opens === 'open-ended') fencesOff = true;
        else if (opens === 'block') html = true;
      } else if (fenceAt(markdown, prefix.rest, end)) {
        // A fence the count is not sure of (where an HTML block may be open, after a marker it cannot place, or
        // indented further while a list item may be open beyond it) may open a block all the same; nothing after it
        // is taken as code, since its end cannot be told either.
        const opened = html ? undefined : fenceOpening(markdown, start, end);
        if (opened && opened.anchorIndent <= 3) {
          // The anchor starts a block at its column, which closes every list item of its frame whose content starts
          // further in and every item in more quote markers.
          open.frame(opened.leadQuotes).closeBeyond(opened.anchorIndent);
          open.closeDeeper(opened.leadQuotes);
          fence = opened;
        } else if (opened && !open.frame(opened.leadQuotes).hasBeyond(opened.anchorIndent)) {
          fence = opened;
        } else {
          fencesOff = true;
        }
      }
    }
    const markers = prefix.quotes + prefix.items.length;
    const blank = prefix.rest >= end;
    let depth = 0;
    if (markers > 0) {
      depth = markers;
      // A line of more markers than the limit is refused below; its markers are not looked at further.
      if (markers <= maxDepth) {
        prefix.gaps.forEach((gap, index) => {
          depth += open.frame(index).deepestAround(gap);
        });
        for (const item of prefix.items) open.frame(item.frame).add(item.content, item.marker);
      }
    }
    const lazy = !blank && markers === 0 && inContainer;
    const lineWeight = depth * before + (!blank && isUnderline(markdown, prefix.rest, end) ? before : 0) + (lazy ? paragraph : 0);
    let refusal;
    if (depth > maxDepth) refusal = tooLarge(field, maxDepth, `markdown nests deeper than ${maxDepth} levels of lists and quotes`);
    else if (lines > linesPerField) refusal = tooLarge(field, linesPerField, `markdown of more than ${linesPerField} lines`);
    else if (tally.lines + lines > linesPerRequest) refusal = tooLarge(whole, linesPerRequest, `more than ${linesPerRequest} lines of markdown in ${WHOLE_PHRASE[whole]}`);
    else if (tally.weight + weight + lineWeight > weightPerRequest) {
      refusal = tooLarge(whole, weightPerRequest, `list and quote lines, setext underlines and lazy lines weigh more than ${weightPerRequest} in ${WHOLE_PHRASE[whole]} (a line weighs the lines and markers before it in its field, times its depth for a list or quote line)`);
    }
    if (refusal) {
      tally.lines += lines - 1;
      tally.weight += weight;
      return { fits: start, refusal };
    }
    weight += lineWeight;
    before += 1 + markers;
    if (blank) {
      paragraph = 0;
      inContainer = false;
    } else {
      paragraph += 1 + markers;
      inContainer ||= markers > 0 || prefix.textColumn >= 2;
    }
    start = markdown.charCodeAt(end) === CARRIAGE_RETURN && markdown.charCodeAt(end + 1) === LINE_FEED ? end + 2 : end + 1;
  }
  tally.lines += lines;
  tally.weight += weight;
  return { fits: markdown.length };
}

/** The part of an mdast node the mermaid count reads. */
type MarkdownNode = { type: string; lang?: string | null; value?: string; children?: MarkdownNode[] };

// @req IR-DEC-002 AC-4
/**
 * The mermaid diagrams of a markdown text, one string each, as a CommonMark parser finds them: every code block whose
 * info word, after CommonMark decoding, reads `mermaid` in any letter case. Text without a fence run holds no code block
 * that a fence opens, so it is not parsed. The caller holds the text to the markdown and shape limits, which bound the
 * time the parse takes.
 */
function mermaidDiagrams(markdown: string): string[] {
  if (!FENCE_RUN.test(markdown)) return [];
  const diagrams: string[] = [];
  const pending: MarkdownNode[] = [fromMarkdown(markdown, { extensions: [BLOCKS_ONLY] })];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === 'code' && node.lang?.toLowerCase() === 'mermaid') diagrams.push(node.value ?? '');
    if (node.children) pending.push(...node.children.slice().reverse());
  }
  return diagrams;
}

type Refusal = DecisionRequestInvalid | DecisionRequestTooLarge;

const invalid = (path: string, reason: string): DecisionRequestInvalid => ({ ok: false, code: 'DECISION_INVALID', path, reason, guide: DECISION_GUIDE_TOOL });
const tooLarge = (field: string, limit: number, reason: string): DecisionRequestTooLarge => ({ ok: false, code: 'DECISION_TOO_LARGE', field, limit, reason });

const isRecord = (value: unknown): value is Rec => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0;

// @req IR-DEC-002 AC-3 AC-4 AC-5 AC-8 AC-9
/** The request as it will be stored (its JSON text) and the id it replaces, or the first thing wrong with it. */
export function checkDecisionRequest(request: unknown): DecisionRequestCheck {
  if (!isRecord(request)) return invalid('$', 'the request must be a JSON object');
  const body = JSON.stringify(request);
  const walk = new RequestWalk('request');
  const problem = oversize(body, 'request') ?? walk.request(request) ?? walk.shapeRefusal;
  if (problem) return problem;
  return { ok: true, body, replaces: isText(request.replaces) ? request.replaces : null };
}

// @req IR-DEC-004 AC-6
/**
 * The first thing wrong with the markdown and references of an agent's answer to an explanation question, checked as
 * the background and references of a request are (D-024) and named as the explain arguments: the mermaid limits, the
 * shape limits and the size of the whole answer.
 */
export function checkDecisionAnswer(answer: { markdown: string; references?: unknown }): DecisionRequestInvalid | DecisionRequestTooLarge | undefined {
  const walk = new RequestWalk('answer');
  return oversize(JSON.stringify(answer), 'answer') ?? walk.markdownAndReferences(answer, 'markdown') ?? walk.shapeRefusal;
}

// @req IR-DEC-002 AC-15
/** The HTML background is kept as the agent wrote it: only its type, a NUL and its size in bytes are checked. */
function backgroundHtmlRefusal(html: unknown): Refusal | undefined {
  if (html === undefined) return undefined;
  if (typeof html !== 'string') return invalid('backgroundHtml', 'backgroundHtml must be a string of HTML');
  if (html.includes('\u0000')) return invalid('backgroundHtml', 'backgroundHtml must not hold a NUL character');
  const { backgroundHtmlBytes } = DECISION_REQUEST_LIMITS;
  return Buffer.byteLength(html, 'utf8') > backgroundHtmlBytes
    ? tooLarge('backgroundHtml', backgroundHtmlBytes, `backgroundHtml is larger than ${backgroundHtmlBytes} bytes`)
    : undefined;
}

// @req IR-DEC-002 AC-3
/** The follow-up is one plain string, at most followUpCharacters code points. */
function followUpRefusal(followUp: unknown): Refusal | undefined {
  if (followUp === undefined) return undefined;
  if (!isText(followUp)) return invalid('followUp', 'followUp must be text');
  const { followUpCharacters } = DECISION_REQUEST_LIMITS;
  return isLongerThan(followUp, followUpCharacters)
    ? tooLarge('followUp', followUpCharacters, `followUp is longer than ${followUpCharacters} characters`)
    : undefined;
}

/** The size refusal of a whole request or answer, by the bytes of its JSON text. */
function oversize(json: string, whole: CheckedWhole): DecisionRequestTooLarge | undefined {
  const { totalBytes } = DECISION_REQUEST_LIMITS;
  return Buffer.byteLength(json, 'utf8') > totalBytes ? tooLarge(whole, totalBytes, `the ${whole} is larger than ${totalBytes} bytes`) : undefined;
}

/** One pass over a request; the first problem found stops it, and a shape limit is reported when it finds nothing else. */
class RequestWalk {
  private mermaidBlocks = 0;
  private readonly markdownRead: MarkdownTally = { lines: 0, weight: 0 };
  /**
   * The first shape limit the markdown went over. The walk goes on and reports anything else it finds first: the part
   * of each field within the limits is still parsed, and a mermaid limit that part breaks holds for the whole text,
   * since CommonMark settles a block from the lines up to it.
   */
  shapeRefusal: DecisionRequestTooLarge | undefined;

  constructor(private readonly whole: CheckedWhole) {}

  request(request: Rec): Refusal | undefined {
    return this.fields(request, REQUEST_FIELDS, '')
      ?? (isFilledText(request.title) ? undefined : invalid('title', 'title is required text'))
      ?? this.optionalText(request, 'lang', '')
      ?? this.markdownAndReferences(request, 'background')
      ?? backgroundHtmlRefusal(request.backgroundHtml)
      ?? followUpRefusal(request.followUp)
      ?? this.items(request.items)
      ?? (request.replaces === undefined || isFilledText(request.replaces) ? undefined : invalid('replaces', 'replaces must be the id of an earlier request, like DR-0040'));
  }

  /** The markdown field of a request or an answer, then the references it cites. */
  markdownAndReferences(value: Rec, field: string): Refusal | undefined {
    return this.markdown(value, field, '') ?? this.references(value.references);
  }

  private references(references: unknown): Refusal | undefined {
    if (references === undefined) return undefined;
    if (!Array.isArray(references)) return invalid('references', 'references must be an array');
    for (const [index, reference] of references.entries()) {
      const path = `references[${index}]`;
      if (!isRecord(reference)) return invalid(path, 'a reference must be an object');
      const problem = this.fields(reference, DECISION_REFERENCE_FIELDS, path)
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
    const shape = fitMarkdownShape(text, at, this.markdownRead, this.whole);
    this.shapeRefusal ??= shape.refusal;
    for (const diagram of mermaidDiagrams(text.slice(0, shape.fits))) {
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


// @req FR-DEC-023 AC-5 AC-7
/** A refusal naming the JSON path of what is wrong, as checkDecisionRequest names one. */
export const decisionInvalidAt = (path: string, reason: string): DecisionRequestInvalid => invalid(path, reason);

// @req FR-DEC-023 AC-5
/** The revise operations, each with the only arguments it takes. */
const REVISE_OPERATION_FIELDS: Readonly<Record<string, readonly string[]>> = {
  addOptions: ['op', 'item', 'options'],
  editOption: ['op', 'item', 'option', 'set'],
  removeOption: ['op', 'item', 'option'],
  addItems: ['op', 'items'],
  editItem: ['op', 'item', 'set'],
  editBackground: ['op', 'background'],
};
const OPTION_EDIT_FIELDS = ['label', 'description', 'pros', 'cons', 'recommended', 'recommendReason'];
const ITEM_EDIT_FIELDS = ['question', 'detail'];

// @req FR-DEC-023 AC-1 AC-7
/** A revised request, with the options the revise took away and the path of the operation that removed each. */
export type DecisionRevised =
  | { ok: true; request: Rec; removed: Array<{ itemNo: number; optionKey: string; path: string }> }
  | DecisionRequestInvalid;

// @req FR-DEC-023 AC-5 AC-6 AC-7
/**
 * Applies the revise operations to a copy of the request: options and items are added at the end only, an option is
 * named by its key and an item by its number from 1, and only the offered fields can be set (null removes one). Keys,
 * order, types, min and max cannot change. An item the revise leaves below the minimum of options is refused naming the
 * last option the revise removed from it, whatever the order of the operations; everything else about the merged request
 * is for checkDecisionRequest.
 */
export function applyDecisionRevise(request: unknown, operations: unknown): DecisionRevised {
  if (!Array.isArray(operations) || operations.length === 0) return invalid('operations', 'operations must be a list of at least one revise operation');
  const revised = JSON.parse(JSON.stringify(isRecord(request) ? request : {})) as Rec;
  const items = Array.isArray(revised.items) ? revised.items as Rec[] : [];
  revised.items = items;
  const removed: Array<{ itemNo: number; optionKey: string; path: string }> = [];
  for (const [index, operation] of operations.entries()) {
    const at = 'operations[' + index + ']';
    if (!isRecord(operation)) return invalid(at, 'a revise operation must be an object');
    const fields = REVISE_OPERATION_FIELDS[String(operation.op)];
    if (typeof operation.op !== 'string' || fields === undefined) {
      return invalid(join(at, 'op'), 'op must be one of ' + Object.keys(REVISE_OPERATION_FIELDS).join(', '));
    }
    const extra = Object.keys(operation).find((key) => !fields.includes(key));
    if (extra !== undefined) return invalid(join(at, extra), extra + ' is not an argument of ' + operation.op);
    const refused = applyOperation(revised, items, operation, at, removed);
    if (refused) return refused;
  }
  const short = [...removed].reverse().find((entry) => optionsOf(items[entry.itemNo - 1]).length < DECISION_REQUEST_LIMITS.minOptions);
  if (short !== undefined) {
    return invalid(short.path, 'removing option ' + short.optionKey + ' leaves item ' + String(short.itemNo) + ' with fewer than ' + DECISION_REQUEST_LIMITS.minOptions + ' options');
  }
  return { ok: true, request: revised, removed };
}

const optionsOf = (item: Rec | undefined): Rec[] => (item !== undefined && Array.isArray(item.options) ? item.options as Rec[] : []);

function applyOperation(revised: Rec, items: Rec[], operation: Rec, at: string, removed: Array<{ itemNo: number; optionKey: string; path: string }>): DecisionRequestInvalid | undefined {
  if (operation.op === 'editBackground') {
    if (operation.background !== null && !isText(operation.background)) return invalid(join(at, 'background'), 'background must be text, or null to remove it');
    if (operation.background === null) delete revised.background;
    else revised.background = operation.background;
    return undefined;
  }
  if (operation.op === 'addItems') {
    if (!Array.isArray(operation.items) || operation.items.length === 0) return invalid(join(at, 'items'), 'items must be a list of at least one item');
    items.push(...(operation.items as Rec[]));
    return undefined;
  }
  const itemNo = operation.item;
  const item = Number.isInteger(itemNo) ? items[(itemNo as number) - 1] : undefined;
  if (!isRecord(item)) return invalid(join(at, 'item'), 'item must be the number of an item of the request, from 1');
  if (operation.op === 'editItem') return setFields(item, operation.set, ITEM_EDIT_FIELDS, join(at, 'set'));
  if (!Array.isArray(item.options) || item.type === 'text') return invalid(join(at, 'item'), 'item ' + String(itemNo) + ' has no options');
  const options = item.options as Rec[];
  if (operation.op === 'addOptions') {
    if (!Array.isArray(operation.options) || operation.options.length === 0) return invalid(join(at, 'options'), 'options must be a list of at least one option');
    // @req FR-DEC-023 AC-6 AC-7: a key this revise removed stays removed, so no draft choice can point at a new option.
    const back = operation.options.findIndex((option) => isRecord(option) && removed.some((entry) => entry.itemNo === itemNo && entry.optionKey === option.key));
    if (back >= 0) {
      return invalid(join(at, `options[${back}].key`), `option ${String((operation.options[back] as Rec).key)} was removed by this revise and cannot be added back`);
    }
    options.push(...(operation.options as Rec[]));
    return undefined;
  }
  const position = options.findIndex((option) => isRecord(option) && option.key === operation.option);
  if (position < 0) return invalid(join(at, 'option'), 'option must be the key of an option of item ' + String(itemNo));
  if (operation.op === 'editOption') return setFields(options[position], operation.set, OPTION_EDIT_FIELDS, join(at, 'set'));
  options.splice(position, 1);
  removed.push({ itemNo: itemNo as number, optionKey: String(operation.option), path: join(at, 'option') });
  return undefined;
}

function setFields(target: Rec, set: unknown, allowed: readonly string[], at: string): DecisionRequestInvalid | undefined {
  if (!isRecord(set) || Object.keys(set).length === 0) return invalid(at, 'set must name at least one of ' + allowed.join(', '));
  const extra = Object.keys(set).find((key) => !allowed.includes(key));
  if (extra !== undefined) return invalid(join(at, extra), extra + ' cannot be changed by a revise; only ' + allowed.join(', ') + ' can');
  for (const [field, value] of Object.entries(set)) {
    if (value === null) delete target[field];
    else target[field] = value;
  }
  return undefined;
}

// @req FR-DEC-023 AC-11
/** One change between two versions of a request; an edit carries only the fields that differ, absent ones as null. */
export interface DecisionBodyChange {
  target: 'background' | 'item' | 'option';
  kind: 'added' | 'edited' | 'removed';
  itemNo?: number;
  optionKey?: string;
  before: Rec | null;
  after: Rec | null;
}

const differingFields = (before: Rec, after: Rec, fields: readonly string[]): { before: Rec; after: Rec } | undefined => {
  const changed = fields.filter((field) => JSON.stringify(before[field] ?? null) !== JSON.stringify(after[field] ?? null));
  if (changed.length === 0) return undefined;
  return {
    before: Object.fromEntries(changed.map((field) => [field, before[field] ?? null])),
    after: Object.fromEntries(changed.map((field) => [field, after[field] ?? null])),
  };
};

// @req FR-DEC-023 AC-11
/**
 * What changed from one version of a request to another: the background, then item by item (paired by position, a
 * revise only appends) its question and detail and its options (paired by key: edited and removed in the earlier
 * order, then added), then the added items.
 */
export function decisionChanges(earlier: unknown, later: unknown): DecisionBodyChange[] {
  const before = isRecord(earlier) ? earlier : {};
  const after = isRecord(later) ? later : {};
  const changes: DecisionBodyChange[] = [];
  const background = differingFields(before, after, ['background']);
  if (background) changes.push({ target: 'background', kind: 'edited', ...background });
  const beforeItems = Array.isArray(before.items) ? before.items.filter(isRecord) : [];
  const afterItems = Array.isArray(after.items) ? after.items.filter(isRecord) : [];
  for (const [index, item] of afterItems.entries()) {
    const itemNo = index + 1;
    const earlierItem = beforeItems[index];
    if (earlierItem === undefined) {
      changes.push({ target: 'item', kind: 'added', itemNo, before: null, after: item });
      continue;
    }
    const edited = differingFields(earlierItem, item, ITEM_EDIT_FIELDS);
    if (edited) changes.push({ target: 'item', kind: 'edited', itemNo, ...edited });
    const earlierOptions = optionsOf(earlierItem).filter(isRecord);
    const options = optionsOf(item).filter(isRecord);
    for (const option of earlierOptions) {
      const optionKey = String(option.key);
      const now = options.find((candidate) => candidate.key === option.key);
      if (now === undefined) {
        changes.push({ target: 'option', kind: 'removed', itemNo, optionKey, before: option, after: null });
        continue;
      }
      const editedOption = differingFields(option, now, OPTION_EDIT_FIELDS);
      if (editedOption) changes.push({ target: 'option', kind: 'edited', itemNo, optionKey, ...editedOption });
    }
    for (const option of options) {
      if (!earlierOptions.some((candidate) => candidate.key === option.key)) {
        changes.push({ target: 'option', kind: 'added', itemNo, optionKey: String(option.key), before: null, after: option });
      }
    }
  }
  return changes;
}
