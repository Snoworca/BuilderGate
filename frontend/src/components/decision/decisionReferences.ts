// FR-DEC-004: the reference keys an agent uploaded with a request, and where they appear in its text.
// Pure: which spans of a text are reference keys, and a remark plugin that marks them in agent
// markdown outside code and link text, so DecisionMarkdown can draw them as chips.

/** One entry of the request's references[]: the key the agent writes in its text and what it stands for. */
export interface DecisionReference {
  key: string;
  title: string;
  body: string | null;
  source: string | null;
}

/** A run of plain text, or one occurrence of a reference key. */
export type ReferenceTextPiece = { kind: 'text'; text: string } | { kind: 'reference'; key: string };

/** An optional text field of an uploaded document: absent or null reads as null, anything else as its text. */
export const textOrNull = (value: unknown): string | null => (value === undefined || value === null ? null : String(value));

// @req FR-DEC-004 AC-1 AC-2
/** The references as the window uses them; an entry without a key, or with one of only spaces, is dropped, a missing title reads as the key. */
export function readDecisionReferences(value: unknown): DecisionReference[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((raw): DecisionReference[] => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return [];
    const fields = raw as Record<string, unknown>;
    const key = typeof fields.key === 'string' ? fields.key : '';
    if (key.trim() === '') return [];
    return [{ key, title: String(fields.title ?? key), body: textOrNull(fields.body), source: textOrNull(fields.source) }];
  });
}

const TOKEN_CHAR = /[\p{L}\p{N}_-]/u;
/** Scripts written without spaces between a word and its particle. */
const UNSPACED_SCRIPT = /[\p{Script=Hangul}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

/**
 * Whether two neighbouring characters belong to one token: both letters, digits, underscores or
 * hyphens, and both of a script written without spaces or both not. So `AC-1을` ends the token at
 * the particle, while `미결정` is one Korean word in which the key `결정` does not stand alone.
 */
const joinsToken = (left: string, right: string): boolean =>
  TOKEN_CHAR.test(left) && TOKEN_CHAR.test(right) && UNSPACED_SCRIPT.test(left) === UNSPACED_SCRIPT.test(right);

function charBefore(text: string, index: number): string {
  if (index === 0) return '';
  const low = text.charCodeAt(index - 1);
  const start = low >= 0xdc00 && low <= 0xdfff && index >= 2 ? index - 2 : index - 1;
  return String.fromCodePoint(text.codePointAt(start) ?? 0);
}

const charAt = (text: string, index: number): string => (index >= text.length ? '' : String.fromCodePoint(text.codePointAt(index) ?? 0));

// @req FR-DEC-004 AC-1
/**
 * Splits text at the reference keys it contains: an exact, case-sensitive match whose neighbours do not
 * join the key's first and last characters into a longer token, the longest key winning where keys overlap.
 */
export function splitReferenceText(text: string, keys: readonly string[]): ReferenceTextPiece[] {
  const ordered = [...new Set(keys.filter((key) => key !== ''))].sort((a, b) => b.length - a.length);
  const pieces: ReferenceTextPiece[] = [];
  let plainFrom = 0;
  let index = 0;
  while (index < text.length) {
    const before = charBefore(text, index);
    const key = ordered.find((candidate) => {
      if (!text.startsWith(candidate, index)) return false;
      if (before !== '' && joinsToken(before, charAt(candidate, 0))) return false;
      const after = charAt(text, index + candidate.length);
      return after === '' || !joinsToken(charBefore(candidate, candidate.length), after);
    });
    if (key === undefined) {
      index += 1;
      continue;
    }
    if (index > plainFrom) pieces.push({ kind: 'text', text: text.slice(plainFrom, index) });
    pieces.push({ kind: 'reference', key });
    index += key.length;
    plainFrom = index;
  }
  if (plainFrom < text.length || pieces.length === 0) pieces.push({ kind: 'text', text: text.slice(plainFrom) });
  return pieces;
}

/** The mdast fields this plugin reads and writes; react-markdown hands it the full tree. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
  data?: Record<string, unknown>;
}

/** Nodes whose text stays as written: code and link text, and HTML blocks, which are not inside a paragraph. */
const KEEP_TEXT = new Set(['code', 'inlineCode', 'link', 'linkReference', 'definition']);

/** The element a reference key becomes; DecisionMarkdown draws a span carrying this attribute as a chip. */
export const REFERENCE_KEY_PROPERTY = 'dataDecisionRef';

/**
 * Inline HTML is shown as text (react-markdown renders no agent HTML), so a run of text and inline
 * HTML reads as one text, and a key such as `Option<T>` that markdown takes for a tag still matches.
 */
function joinInlineText(children: MarkdownNode[]): MarkdownNode[] {
  return children.reduce<MarkdownNode[]>((joined, child) => {
    if (child.type !== 'text' && child.type !== 'html') return [...joined, child];
    const last = joined.at(-1);
    if (last?.type === 'text') return [...joined.slice(0, -1), { type: 'text', value: (last.value ?? '') + (child.value ?? '') }];
    return [...joined, { type: 'text', value: child.value ?? '' }];
  }, []);
}

function markReferences(node: MarkdownNode, keys: readonly string[]): void {
  if (KEEP_TEXT.has(node.type) || node.type === 'html' || node.children === undefined) return;
  const children = node.type === 'root' ? node.children : joinInlineText(node.children);
  node.children = children.flatMap((child): MarkdownNode[] => {
    if (child.type !== 'text') {
      markReferences(child, keys);
      return [child];
    }
    return splitReferenceText(child.value ?? '', keys).map((piece): MarkdownNode => (piece.kind === 'text'
      ? { type: 'text', value: piece.text }
      : {
        type: 'decisionReference',
        children: [{ type: 'text', value: piece.key }],
        data: { hName: 'span', hProperties: { [REFERENCE_KEY_PROPERTY]: piece.key } },
      }));
  });
}

// @req FR-DEC-004 AC-2
/** Whether a rendered (hast) node holds a reference key the plugin marked, at any depth. */
export function containsReference(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const { properties, children } = node as { properties?: Record<string, unknown>; children?: unknown };
  if (typeof properties?.[REFERENCE_KEY_PROPERTY] === 'string') return true;
  return Array.isArray(children) && children.some(containsReference);
}

// @req FR-DEC-004 AC-1
/** remark plugin: marks reference keys in text, leaving code blocks, inline code and link text as they are. */
export function remarkDecisionReferences(options: { keys: readonly string[] }) {
  return (tree: MarkdownNode): void => {
    if (options.keys.length > 0) markReferences(tree, options.keys);
  };
}
