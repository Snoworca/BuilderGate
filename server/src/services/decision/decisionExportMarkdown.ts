// SEC-DEC-003 AC-6 AC-7: agent markdown as static HTML for the exported decision file. The mdast of fromMarkdown with the
// GFM extensions is written node by node; every text and attribute value is escaped, so the result holds no markup an
// agent wrote. Pure: no file, network, clock or DOM.
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import type { DecisionExportStrings } from './decisionExportForm.js';

export interface DecisionExportReference {
  key: string;
  title: string;
  body: string | null;
  source: string | null;
}

/** One context is one document: across every text rendered with it, the body of a reference is written once. */
export interface DecisionExportMarkdownContext {
  /** The request's references; their keys in the text become details and summary pairs. */
  references: readonly DecisionExportReference[];
  strings: Pick<DecisionExportStrings, 'image' | 'diagram' | 'diagramSource' | 'referenceSource'>;
  /** The accepted SVG of a mermaid fence source, or null to write the source. Absent: every fence is source. */
  diagram?: (source: string) => string | null;
}

interface MdNode {
  type: string;
  value?: string;
  children?: MdNode[];
  url?: string;
  title?: string | null;
  alt?: string | null;
  lang?: string | null;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  checked?: boolean | null;
  align?: Array<string | null> | null;
}

const ESCAPES: Readonly<Record<string, string>> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
/** Text or an attribute value as HTML text. */
export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (character) => ESCAPES[character]);

const MERMAID = 'mermaid';
/** The deepest quote and list nesting that is parsed; the first deeper line and all after it are written as text. */
const MAX_BLOCK_DEPTH = 50;
/** The deepest node of the parsed tree that is written as elements; a deeper node is written as its text. */
const MAX_NODE_DEPTH = 256;
/** At lastIndex (sticky): the indentation, quote marks and list markers a line starts with. */
const BLOCK_PREFIX = /(?:[ \t]|>|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t]))*/y;

/** The most quote and list levels the line at `from` can open: one per mark, and one per two columns of indentation. */
function blockDepthAt(text: string, from: number): number {
  BLOCK_PREFIX.lastIndex = from;
  const prefix = BLOCK_PREFIX.exec(text)?.[0] ?? '';
  let columns = 0;
  let marks = 0;
  for (const character of prefix) {
    if (character === ' ') columns += 1;
    else if (character === '\t') columns += 4;
    else if (character < '0' || character > '9') marks += 1;
  }
  return marks + Math.floor(columns / 2);
}

interface BoundedParse {
  tree: MdNode;
  /** The source from the first line nested beyond MAX_BLOCK_DEPTH, which is not parsed; null when no line is. */
  rest: string | null;
}

// @req SEC-DEC-003 AC-6
/** The one parse: the parser's time grows with the nesting, so the text is cut before the first line nested too deep. */
function parse(text: string): BoundedParse {
  let cut = -1;
  for (let from = 0; from < text.length && cut < 0; from = text.indexOf('\n', from) + 1 || text.length) {
    if (blockDepthAt(text, from) > MAX_BLOCK_DEPTH) cut = from;
  }
  const source = cut < 0 ? text : text.slice(0, cut);
  return { tree: fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as MdNode, rest: cut < 0 ? null : text.slice(cut) };
}

// @req IR-DEC-006 AC-12
/** The source of every mermaid fence of a markdown text that the serializer writes as a fence, as the server finds it. */
export function mermaidFencesOf(text: string): string[] {
  const found: string[] = [];
  const open: Array<{ node: MdNode; depth: number }> = [{ node: parse(text).tree, depth: 0 }];
  for (let entry = open.pop(); entry; entry = open.pop()) {
    const { node, depth } = entry;
    if (node.type === 'code' && node.lang === MERMAID) found.push(node.value ?? '');
    const children = depth < MAX_NODE_DEPTH ? node.children ?? [] : [];
    for (let index = children.length - 1; index >= 0; index -= 1) open.push({ node: children[index], depth: depth + 1 });
  }
  return found;
}

const TOKEN_CHAR = /[\p{L}\p{N}_-]/u;
const UNSPACED_SCRIPT = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const joinsToken = (left: string, right: string): boolean =>
  TOKEN_CHAR.test(left) && TOKEN_CHAR.test(right) && UNSPACED_SCRIPT.test(left) === UNSPACED_SCRIPT.test(right);
const charAt = (text: string, index: number): string => (index >= text.length ? '' : String.fromCodePoint(text.codePointAt(index) ?? 0));
function charBefore(text: string, index: number): string {
  if (index === 0) return '';
  const low = text.charCodeAt(index - 1);
  const start = low >= 0xdc00 && low <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  return String.fromCodePoint(text.codePointAt(start) ?? 0);
}

type TextPiece = { text: string } | { key: string };

// @req SEC-DEC-003 AC-6
/**
 * The split rule of the window's splitReferenceText (frontend decisionReferences.ts): an exact match whose neighbours
 * do not join the key into a longer token, the longest key winning.
 */
function splitAtReferenceKeys(text: string, keys: readonly string[]): TextPiece[] {
  const pieces: TextPiece[] = [];
  let plainFrom = 0;
  let index = 0;
  while (index < text.length) {
    const before = charBefore(text, index);
    const key = keys.find((candidate) => {
      if (!text.startsWith(candidate, index)) return false;
      if (before !== '' && joinsToken(before, charAt(candidate, 0))) return false;
      const after = charAt(text, index + candidate.length);
      return after === '' || !joinsToken(charBefore(candidate, candidate.length), after);
    });
    if (key === undefined) {
      index += 1;
      continue;
    }
    if (index > plainFrom) pieces.push({ text: text.slice(plainFrom, index) });
    pieces.push({ key });
    index += key.length;
    plainFrom = index;
  }
  if (plainFrom < text.length) pieces.push({ text: text.slice(plainFrom) });
  return pieces;
}

const isWebLink = (url: string): boolean => /^https?:\/\//i.test(url);
const ALIGNMENTS = ['left', 'right', 'center'];
const BLOCK_PARENTS = new Set(['root', 'blockquote', 'listItem']);

/** The text of a node no rule knows: its value, else the text of its children. No recursion, so no depth overflows the stack. */
function plainText(root: MdNode): string {
  const parts: string[] = [];
  const open: MdNode[] = [root];
  for (let node = open.pop(); node; node = open.pop()) {
    if (node.value !== undefined) parts.push(node.value);
    else for (let index = (node.children?.length ?? 0) - 1; index >= 0; index -= 1) open.push((node.children ?? [])[index]);
  }
  return parts.join('');
}

/** The reference keys whose body is already written, by context (one context is one document). */
const bodiesWritten = new WeakMap<DecisionExportMarkdownContext, Set<string>>();

class Serializer {
  private readonly byKey: Map<string, DecisionExportReference>;
  /** Longest first, so the longest key wins where keys overlap. */
  private readonly keys: string[];
  /** The references written so far; a paragraph that gained one is written as a div, which may hold details. */
  private written = 0;

  constructor(private readonly context: DecisionExportMarkdownContext, private readonly nested: boolean) {
    this.byKey = new Map(context.references.filter((reference) => reference.key.trim() !== '').map((reference) => [reference.key, reference]));
    this.keys = [...this.byKey.keys()].sort((a, b) => b.length - a.length);
  }

  // @req SEC-DEC-003 AC-6
  /** A whole markdown text: its parsed part as elements, then the part nested too deep to parse as escaped text. */
  document(text: string): string {
    const { tree, rest } = parse(text);
    const parsed = this.one(tree, 'root', false, 0);
    if (rest === null) return parsed;
    return (parsed === '' ? '' : parsed + '\n') + '<pre><code>' + escapeHtml(rest) + '</code></pre>';
  }

  private all(nodes: readonly MdNode[] | undefined, parent: string, keepText: boolean, depth: number): string {
    return (nodes ?? []).map((node) => this.one(node, parent, keepText, depth)).join(BLOCK_PARENTS.has(parent) ? '\n' : '');
  }

  // @req SEC-DEC-003 AC-6: raw html, every node type no rule knows and a node nested beyond the bound are escaped text.
  private asText(node: MdNode, parent: string): string {
    const text = escapeHtml(plainText(node));
    return BLOCK_PARENTS.has(parent) && text !== '' ? '<p>' + text + '</p>' : text;
  }

  // @req SEC-DEC-003 AC-6 AC-7
  private one(node: MdNode, parent: string, keepText: boolean, depth: number): string {
    if (depth > MAX_NODE_DEPTH) return this.asText(node, parent);
    const inner = (keep = keepText): string => this.all(node.children, node.type, keep, depth + 1);
    switch (node.type) {
      case 'root': return inner();
      case 'text': return this.text(node.value ?? '', keepText);
      case 'paragraph': {
        const before = this.written;
        const content = inner();
        return this.written > before ? '<div class="bgdr-p">' + content + '</div>' : '<p>' + content + '</p>';
      }
      case 'heading': {
        const level = Math.min(6, Math.max(1, node.depth ?? 1) + 1);
        return '<h' + level + '>' + inner() + '</h' + level + '>';
      }
      case 'emphasis': return '<em>' + inner() + '</em>';
      case 'strong': return '<strong>' + inner() + '</strong>';
      case 'delete': return '<del>' + inner() + '</del>';
      case 'inlineCode': return '<code>' + escapeHtml(node.value ?? '') + '</code>';
      case 'break': return '<br>';
      case 'thematicBreak': return '<hr>';
      case 'blockquote': return '<blockquote>' + inner() + '</blockquote>';
      case 'list': {
        if (!node.ordered) return '<ul>' + inner() + '</ul>';
        const start = Number.isInteger(node.start) && node.start !== 1 ? ' start="' + node.start + '"' : '';
        return '<ol' + start + '>' + inner() + '</ol>';
      }
      case 'listItem': return '<li>' + (typeof node.checked === 'boolean' ? (node.checked ? '[x] ' : '[ ] ') : '') + inner() + '</li>';
      case 'code': return node.lang === MERMAID ? this.mermaid(node.value ?? '') : '<pre><code>' + escapeHtml(node.value ?? '') + '</code></pre>';
      case 'link': {
        const url = node.url ?? '';
        if (!isWebLink(url)) return '<span class="bgdr-link">' + inner(true) + '</span>';
        const title = node.title ? ' title="' + escapeHtml(node.title) + '"' : '';
        return '<a href="' + escapeHtml(url) + '"' + title + ' target="_blank" rel="noopener noreferrer">' + inner(true) + '</a>';
      }
      case 'image': return '<span class="bgdr-image">' + escapeHtml([this.context.strings.image, node.alt ?? '', node.url ?? ''].filter((part) => part !== '').join(' ')) + '</span>';
      case 'table': return this.table(node, depth);
      default: return this.asText(node, parent);
    }
  }

  private table(node: MdNode, depth: number): string {
    const rows = node.children ?? [];
    const row = (cells: MdNode, tag: 'th' | 'td'): string => '<tr>' + (cells.children ?? []).map((cell, column) => {
      const align = node.align?.[column];
      const style = align && ALIGNMENTS.includes(align) ? ' style="text-align:' + align + '"' : '';
      return '<' + tag + style + '>' + this.all(cell.children, 'tableCell', false, depth + 1) + '</' + tag + '>';
    }).join('') + '</tr>';
    const head = rows[0] ? '<thead>' + row(rows[0], 'th') + '</thead>' : '';
    return '<table>' + head + '<tbody>' + rows.slice(1).map((cells) => row(cells, 'td')).join('') + '</tbody></table>';
  }

  private text(value: string, keepText: boolean): string {
    if (keepText || this.nested || this.keys.length === 0) return escapeHtml(value);
    return splitAtReferenceKeys(value, this.keys).map((piece) => ('text' in piece ? escapeHtml(piece.text) : this.reference(piece.key))).join('');
  }

  // @req SEC-DEC-003 AC-6
  // @req IR-DEC-006 AC-10
  /**
   * A reference where its key stands: details and summary need no script. Its body is written without further
   * references, and only at the first place of the document, so the file does not grow with every mention.
   */
  private reference(key: string): string {
    const reference = this.byKey.get(key);
    if (!reference) return escapeHtml(key);
    this.written += 1;
    const bodies = bodiesWritten.get(this.context) ?? new Set<string>();
    bodiesWritten.set(this.context, bodies);
    const first = !bodies.has(key);
    bodies.add(key);
    const body = reference.body === null || !first ? '' : '<div class="bgdr-ref-text">' + new Serializer(this.context, true).document(reference.body) + '</div>';
    const source = reference.source === null ? '' : '<span class="bgdr-ref-source">' + escapeHtml(this.context.strings.referenceSource + ' ' + reference.source) + '</span>';
    return '<details class="bgdr-ref"><summary>' + escapeHtml(key) + '</summary><span class="bgdr-ref-title">' + escapeHtml(reference.title) + '</span>' + body + source + '</details>';
  }

  // @req IR-DEC-006 AC-12
  private mermaid(source: string): string {
    const svg = this.context.diagram?.(source) ?? null;
    const code = '<pre><code class="language-mermaid">' + escapeHtml(source) + '</code></pre>';
    if (svg === null) return code;
    const label = escapeHtml(this.context.strings.diagram);
    return '<figure class="bgdr-diagram"><div role="img" aria-label="' + label + '">' + svg + '</div><figcaption><details><summary>'
      + escapeHtml(this.context.strings.diagramSource) + '</summary>' + code + '</details></figcaption></figure>';
  }
}

/** Agent markdown as static HTML. */
export function renderDecisionExportMarkdown(text: string, context: DecisionExportMarkdownContext): string {
  return new Serializer(context, false).document(text);
}
