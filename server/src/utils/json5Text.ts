/**
 * Finds and changes values in the text of a JSON5 file, so that a file people edit keeps its comments
 * and layout. The text must be one that JSON5.parse accepts; anything else throws.
 * @req SEC-BGSTAB-013 AC-1
 */
import JSON5 from 'json5';

export interface Json5Member {
  key: string;
  keyStart: number;
  valueStart: number;
  /** Just past the value. */
  valueEnd: number;
}

interface Json5Block {
  members: Json5Member[];
  open: number;
  /** The closing brace. */
  close: number;
  trailingComma: boolean;
}

const SPACE_OR_COMMENT = /(?:\s+|\/\/[^\n\r\u2028\u2029]*|\/\*[\s\S]*?\*\/)*/y;
const STRING = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/y;
const NAME_OR_NUMBER = /[^\s,:{}[\]"'/]+/y;

function endOf(pattern: RegExp, text: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(text) ? pattern.lastIndex : at;
}

const skipSpace = (text: string, at: number): number => endOf(SPACE_OR_COMMENT, text, at);

function endOfToken(text: string, at: number): number {
  const end = endOf(text[at] === '"' || text[at] === "'" ? STRING : NAME_OR_NUMBER, text, at);
  if (end === at) throw new Error(`Unexpected JSON5 text at offset ${at}`);
  return end;
}

function endOfValue(text: string, at: number): number {
  if (text[at] === '{') return readBlock(text, at).close + 1;
  if (text[at] !== '[') return endOfToken(text, at);
  let next = skipSpace(text, at + 1);
  while (text[next] !== ']') {
    next = skipSpace(text, endOfValue(text, next));
    if (text[next] === ',') next = skipSpace(text, next + 1);
  }
  return next + 1;
}

function readBlock(text: string, open: number): Json5Block {
  const members: Json5Member[] = [];
  let trailingComma = false;
  let next = skipSpace(text, open + 1);
  while (text[next] !== '}') {
    const keyStart = next;
    const keyEnd = endOfToken(text, keyStart);
    const name = text.slice(keyStart, keyEnd);
    const valueStart = skipSpace(text, skipSpace(text, keyEnd) + 1);
    const valueEnd = endOfValue(text, valueStart);
    members.push({ key: /^["']/.test(name) ? JSON5.parse<string>(name) : name, keyStart, valueStart, valueEnd });
    next = skipSpace(text, valueEnd);
    trailingComma = text[next] === ',';
    if (trailingComma) next = skipSpace(text, next + 1);
  }
  return { members, open, close: next, trailingComma };
}

/** The members of the file's object, or of the block that starts at `open`; a repeated key is there each time. */
export function json5Members(text: string, open: number = skipSpace(text, 0)): Json5Member[] {
  return readBlock(text, open).members;
}

/**
 * The text with `path` set to an already written value. A key that is there keeps its place; of a
 * repeated one the last changes, which is the one JSON5 reads. Missing keys and blocks are added.
 */
export function setJson5Value(text: string, path: readonly string[], value: string, open: number = skipSpace(text, 0)): string {
  const [key, ...rest] = path;
  const block = readBlock(text, open);
  const member = block.members.filter((candidate) => candidate.key === key).at(-1);
  if (member === undefined) return addMember(text, block, path, value);
  if (rest.length > 0 && text[member.valueStart] === '{') return setJson5Value(text, rest, value, member.valueStart);
  return text.slice(0, member.valueStart) + nested(rest, value) + text.slice(member.valueEnd);
}

function addMember(text: string, block: Json5Block, [key, ...rest]: readonly string[], value: string): string {
  const last = block.members.at(-1);
  const lineStart = text.lastIndexOf('\n', block.close) + 1;
  const indent = text.slice(lineStart, block.close);
  if (lineStart === 0 || indent.trim() !== '') {
    const at = last?.valueEnd ?? block.open + 1;
    const added = `${key}: ${nested(rest, value)}`;
    return `${text.slice(0, at)}${last ? `, ${added}` : ` ${added} `}${text.slice(at)}`;
  }
  // The closing brace is on a line of its own, so the new key gets one as well.
  const newline = text[lineStart - 2] === '\r' ? '\r\n' : '\n';
  const comma = last && !block.trailingComma ? last.valueEnd : lineStart;
  const line = `${indent}  ${key}: ${nested(rest, value, { indent: `${indent}  `, newline })},${newline}`;
  return `${text.slice(0, comma)}${comma < lineStart ? ',' : ''}${text.slice(comma, lineStart)}${line}${text.slice(lineStart)}`;
}

/** The value inside a new block for each key of the path. */
function nested([key, ...rest]: readonly string[], value: string, lines?: { indent: string; newline: string }): string {
  if (key === undefined) return value;
  if (lines === undefined) return `{ ${key}: ${nested(rest, value)} }`;
  const inner = { ...lines, indent: `${lines.indent}  ` };
  return `{${lines.newline}${inner.indent}${key}: ${nested(rest, value, inner)},${lines.newline}${lines.indent}}`;
}

/** The text without a member and the comma after it; lines that held nothing else go as well. */
export function removeJson5Member(text: string, { keyStart, valueEnd }: Json5Member): string {
  const lineStart = text.lastIndexOf('\n', keyStart) + 1;
  const end = valueEnd + /^(?:\s*,)?/.exec(text.slice(valueEnd))![0].length;
  const restOfLine = /^[ \t]*\r?\n/.exec(text.slice(end));
  if (restOfLine === null || lineStart === 0 || text.slice(lineStart, keyStart).trim() !== '') return text.slice(0, keyStart) + text.slice(end);
  return text.slice(0, lineStart) + text.slice(end + restOfLine[0].length);
}
