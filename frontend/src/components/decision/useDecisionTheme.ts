// FR-DEC-011: the decision theme as React state, shared by every decision surface and the mermaid
// blocks drawn inside one.
import { createContext, useCallback, useSyncExternalStore } from 'react';
import { chooseDecisionTheme, currentDecisionTheme, type DecisionTheme, subscribeDecisionTheme } from './decisionTheme.ts';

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
  const theme = useSyncExternalStore(subscribeDecisionTheme, currentDecisionTheme);
  const toggleTheme = useCallback(() => chooseDecisionTheme(theme === 'light' ? 'dark' : 'light'), [theme]);
  return [theme, toggleTheme];
}
