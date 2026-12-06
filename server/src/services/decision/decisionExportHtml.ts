// FR-DEC-001 AC-11: the one builder of the exported decision file. The REST route and the MCP tool both call it; the
// browser only saves the bytes. Pure: record, request, clock value and diagrams are passed in, and nothing is read
// from a file, the network, the clock or a DOM.
import { createHash } from 'node:crypto';
import { DECISION_ITEM_TYPES, isFilledText, textOf } from './decisionRequestText.js';
import type { DecisionFormType } from './decisionDatabase.js';
import type { DecisionExplanationRecord, DecisionRecord } from './DecisionService.js';
import type { DecisionResultAnswer } from './decisionTerminalText.js';
import {
  DECISION_EXPORT_CSS, DECISION_EXPORT_FORM_SCRIPT, DECISION_EXPORT_SCRIPT_CSP_SOURCE, DECISION_EXPORT_STRINGS, decisionExportLang,
  type DecisionExportStrings, type DecisionExportTheme,
} from './decisionExportForm.js';
import { buildDecisionHtmlDocument, decisionBackgroundHtml } from './decisionHtmlFrame.js';
import { escapeHtml, mermaidFencesOf, renderDecisionExportMarkdown, type DecisionExportMarkdownContext, type DecisionExportReference } from './decisionExportMarkdown.js';
import { fillTemplate, type DecisionExportManifest, type DecisionExportManifestItem } from './decisionResultCodec.js';

// @req IR-DEC-006 AC-10
/** The largest exported file, in bytes of UTF-8; a caller refuses a larger one with DECISION_EXPORT_TOO_LARGE. */
export const DECISION_EXPORT_MAX_BYTES = 5 * 1024 * 1024;
// @req SEC-DEC-003 AC-8
/** The largest supplied SVG that is embedded, in bytes of UTF-8. */
export const DECISION_EXPORT_SVG_MAX_BYTES = 1024 * 1024;
const TITLE_MAX_CHARS = 40;

/** A diagram the browser drew and secured; sourceHash is the sha256 (hex) of its mermaid fence source. */
export interface DecisionExportDiagram {
  sourceHash: string;
  svg: string;
}

/** What the sender has chosen so far; shown as marks and text, never filled into the form. */
export interface DecisionExportSenderDraft {
  answers: readonly DecisionResultAnswer[];
  overallNote: string | null;
}

export interface DecisionExportInput {
  record: DecisionRecord;
  /** The parsed request body. */
  request: unknown;
  explanations: readonly DecisionExplanationRecord[];
  senderDraft: DecisionExportSenderDraft | null;
  theme: DecisionExportTheme;
  /** A language tag; without one the request lang decides, else en. */
  lang: unknown;
  /** ISO time the file is saved at, from the caller's clock. */
  savedAt: string;
  diagrams: readonly DecisionExportDiagram[];
}

export interface DecisionExportFile {
  html: string;
  /** The size of html in bytes of UTF-8. */
  bytes: number;
  fileName: string;
  diagrams: { drawn: number; asSource: number };
}

/** Refused by Windows, macOS or Linux file names, C0 and C1 controls, bidi controls and every space. */
const FILE_NAME_UNSAFE = /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩\s]/g;

// @req FR-DEC-016 AC-11
/** DR-<n>-<title>.html, the title cut at 40 code points and every unsafe character written as -. */
export function decisionExportFileName(id: string, title: string): string {
  const cut = [...title].slice(0, TITLE_MAX_CHARS).join('').replace(FILE_NAME_UNSAFE, '-');
  return id.replace(FILE_NAME_UNSAFE, '-') + (cut === '' ? '' : '-' + cut) + '.html';
}

const DENIED_ELEMENT = /<\s*\/?\s*(?:script|foreignObject|image|img|iframe|object|embed|meta|base|link|form|input|button|textarea|select|audio|video)(?![\w:.-])/i;
const EVENT_ATTRIBUTE = /[\s"'/]on[a-z]+\s*=/i;
const HREF = /(?:xlink:)?href\s*=\s*["']?\s*([^"'\s>]*)/gi;
/** An href is taken only when it names an element of the same document. */
const SAME_DOCUMENT_HREF = /^#/;
const OUTSIDE_URL = /url\(\s*(?!["']?#)/i;
const OUTSIDE_CSS = /@import|image-set\(/i;
/** A character reference that can spell part of a CSS address: every numeric one, and the names of ( \ and @. */
const CHARACTER_REFERENCE = /&(?:#x([0-9a-f]+)|#([0-9]+)|(lpar|bsol|commat));?/gi;
const NAMED_CHARACTERS: Readonly<Record<string, string>> = { lpar: '(', bsol: '\\', commat: '@' };
const STYLE_TEXT = /<style(?![\w:.-])[^>]*>([^<]*)/gi;
/** One attribute at lastIndex (sticky) of the attribute text of a tag, as SVG_TAG_TOKEN reads it. */
const TAG_ATTRIBUTE = /\s+([^\s"'<>\/=`]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>=`]+)))?/y;
const SVG_TAG = /<\s*(\/?)\s*svg(?![\w:.-])/gi;
// @req SEC-DEC-003 AC-8
/** Markup that a browser reads to the end of the file, or as raw text, so the form after the diagram would be lost. */
const SWALLOWING = /<!--|<!\[CDATA\[|<\s*\/?\s*(?:plaintext|xmp|noscript|template|noembed|noframes)(?![\w:.-])/i;
/** A title or desc element: a browser reads its content as HTML, so only text is taken there. */
const TEXT_ONLY_ELEMENT = /<\s*(desc|title)(?![\w:.-])([^>]*)>/gi;
const ID_ATTRIBUTE = /[\s"'/]id\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]*))/gi;
/** What the form script looks its own elements up by: ids starting with bgdr- and data-bgdr- attributes. */
const FORM_ID = /^\s*bgdr-/i;
const FORM_DATA_ATTRIBUTE = /[\s"'/]data-bgdr-/i;

/** Whether every title and desc element holds text only and is closed by its own end tag. */
function hasOnlyTextDescriptions(svg: string): boolean {
  for (const open of svg.matchAll(TEXT_ONLY_ELEMENT)) {
    if (open[2].endsWith('/')) continue;
    const close = /^[^<]*<\/(desc|title)\s*>/i.exec(svg.slice(open.index + open[0].length));
    if (!close || close[1].toLowerCase() !== open[1].toLowerCase()) return false;
  }
  return true;
}

/** The text as a browser reads it inside an svg, where character references stand for their characters. */
const decodeReferences = (text: string): string => text.replace(CHARACTER_REFERENCE, (_whole, hex?: string, decimal?: string, name?: string) => {
  if (name !== undefined) return NAMED_CHARACTERS[name.toLowerCase()];
  const code = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(decimal ?? '', 10);
  return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '\ufffd';
});

// @req SEC-DEC-003 AC-2 AC-8
/**
 * Whether CSS of the SVG can name an address outside the file once its character references are read: @import,
 * image-set(, a url( that is not url(#…), or a backslash escape (which can spell any of them) in a style element, a
 * style attribute or an attribute value that calls a function. url(#id) in an attribute stays, as markers need it.
 * Attributes are read tag by tag from the tags already found, so the time stays in step with the size.
 */
function hasOutsideCss(svg: string, tags: readonly RegExpExecArray[]): boolean {
  const decoded = decodeReferences(svg);
  if (OUTSIDE_CSS.test(decoded) || OUTSIDE_URL.test(decoded)) return true;
  for (const style of svg.matchAll(STYLE_TEXT)) if (decodeReferences(style[1]).includes('\\')) return true;
  for (const tag of tags) {
    TAG_ATTRIBUTE.lastIndex = 0;
    for (let attribute = TAG_ATTRIBUTE.exec(tag[3]); attribute !== null; attribute = TAG_ATTRIBUTE.exec(tag[3])) {
      const value = decodeReferences(attribute[2] ?? attribute[3] ?? attribute[4] ?? '');
      if (value.includes('\\') && (attribute[1].toLowerCase() === 'style' || value.includes('('))) return true;
    }
  }
  return false;
}

/** Whether the SVG names an id or an attribute of the form, which would let it stand in for a form element. */
function namesFormElement(svg: string): boolean {
  if (FORM_DATA_ATTRIBUTE.test(svg)) return true;
  for (const id of svg.matchAll(ID_ATTRIBUTE)) {
    const value = id[1] ?? id[2] ?? id[3] ?? '';
    if (FORM_ID.test(value) || value.includes('&')) return true;
  }
  return false;
}

/** Whether the text is exactly one svg element: the outermost svg opens first and closes last. */
function isOneSvgElement(svg: string): boolean {
  if (!/^<svg(?![\w:.-])/i.test(svg) || !/<\/svg>$/i.test(svg)) return false;
  let depth = 0;
  for (const tag of svg.matchAll(SVG_TAG)) {
    depth += tag[1] === '/' ? -1 : 1;
    if (depth === 0 && svg.indexOf('>', tag.index) !== svg.length - 1) return false;
    if (depth < 0) return false;
  }
  return depth === 0;
}

// @req SEC-DEC-003 AC-8
/**
 * Every element a drawn diagram may hold, in lower case as an HTML parser reads tag names. The list is closed: an HTML
 * element name inside an svg ends the svg early, and what follows it is then read as HTML up to the end of the file.
 */
const SVG_ELEMENT_NAMES: ReadonlySet<string> = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'switch', 'view', 'a', 'title', 'desc', 'metadata', 'style',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon', 'text', 'tspan', 'textpath',
  'marker', 'lineargradient', 'radialgradient', 'stop', 'pattern', 'clippath', 'mask', 'filter',
  'feblend', 'fecolormatrix', 'fecomponenttransfer', 'fecomposite', 'feconvolvematrix', 'fediffuselighting', 'fedisplacementmap',
  'fedistantlight', 'fedropshadow', 'feflood', 'fefunca', 'fefuncb', 'fefuncg', 'fefuncr', 'fegaussianblur', 'femerge', 'femergenode',
  'femorphology', 'feoffset', 'fepointlight', 'fespecularlighting', 'fespotlight', 'fetile', 'feturbulence',
]);
// @req SEC-DEC-003 AC-8
/** One tag at lastIndex (sticky): a name, then attributes whose values are whole (both quotes present), then > or />. */
const SVG_TAG_TOKEN = /<(\/?)([A-Za-z][A-Za-z0-9]*)((?:\s+[^\s"'<>\/=`]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=`]+))?)*)\s*(\/?)>/y;

// @req SEC-DEC-003 AC-8
/** Every tag of the text in order, or null when some < does not start a whole tag (an unclosed attribute quote, a comment). */
function svgTagsOf(svg: string): RegExpExecArray[] | null {
  const tags: RegExpExecArray[] = [];
  for (let at = svg.indexOf('<'); at !== -1; at = svg.indexOf('<', at + tags[tags.length - 1][0].length)) {
    SVG_TAG_TOKEN.lastIndex = at;
    const tag = SVG_TAG_TOKEN.exec(svg);
    if (tag === null) return null;
    tags.push(tag);
  }
  return tags;
}

// @req SEC-DEC-003 AC-8
/**
 * Whether the tags are of the closed SVG element list only, each opened element closed by its own end tag in order,
 * so an HTML element is refused.
 */
function isWellNestedSvgMarkup(tags: readonly RegExpExecArray[]): boolean {
  const open: string[] = [];
  for (const tag of tags) {
    const name = tag[2].toLowerCase();
    if (!SVG_ELEMENT_NAMES.has(name)) return false;
    if (tag[1] === '/') {
      if (tag[3] !== '' || tag[4] !== '' || open.pop() !== name) return false;
    } else if (tag[4] === '') {
      open.push(name);
    }
  }
  return open.length === 0;
}

// @req SEC-DEC-003 AC-8
/**
 * The second check of a diagram the browser secured, done without a DOM because the file leaves the machine: one svg
 * element of at most 1 MiB that names no denied element, event attribute, script address, import, href other than a
 * same-document #… one (on any element, a included) or CSS that can reach outside the file, nothing that would swallow the form written after it, no id or attribute the form script looks up, and only
 * well nested tags of the closed SVG element list.
 * A refused diagram is written as its source; nothing in an SVG is ever rewritten.
 */
export function isExportableSvg(svg: unknown): svg is string {
  if (typeof svg !== 'string' || Buffer.byteLength(svg, 'utf8') > DECISION_EXPORT_SVG_MAX_BYTES) return false;
  const text = svg.trim();
  if (!isOneSvgElement(text)) return false;
  if (DENIED_ELEMENT.test(text) || EVENT_ATTRIBUTE.test(text) || /javascript:/i.test(text) || /@import/i.test(text) || OUTSIDE_URL.test(text)) return false;
  for (const href of text.matchAll(HREF)) if (!SAME_DOCUMENT_HREF.test(href[1])) return false;
  if (SWALLOWING.test(text) || !hasOnlyTextDescriptions(text) || namesFormElement(text)) return false;
  const tags = svgTagsOf(text);
  return tags !== null && isWellNestedSvgMarkup(tags) && !hasOutsideCss(text, tags);
}

type Rec = Record<string, unknown>;
const recordOf = (value: unknown): Rec => (typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Rec : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const filled = (value: unknown): string | null => (isFilledText(value) ? value : null);
const wholeNumber = (value: unknown, least: number): number | null => (Number.isInteger(value) && (value as number) >= least ? value as number : null);

interface ExportOption { key: string; label: string; description: string | null; pros: string[]; cons: string[]; recommended: boolean; recommendReason: string | null }
interface ExportItem extends DecisionExportManifestItem { title: string; question: string | null; detail: string | null; placeholder: string | null; choices: ExportOption[] }

function readItems(request: Rec): ExportItem[] {
  return listOf(request.items).map((raw, index): ExportItem => {
    const item = recordOf(raw);
    const type: DecisionFormType = DECISION_ITEM_TYPES.find((candidate) => candidate === item.type) ?? 'text';
    const choices = type === 'text' ? [] : listOf(item.options).map((option): ExportOption => {
      const fields = recordOf(option);
      return {
        key: textOf(fields.key), label: textOf(fields.label), description: filled(fields.description),
        pros: listOf(fields.pros).map(textOf), cons: listOf(fields.cons).map(textOf),
        recommended: fields.recommended === true, recommendReason: filled(fields.recommendReason),
      };
    });
    const title = [item.title, item.question, item.key].map(textOf).find((text) => text.trim() !== '') ?? '#' + (index + 1);
    return {
      no: index + 1,
      key: typeof item.key === 'string' ? item.key : null,
      type,
      min: type === 'multiple' ? wholeNumber(item.min, 1) : null,
      max: type === 'multiple' ? wholeNumber(item.max, 0) : null,
      maxLength: type === 'text' ? wholeNumber(item.maxLength, 1) : null,
      allowOther: type !== 'text' && item.allowOther !== false,
      options: choices.map(({ key, label }) => ({ key, label })),
      title,
      question: filled(item.title) && filled(item.question) ? textOf(item.question) : null,
      detail: filled(item.detail),
      placeholder: filled(item.placeholder),
      choices,
    };
  });
}

function readReferences(request: Rec): DecisionExportReference[] {
  return listOf(request.references).flatMap((raw): DecisionExportReference[] => {
    const fields = recordOf(raw);
    const key = typeof fields.key === 'string' ? fields.key : '';
    if (key.trim() === '') return [];
    return [{ key, title: textOf(fields.title ?? key), body: fields.body === undefined || fields.body === null ? null : textOf(fields.body),
      source: fields.source === undefined || fields.source === null ? null : textOf(fields.source) }];
  });
}

function ruleHint(item: ExportItem, strings: DecisionExportStrings): string {
  if (item.type === 'single') return strings.pickOne;
  if (item.type === 'text') return item.maxLength === null ? '' : fillTemplate(strings.textLimit, { max: item.maxLength });
  const parts = [item.min === null ? '' : fillTemplate(strings.pickAtLeast, { min: item.min }), item.max === null ? '' : fillTemplate(strings.pickAtMost, { max: item.max })].filter((part) => part !== '');
  return parts.length === 0 ? strings.pickSome : parts.join(' ');
}

// @req SEC-DEC-003 AC-5
/** JSON for a script element that is data: <, >, &, U+2028 and U+2029 are written as \uXXXX, so no text closes the element. */
function embeddedJson(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (character) => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0'));
}

const sha256Hex = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Writes the fields of one item: an open form for a pending request, a disabled and filled one for an archive. */
class ItemWriter {
  constructor(
    private readonly strings: DecisionExportStrings,
    private readonly markdown: (text: string) => string,
    private readonly archive: boolean,
  ) {}

  private attributes(on: boolean): string {
    return (this.archive ? ' disabled' : '') + (on ? ' checked' : '');
  }

  // @req FR-DEC-017 AC-3 AC-4 AC-5 AC-6 AC-7
  // @req FR-DEC-016 AC-12
  item(item: ExportItem, current: DecisionResultAnswer | undefined, sender: DecisionResultAnswer | undefined, explanations: readonly DecisionExplanationRecord[]): string {
    const { strings } = this;
    const no = item.no;
    const later = current?.via === 'deferred';
    const hint = ruleHint(item, strings);
    const parts = [
      '<fieldset class="bgdr-item" data-bgdr-item="' + no + '">',
      '<legend>' + no + '. ' + escapeHtml(item.title) + '</legend>',
      item.question === null ? '' : '<p class="bgdr-question">' + escapeHtml(item.question) + '</p>',
      item.detail === null ? '' : '<div class="bgdr-detail">' + this.markdown(item.detail) + '</div>',
      hint === '' ? '' : '<p class="bgdr-hint">' + escapeHtml(hint) + '</p>',
    ];
    if (item.type === 'text') {
      // @req FR-DEC-017 AC-3 AC-9: the form script writes the count of a text item with maxLength into the line under its field.
      const counted = !this.archive && item.maxLength !== null;
      parts.push('<label class="bgdr-field"><span>' + escapeHtml(strings.answer) + '</span><textarea data-bgdr-text="' + no + '" rows="3"'
        + (item.placeholder === null ? '' : ' placeholder="' + escapeHtml(item.placeholder) + '"') + (counted ? ' aria-describedby="bgdr-count-' + no + '"' : '') + this.attributes(false) + '>'
        + escapeHtml(this.archive ? textOf(current?.text) : '') + '</textarea></label>');
      if (counted) parts.push('<p class="bgdr-count" id="bgdr-count-' + no + '" data-bgdr-count="' + no + '" role="status"></p>');
      if (isFilledText(sender?.text)) parts.push('<p class="bgdr-sender-note">' + escapeHtml(strings.senderWrote + sender.text) + '</p>');
    } else {
      const kind = item.type === 'single' ? 'radio' : 'checkbox';
      for (const option of item.choices) {
        parts.push('<div class="bgdr-option"><label><input type="' + kind + '" name="bgdr-i' + no + '" value="' + escapeHtml(option.key) + '" data-bgdr-option="' + no + '"'
          + this.attributes(this.archive && !later && current?.selectedOptionKeys.includes(option.key) === true) + '> <span class="bgdr-option-label">' + escapeHtml(option.label) + '</span></label>'
          + (option.recommended ? ' <span class="bgdr-badge">' + escapeHtml(strings.recommended) + '</span>' : '')
          + (option.recommended && option.recommendReason !== null ? ' <span class="bgdr-reason">' + escapeHtml(option.recommendReason) + '</span>' : '')
          + (sender?.selectedOptionKeys.includes(option.key) ? ' <span class="bgdr-sender">' + escapeHtml(strings.senderChoice) + '</span>' : '')
          + (option.description === null ? '' : '<div class="bgdr-option-description">' + this.markdown(option.description) + '</div>')
          + (option.pros.length === 0 ? '' : '<ul class="bgdr-pros">' + option.pros.map((pro) => '<li>' + escapeHtml('+ ' + pro) + '</li>').join('') + '</ul>')
          + (option.cons.length === 0 ? '' : '<ul class="bgdr-cons">' + option.cons.map((con) => '<li>' + escapeHtml('− ' + con) + '</li>').join('') + '</ul>')
          + '</div>');
      }
      if (item.allowOther) {
        const own = this.archive && !later ? textOf(current?.otherText) : '';
        const label = escapeHtml(strings.writeOwn);
        parts.push('<div class="bgdr-option"><label><input type="' + kind + '" name="bgdr-i' + no + '" value="" data-bgdr-other="' + no + '"' + this.attributes(own !== '') + '> <span>' + label + '</span></label>'
          + '<input type="text" data-bgdr-other-text="' + no + '" aria-label="' + label + ' (' + no + ')"' + (own === '' ? '' : ' value="' + escapeHtml(own) + '"') + this.attributes(false) + '></div>');
      }
      if (isFilledText(sender?.otherText)) parts.push('<p class="bgdr-sender-note">' + escapeHtml(strings.senderWrote + sender.otherText) + '</p>');
    }
    parts.push('<label class="bgdr-later"><input type="checkbox" data-bgdr-later="' + no + '"' + this.attributes(this.archive && later) + '> <span>' + escapeHtml(strings.later) + '</span></label>');
    if (isFilledText(sender?.note)) parts.push('<p class="bgdr-sender-note">' + escapeHtml(strings.senderNote + sender.note) + '</p>');
    parts.push('<label class="bgdr-field"><span>' + escapeHtml(strings.note) + (this.archive ? '' : ' <small class="bgdr-hint">' + escapeHtml(strings.noteHint) + '</small>') + '</span><textarea data-bgdr-note="' + no
      + '" rows="2"' + this.attributes(false) + '>' + escapeHtml(this.archive ? textOf(current?.note) : '') + '</textarea></label>');
    if (explanations.length > 0) {
      parts.push('<div class="bgdr-explanations"><h3>' + escapeHtml(strings.explanations) + '</h3>' + explanations.map((entry) => '<div class="bgdr-qa"><p class="bgdr-q">'
        + escapeHtml(entry.question.trim() !== '' ? entry.question : entry.askedAt === null ? strings.agentNote : strings.wholeItem) + '</p>'
        + entry.answers.map((answer) => '<div class="bgdr-a">' + this.markdown(answer.body) + '</div>').join('') + '</div>').join('') + '</div>');
    }
    parts.push('</fieldset>');
    return parts.filter((part) => part !== '').join('\n');
  }

  // @req FR-DEC-017 AC-5 AC-6 AC-8 AC-11 AC-12
  // @req FR-DEC-016 AC-12
  /** The overall note, and for a pending request the name field, the status line and the two result buttons. */
  closing(overallNote: string | null, sender: DecisionExportSenderDraft | null): string {
    const { strings } = this;
    const overall = '<label class="bgdr-field"><span>' + escapeHtml(strings.overallNote) + '</span><textarea id="bgdr-overall" rows="3"' + this.attributes(false) + '>'
      + escapeHtml(this.archive ? textOf(overallNote) : '') + '</textarea></label>';
    const senderOverall = isFilledText(sender?.overallNote) ? '<p class="bgdr-sender-note">' + escapeHtml(strings.senderOverallNote + sender.overallNote) + '</p>\n' : '';
    if (this.archive) return '<section class="bgdr-result">\n' + overall + '\n</section>';
    return [
      '<section class="bgdr-result">',
      senderOverall + overall,
      '<label class="bgdr-field"><span>' + escapeHtml(strings.name) + ' <small class="bgdr-hint">' + escapeHtml(strings.nameHint) + '</small></span><input type="text" id="bgdr-name" autocomplete="name" required aria-describedby="bgdr-status"></label>',
      '<p id="bgdr-status" role="status"></p>',
      '<div class="bgdr-actions"><button type="button" id="bgdr-copy" class="bgdr-primary" disabled>' + escapeHtml(strings.copy) + '</button>'
        + '<button type="button" id="bgdr-save" class="bgdr-secondary" disabled>' + escapeHtml(strings.save) + '</button></div>',
      '<textarea id="bgdr-result" rows="6" aria-label="' + escapeHtml(strings.resultText) + '" readonly hidden></textarea>',
      '</section>',
    ].join('\n');
  }
}

// @req FR-DEC-001 AC-11
// @req SEC-DEC-003 AC-1 AC-2 AC-3 AC-5 AC-8
// @req IR-DEC-006 AC-12
/**
 * The exported document of one request: a CSP that lets only the fixed form script run, one style, the static body,
 * the request data as a JSON block and that script. Agent text reaches the file as escaped HTML or as that JSON only.
 */
export function buildDecisionExportHtml(input: DecisionExportInput): DecisionExportFile {
  const { record, senderDraft, theme, savedAt } = input;
  const request = recordOf(input.request);
  const lang = decisionExportLang(input.lang, request.lang, undefined);
  const strings = DECISION_EXPORT_STRINGS[lang];
  const title = textOf(request.title);
  const items = readItems(request);
  const references = readReferences(request);
  const archive = record.status !== 'pending';
  const explanations = input.explanations.filter((entry) => entry.itemNo >= 1 && entry.itemNo <= items.length);
  const background = filled(request.background);
  // @req FR-DEC-017 AC-15 SEC-DEC-003 AC-2: the one frame of the file, script-less whatever the sender allowed.
  const backgroundHtml = decisionBackgroundHtml(request);

  const markdownTexts = [
    ...(background === null ? [] : [background]),
    ...items.flatMap((item) => [...(item.detail === null ? [] : [item.detail]), ...item.choices.flatMap((option) => (option.description === null ? [] : [option.description]))]),
    ...references.flatMap((reference) => (reference.body === null ? [] : [reference.body])),
    ...explanations.flatMap((entry) => entry.answers.map((answer) => answer.body)),
  ];
  const fenceCount = markdownTexts.reduce((total, text) => total + mermaidFencesOf(text).length, 0);
  const accepted = new Map<string, string>();
  for (const diagram of input.diagrams.slice(0, fenceCount)) {
    if (typeof diagram?.sourceHash !== 'string' || !isExportableSvg(diagram.svg)) continue;
    const hash = diagram.sourceHash.toLowerCase();
    if (!accepted.has(hash)) accepted.set(hash, diagram.svg.trim());
  }
  const diagrams = { drawn: 0, asSource: 0 };
  const context: DecisionExportMarkdownContext = {
    references,
    strings,
    diagram: (source) => {
      const svg = accepted.get(sha256Hex(source)) ?? null;
      if (svg === null) diagrams.asSource += 1;
      else diagrams.drawn += 1;
      return svg;
    },
  };
  const markdown = (text: string): string => renderDecisionExportMarkdown(text, context);

  const manifest: DecisionExportManifest = {
    v: 1, id: record.id, hash: record.docHash, title, lang, savedAt,
    items: items.map(({ no, key, type, min, max, maxLength, allowOther, options }) => ({ no, key, type, min, max, maxLength, allowOther, options })),
    labels: strings.labels,
  };
  const current = archive ? record.answers : [];
  const writer = new ItemWriter(strings, markdown, archive);
  const body = [
    '<header class="bgdr-notice">' + (archive ? '<p>' + escapeHtml(strings.archiveNotice) + '</p>' : strings.notice.map((line) => '<p>' + escapeHtml(line) + '</p>').join('')) + '</header>',
    '<h1>' + escapeHtml(record.id + ' · ' + title) + '</h1>',
    '<p class="bgdr-meta">' + escapeHtml(strings.savedAt + ' ' + savedAt) + '</p>',
    background === null && backgroundHtml === null ? '' : '<section class="bgdr-background"><h2>' + escapeHtml(strings.background) + '</h2>'
      + (background === null ? '' : markdown(background))
      + (backgroundHtml === null ? '' : '<iframe class="bgdr-background-html" sandbox="" title="' + escapeHtml(strings.backgroundHtmlTitle) + '" srcdoc="'
        + escapeHtml(buildDecisionHtmlDocument(backgroundHtml, { scripts: false, theme })) + '"></iframe>')
      + '</section>',
    ...items.map((item) => writer.item(item, current.find((answer) => answer.itemNo === item.no), senderDraft?.answers.find((answer) => answer.itemNo === item.no),
      explanations.filter((entry) => entry.itemNo === item.no))),
    writer.closing(record.overallNote, archive ? null : senderDraft),
  ].filter((part) => part !== '').join('\n');

  const html = [
    '<!doctype html>',
    '<html lang="' + lang + '" data-decision-theme="' + theme + '">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; script-src ' + DECISION_EXPORT_SCRIPT_CSP_SOURCE + '; img-src data:; base-uri \'none\'; form-action \'none\'">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + escapeHtml(record.id + ' ' + title) + '</title>',
    '<style>' + DECISION_EXPORT_CSS[theme] + '</style>',
    '</head>',
    '<body>',
    body,
    '<script type="application/json" id="bgdr-request">' + embeddedJson(manifest) + '</script>',
    '<script>' + DECISION_EXPORT_FORM_SCRIPT + '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
  return { html, bytes: Buffer.byteLength(html, 'utf8'), fileName: decisionExportFileName(record.id, title), diagrams };
}
