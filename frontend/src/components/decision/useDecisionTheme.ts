// FR-DEC-011: the decision theme as React state, shared by every decision surface and the mermaid
// blocks drawn inside one.
import { createContext, useCallback, useEffect, useState } from 'react';
import { subscribeAppliedTheme } from '../../theme/appTheme.ts';
import {
  chooseDecisionTheme,
  chosenDecisionTheme,
  currentDecisionTheme,
  DECISION_THEME_CHANGE_EVENT,
  DECISION_THEME_KEY,
  type DecisionTheme,
} from './decisionTheme.ts';

/**
 * The theme of the decision surface around a component, set by the surface. Null outside a surface,
 * where a mermaid block reads the theme from the element it sits in.
 */
export const DecisionThemeContext = createContext<DecisionTheme | null>(null);

// @req FR-DEC-011 AC-2 AC-3 AC-4
/**
 * The decision theme and its toggle. Follows a choice made in any surface of this tab (the change
 * event), in another tab (the storage event), and, while nothing is chosen, the app theme.
 */
export function useDecisionTheme(): [DecisionTheme, () => void] {
  const [theme, setTheme] = useState<DecisionTheme>(() => currentDecisionTheme());
  useEffect(() => {
    const onChoice = (event: Event) => setTheme((event as CustomEvent<DecisionTheme>).detail);
    const onStorage = (event: StorageEvent) => {
      if (event.key === DECISION_THEME_KEY || event.key === null) setTheme(currentDecisionTheme());
    };
    window.addEventListener(DECISION_THEME_CHANGE_EVENT, onChoice);
    window.addEventListener('storage', onStorage);
    const stopFollowingApp = subscribeAppliedTheme((applied) => setTheme(chosenDecisionTheme() ?? applied));
    return () => {
      window.removeEventListener(DECISION_THEME_CHANGE_EVENT, onChoice);
      window.removeEventListener('storage', onStorage);
      stopFollowingApp();
    };
  }, []);
  const toggleTheme = useCallback(() => chooseDecisionTheme(theme === 'light' ? 'dark' : 'light'), [theme]);
  return [theme, toggleTheme];
}
