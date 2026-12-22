// A to-do title as shown: the text as typed, with each [text](http or https address) as a link and
// no other markdown. The title itself is stored, edited and given to agents as typed.
// @req FR-TODO-011 AC-1 AC-2 AC-5
import { isWebLink } from '../../utils/webLink.ts';

export interface TodoTitlePart {
  text: string;
  /** Set on a link. */
  href?: string;
}

/** An address has no spaces and may hold pairs of parentheses, one level deep. A leading ! is an image. */
const LINK = /(!?)\[([^[\]]+)\]\(((?:[^\s()]|\([^\s()]*\))+)\)/g;

/** An address with user information reads as another site ("https://github.com@evil.example"). */
function isTitleLink(href: string): boolean {
  if (!isWebLink(href)) return false;
  try {
    const { username, password } = new URL(href);
    return username === '' && password === '';
  } catch {
    return false;
  }
}

export function todoTitleParts(title: string): TodoTitlePart[] {
  const parts: TodoTitlePart[] = [];
  let at = 0;
  for (const match of title.matchAll(LINK)) {
    const [whole, image, text, href] = match;
    if (image !== '' || text.trim() === '' || !isTitleLink(href)) continue;
    if (match.index > at) parts.push({ text: title.slice(at, match.index) });
    parts.push({ text, href });
    at = match.index + whole.length;
  }
  if (at < title.length) parts.push({ text: title.slice(at) });
  return parts;
}

/** The title without link syntax, where it is only read: the tooltip and the delete question. */
export function todoPlainTitle(title: string): string {
  return todoTitleParts(title).map((part) => part.text).join('');
}
