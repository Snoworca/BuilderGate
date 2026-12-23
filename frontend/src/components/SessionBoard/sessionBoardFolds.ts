// FR-SBOARD-014 AC-2: which groups of the session board are folded, kept in this browser.
const FOLDED_KEY = 'buildergate.sessionBoard.folded';

export const FOLD_HAND = 'hand';
export const FOLD_NO_PROJECT = 'no-project';

export function foldKeyOf(project: { id: number } | null): string {
  return project === null ? FOLD_NO_PROJECT : `project-${project.id}`;
}

// @req FR-SBOARD-014 AC-2
export function readFolded(storage: Pick<Storage, 'getItem'>): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(storage.getItem(FOLDED_KEY) ?? '[]');
    if (Array.isArray(stored)) return new Set(stored.filter((key) => typeof key === 'string'));
  } catch {
    // Not what the board wrote, or no storage: nothing is folded.
  }
  return new Set();
}

export function writeFolded(storage: Pick<Storage, 'setItem'>, folded: ReadonlySet<string>): void {
  try {
    storage.setItem(FOLDED_KEY, JSON.stringify([...folded]));
  } catch {
    // Storage full or refused: the choice lasts until the board closes.
  }
}
