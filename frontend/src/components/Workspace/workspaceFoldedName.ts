// FR-UIDS-016 AC-9: the text a folded row shows in the names style.
// The row clamps the name to three lines; the label only trims it.
// @req FR-UIDS-016 AC-9

/** A middle dot: a workspace whose name is empty or blank still shows something. */
export const WORKSPACE_FOLDED_NAME_FALLBACK = '\u00b7';

/** The trimmed name, or the fallback when nothing is left. */
export function workspaceFoldedName(name: string): string {
  const trimmed = name.trim();
  return trimmed === '' ? WORKSPACE_FOLDED_NAME_FALLBACK : trimmed;
}
