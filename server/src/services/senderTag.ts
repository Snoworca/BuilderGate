// The "[from: …]" tag that says who sent a typed message. Only the server writes it.

const SENDER_TAG = /^(\s*)\[(from:)/i;

/** FR-MCP-019 AC-1, @req SEC-MCP-007 AC-1: a value safe inside the tag: no brackets, one line, no control character. */
export function cleanSenderField(value: string): string {
  return value.replace(/[[\]]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();
}

/** FR-MCP-011 AC-4: only the server writes "[from:"; a leading one in message text becomes "(from:". */
export function defuseSenderTag(text: string): string {
  return text.replace(SENDER_TAG, '$1($2');
}

export function startsWithSenderTag(text: string): boolean {
  return SENDER_TAG.test(text);
}
