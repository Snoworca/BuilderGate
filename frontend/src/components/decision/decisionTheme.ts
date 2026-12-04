// FR-DEC-011: the decision window's own light or dark choice, kept per device in localStorage. While
// nothing is stored, or the storage is blocked, decision surfaces follow the app theme. In the shape of
// editor/editorTheme.ts; neither the editor nor the app theme code changes.
import { readAppliedTheme, subscribeAppliedTheme } from '../../theme/appTheme.ts';

export type DecisionTheme = 'light' | 'dark';

export const DECISION_THEME_KEY = 'buildergate.decision.theme';

/** Tells every mounted decision surface of this tab that the choice changed; the detail is the new theme. */
export const DECISION_THEME_CHANGE_EVENT = 'buildergate:decision-theme-change';

type PreferenceStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): PreferenceStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function isDecisionTheme(value: unknown): value is DecisionTheme {
  return value === 'light' || value === 'dark';
}

// @req FR-DEC-011 AC-2 AC-3
/** The stored choice, or null when none is stored, the value is not light or dark, or the storage is blocked. */
export function readStoredDecisionTheme(storage: PreferenceStorage | null = defaultStorage()): DecisionTheme | null {
  if (storage === null) return null;
  try {
    const stored = storage.getItem(DECISION_THEME_KEY);
    return isDecisionTheme(stored) ? stored : null;
  } catch {
    // Blocked storage (private mode, sandbox) reads as nothing stored.
    return null;
  }
}

// @req FR-DEC-011 AC-2
/** Stores the choice; false when the storage refused it, which only loses it for the next visit. */
export function writeDecisionTheme(theme: DecisionTheme, storage: PreferenceStorage | null = defaultStorage()): boolean {
  if (storage === null) return false;
  try {
    storage.setItem(DECISION_THEME_KEY, theme);
    return true;
  } catch (error) {
    console.warn('[decision] could not store the theme preference', error);
    return false;
  }
}

/**
 * A choice the storage refused: it holds for every decision surface of this page until the storage reports
 * something newer (a storage event for its key, or a cleared storage) or a later write succeeds.
 */
let unstoredChoice: DecisionTheme | null = null;

/** One entry per live subscription, so an unsubscribe called twice removes it once. */
const activeSubscriptions = new Set<symbol>();

// @req FR-DEC-011 AC-4
/** Whether a storage event changes the decision theme: one for its key, or a cleared storage (no key). */
export function isDecisionThemeStorageEvent(event: Pick<StorageEvent, 'key'>): boolean {
  return event.key === DECISION_THEME_KEY || event.key === null;
}

function announceDecisionTheme(theme: DecisionTheme): void {
  window.dispatchEvent(new window.CustomEvent<DecisionTheme>(DECISION_THEME_CHANGE_EVENT, { detail: theme }));
}

// @req FR-DEC-011 AC-4
/** The page's one storage listener: a newer choice from another tab, or a cleared storage, ends a refused choice and reaches every surface. */
function followNewerStorage(event: StorageEvent): void {
  if (!isDecisionThemeStorageEvent(event)) return;
  holdUnstoredChoice(null);
  announceDecisionTheme(currentDecisionTheme());
}

/** Listens while a surface is subscribed or a refused choice exists, so the refusal ends even with no surface mounted. */
function syncStorageListener(): void {
  if (activeSubscriptions.size > 0 || unstoredChoice !== null) window.addEventListener('storage', followNewerStorage);
  else window.removeEventListener('storage', followNewerStorage);
}

function holdUnstoredChoice(theme: DecisionTheme | null): void {
  unstoredChoice = theme;
  syncStorageListener();
}

// @req FR-DEC-011 AC-3 AC-4
/** Calls `onChange` on each source the decision theme follows: a choice in this tab or another, and the app theme. Returns the unsubscribe. */
export function subscribeDecisionTheme(onChange: () => void): () => void {
  const subscription = Symbol('decision theme subscription');
  window.addEventListener(DECISION_THEME_CHANGE_EVENT, onChange);
  activeSubscriptions.add(subscription);
  syncStorageListener();
  const stopFollowingApp = subscribeAppliedTheme(onChange);
  return () => {
    if (!activeSubscriptions.delete(subscription)) return;
    window.removeEventListener(DECISION_THEME_CHANGE_EVENT, onChange);
    syncStorageListener();
    stopFollowingApp();
  };
}

// @req FR-DEC-011 AC-2 AC-3
/** The user's choice: one made on this page that the storage refused, else the stored one; null when there is none. */
export function chosenDecisionTheme(storage: PreferenceStorage | null = defaultStorage()): DecisionTheme | null {
  return unstoredChoice ?? readStoredDecisionTheme(storage);
}

// @req FR-DEC-011 AC-2 AC-3
/** The theme decision surfaces draw in now: the user's choice, else the theme applied to the app. */
export function currentDecisionTheme(
  storage: PreferenceStorage | null = defaultStorage(),
  root?: Pick<HTMLElement, 'dataset'> | null,
): DecisionTheme {
  return chosenDecisionTheme(storage) ?? readAppliedTheme(root);
}

// @req FR-DEC-011 AC-2 AC-4
/**
 * The user's choice: stored for this device and announced to every decision surface of this tab.
 * Where the storage refuses it, the choice still holds on this page; the next visit shows an older stored choice, else the app theme.
 */
export function chooseDecisionTheme(theme: DecisionTheme, storage: PreferenceStorage | null = defaultStorage()): void {
  holdUnstoredChoice(writeDecisionTheme(theme, storage) ? null : theme);
  announceDecisionTheme(theme);
}
