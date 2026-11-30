// FR-MSG-021: the names this server shows for rooms and people instead of their own. Display only:
// mentions, copies, recipients and every request keep the room id and the node name.
// @req FR-MSG-021 AC-1 AC-2 AC-3 AC-4
import type { MessageKey } from '../../i18n/i18n.ts';

export interface MessengerLabels {
  rooms: Record<string, string>;
  /** Keyed by the lower-cased node name. */
  people: Record<string, string>;
}

export const NO_LABELS: MessengerLabels = { rooms: {}, people: {} };
export const LABEL_MAX_LENGTH = 60;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/;

export function roomDisplayName(labels: MessengerLabels, roomId: string, name: string): string {
  return labels.rooms[roomId] ?? name;
}

/** The name this server gave `node`, or null when it gave none. */
export function personLabel(labels: MessengerLabels, node: string): string | null {
  return labels.people[node.toLowerCase()] ?? null;
}

export function personDisplayName(labels: MessengerLabels, node: string): string {
  return personLabel(labels, node) ?? node;
}

/** A member written `node` or `node::session`, with the node part shown by its saved name. */
export function memberDisplayName(labels: MessengerLabels, member: string): string {
  const split = member.indexOf('::');
  if (split < 0) return personDisplayName(labels, member);
  return `${personDisplayName(labels, member.slice(0, split))}${member.slice(split)}`;
}

/** 「김팀장 (hong_pc)」 for screen readers and plain-text spots; the node alone when it has no name. */
export function personDisplayText(labels: MessengerLabels, node: string): string {
  const label = personLabel(labels, node);
  return label === null ? node : `${label} (${node})`;
}

export type LabelCheck = { ok: true; name: string | null } | { ok: false; error: MessageKey };

/** The trimmed name to save, null to clear it, or why it cannot be saved. Same rules as the server. */
export function checkLabel(value: string): LabelCheck {
  const trimmed = value.trim();
  if (trimmed === '') return { ok: true, name: null };
  if (CONTROL_CHAR.test(trimmed)) return { ok: false, error: 'messenger.label.error.invalidChar' };
  if (Array.from(trimmed).length > LABEL_MAX_LENGTH) return { ok: false, error: 'messenger.label.error.tooLong' };
  return { ok: true, name: trimmed };
}
