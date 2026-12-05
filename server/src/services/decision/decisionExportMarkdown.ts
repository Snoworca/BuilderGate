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
const parse = (text: string): MdNode => fromMarkdown(text, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] }) as unknown as MdNode;

// @req IR-DEC-006 AC-12
/** The source of every mermaid fence of a markdown text, as the server finds it. */
export function mermaidFencesOf(text: string): string[] {
  const found: string[] = [];
  const walk = (node: MdNode): void => {
    if (node.type === 'code' && node.lang === MERMAID) found.push(node.value ?? '');
    for (const child of node.children ?? []) walk(child);
  };
  walk(parse(text));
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

/** The text of a node no rule knows: its value, else the text of its children. */
const plainText = (node: MdNode): string => node.value ?? (node.children ?? []).map(plainText).join('');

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

  all(nodes: readonly MdNode[] | undefined, parent: string, keepText: boolean): string {
    return (nodes ?? []).map((node) => this.one(node, parent, keepText)).join(BLOCK_PARENTS.has(parent) ? '\n' : '');
  }

  // @req SEC-DEC-003 AC-6 AC-7
  private one(node: MdNode, parent: string, keepText: boolean): string {
    const inner = (keep = keepText): string => this.all(node.children, node.type, keep);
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
      case 'table': return this.table(node);
      default: {
        // @req SEC-DEC-003 AC-6: raw html and every node type no rule knows are written as escaped text.
        const text = escapeHtml(plainText(node));
        return BLOCK_PARENTS.has(parent) && text !== '' ? '<p>' + text + '</p>' : text;
      }
    }
  }

  private table(node: MdNode): string {
    const rows = node.children ?? [];
    const row = (cells: MdNode, tag: 'th' | 'td'): string => '<tr>' + (cells.children ?? []).map((cell, column) => {
      const align = node.align?.[column];
      const style = align && ALIGNMENTS.includes(align) ? ' style="text-align:' + align + '"' : '';
      return '<' + tag + style + '>' + this.all(cell.children, 'tableCell', false) + '</' + tag + '>';
    }).join('') + '</tr>';
    const head = rows[0] ? '<thead>' + row(rows[0], 'th') + '</thead>' : '';
    return '<table>' + head + '<tbody>' + rows.slice(1).map((cells) => row(cells, 'td')).join('') + '</tbody></table>';
  }

  private text(value: string, keepText: boolean): string {
    if (keepText || this.nested || this.keys.length === 0) return escapeHtml(value);
    return splitAtReferenceKeys(value, this.keys).map((piece) => ('text' in piece ? escapeHtml(piece.text) : this.reference(piece.key))).join('');
  }

  // @req SEC-DEC-003 AC-6
  /** A reference where its key stands: details and summary need no script. Its body is written without further references. */
  private reference(key: string): string {
    const reference = this.byKey.get(key);
    if (!reference) return escapeHtml(key);
    this.written += 1;
    const body = reference.body === null ? '' : '<div class="bgdr-ref-text">' + new Serializer(this.context, true).all([parse(reference.body)], 'root', false) + '</div>';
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
  return new Serializer(context, false).all([parse(text)], 'root', false);
}
