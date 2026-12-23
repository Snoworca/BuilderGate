// Which messages concern this PC, for the filter of the conversation pane. Wider than the yellow highlight
// (addressedToMe): what this PC sent counts, and so does a recipient written as text at the start of the body.
// @req FR-MSG-042
import type { LogItem } from './messengerModel.ts';
import type { RoomMessage, RoomSession } from './messengerTypes.ts';

const LEADING_MENTIONS = /^(?:@(?:"[^"]*"|[^\s"])+\s+)*/;
const ARROW = /→|->|⇒|➜/;
const HEAD_LENGTH = 400;

/** What follows the arrow of the `[sender → recipient · recipient]` tag agents open a room message with; '' without one. */
function arrowTarget(text: string): string {
  const line = text.trimStart().split('\n', 1)[0].slice(0, HEAD_LENGTH).replace(LEADING_MENTIONS, '').replace(/^[*_\s]+/, '');
  if (!/^[[【]/.test(line)) return '';
  // Names can hold brackets of their own, so the tag ends at the bracket that closes the first one.
  let depth = 0;
  for (let end = 0; end < line.length; end += 1) {
    if ('[【'.includes(line[end])) depth += 1;
    else if (']】'.includes(line[end]) && (depth -= 1) === 0) {
      const tag = line.slice(1, end);
      const arrow = ARROW.exec(tag);
      return arrow === null || arrow.index === 0 ? '' : tag.slice(arrow.index + arrow[0].length);
    }
  }
  return '';
}

// @req FR-MSG-042 AC-4
/** The recipients an opening `[A → B · C]` tag names, as written; none when the body does not open with one. */
export function arrowRecipients(text: string): string[] {
  return arrowTarget(text).split(/→|->|⇒|➜|[·,、/]/).map((name) => name.trim()).filter((name) => name !== '');
}

/** The Korean honorific endings 님, 께 and 님께, escaped because Hangul literals belong to the catalog (FR-I18N-003). */
const HONORIFIC = /\s*\uB2D8?\uAED8?\s*$/;

/** A written name for comparing: no status mark in front, no note in brackets or honorific after it. */
function plainName(name: string): string {
  return name.replace(/["*]/g, '').replace(/\(.*$/, '').replace(/^[^\p{L}\p{N}]+/u, '').replace(HONORIFIC, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

const spaced = (text: string) => text.replace(/\s+/g, ' ').trim().toLowerCase();

const nodeOf = (id: string) => id.split('::', 1)[0].replace(/^@/, '').toLowerCase();

// @req FR-MSG-042 AC-2 AC-3 AC-4
export function relatedToMe(message: RoomMessage, me: string, sessions: RoomSession[]): boolean {
  if (message.from.kind === 'system' || message.system !== undefined) return false;
  const lower = me.toLowerCase();
  if (message.from.node.toLowerCase() === lower) return true;
  // By PC, not by the room's sessions: a mention of my session that left the room still came to me.
  if (message.to.some((id) => nodeOf(id) === lower)) return true;
  const recipients = arrowRecipients(message.text);
  if (recipients.length === 0) return false;
  const mine = sessions.filter((session) => session.node.toLowerCase() === lower).map((session) => session.name);
  // A name holding a separator or a bracket does not survive the split: look for it whole.
  const target = spaced(arrowTarget(message.text));
  if (mine.some((name) => /[·,、/[\]【】()]/.test(name) && target.includes(spaced(name)))) return true;
  const names = new Set([lower, ...mine.map(plainName)]);
  return recipients.some((name) => (name.includes('::') ? nodeOf(name) === lower : names.has(plainName(name))));
}

// @req FR-MSG-042 AC-5
/** The log's items with the filter on: folds stay, so their messages can be opened and filtered then. */
export function onlyMine(items: LogItem[], me: string, sessions: RoomSession[]): LogItem[] {
  return items.filter((item) => item.kind === 'fold' || relatedToMe(item.message, me, sessions));
}
