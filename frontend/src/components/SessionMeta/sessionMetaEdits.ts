// What the session editor holds: only the fields the user touched, laid over the values the server has now. So a change
// from elsewhere still shows in the other fields, and a save sends nothing but the user's own changes.
// @req FR-SBOARD-015 AC-2
import type { ProgressState, SessionMeta, SessionMetaChanges } from './sessionMetaTypes.ts';

export interface SessionMetaValues {
  project: string;
  duty: string;
  goal: string;
  progress: ProgressState | null;
  userMemo: string;
}
export type SessionMetaEdits = Partial<SessionMetaValues>;
export type SessionMetaTextField = Exclude<keyof SessionMetaValues, 'progress'>;

/** In code points, as the server counts. */
export const TEXT_LIMITS = { project: 80, duty: 40, goal: 500, userMemo: 2_000 } as const satisfies Record<SessionMetaTextField, number>;

export function valuesOf(meta: SessionMeta | undefined): SessionMetaValues {
  return {
    project: meta?.project?.name ?? '',
    duty: meta?.duty ?? '',
    goal: meta?.goal ?? '',
    progress: meta?.progress?.state ?? null,
    userMemo: meta?.userMemo ?? '',
  };
}

/** The text as the server stores it: a memo as written, the others trimmed. */
function clean(field: SessionMetaTextField, text: string): string {
  return field === 'userMemo' && text.trim() !== '' ? text : text.trim();
}

export function textLength(field: SessionMetaTextField, text: string): number {
  return [...clean(field, text)].length;
}

/**
 * What to send. With `present` null the edits are for several sessions: an empty text there means
 * "leave as it is", not "clear".
 */
export function changesOf(edits: SessionMetaEdits, present: SessionMetaValues | null): SessionMetaChanges {
  const text = (field: SessionMetaTextField) => {
    const edited = edits[field];
    if (edited === undefined) return {};
    const next = clean(field, edited);
    if (present === null ? next === '' : next === clean(field, present[field])) return {};
    return { [field]: next === '' ? null : next };
  };
  const { progress } = edits;
  const sameProgress = progress === undefined || (present !== null && progress === present.progress);
  return {
    ...text('project'),
    ...text('duty'),
    ...text('goal'),
    ...(sameProgress ? {} : { progress: progress === null ? null : { state: progress } }),
    ...text('userMemo'),
  };
}
