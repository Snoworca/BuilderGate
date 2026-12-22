// The progress a session reported, in words. With onOpenMenu it is the button that opens progressMenuItems.
// @req FR-SBOARD-014 AC-8
import { t } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { chipClassName } from '../ui/uiClasses.ts';
import { PROGRESS_LOOK, progressLabel } from './sessionProgress.ts';
import type { ProgressState } from './sessionMetaTypes.ts';
import './SessionProgressChip.css';

interface Props {
  state: ProgressState | null;
  /** Gets the button, to place the menu at and to give the focus back to. */
  onOpenMenu?: (button: HTMLElement) => void;
}

export function SessionProgressChip({ state, onOpenMenu }: Props) {
  const label = progressLabel(state);
  const className = state === null
    ? chipClassName('neutral', 'session-progress-chip session-progress-chip--none')
    : chipClassName(PROGRESS_LOOK[state].tone, 'session-progress-chip');
  if (onOpenMenu === undefined) return <span className={className}>{label}</span>;
  return (
    <button
      type="button"
      className={className}
      aria-haspopup="menu"
      aria-label={t('sessionMeta.progress.change', { state: label })}
      onClick={(event) => onOpenMenu(event.currentTarget)}
    >
      {label}
      <Icon name="chevron-down" size={12} />
    </button>
  );
}
