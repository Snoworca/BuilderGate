// The memory index indicator: a quiet pill at the left end of the header's right-hand icons, shown
// only while the memory search index has been getting ready for 3 seconds or more and the socket is
// up. Pressing it opens the memory window; appearing, it moves no focus, and hovering explains it.
// While it fades out it keeps the face it had. docs/design/memory-search-indexing.html (A).
// @req FR-MEM-022 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7
import { useEffect, useId, useReducer } from 'react';
import { Tooltip } from '../ui/Tooltip';
import { activeLanguage, t, tn } from '../../i18n/i18n.ts';
import {
  INDICATOR_FADE_MS,
  msUntilShown,
  progressPercent,
  screenClock,
  type IndicatorClock,
  type MemorySearchStatus,
} from './memorySearchModel.ts';
import { useMemorySearchView, type MemorySearchStore } from './memorySearchStore.ts';
import './MemoryIndexIndicator.css';

interface IndicatorState {
  phase: 'hidden' | 'shown' | 'fading';
  /** What is drawn: the last busy state that showed. */
  shown: MemorySearchStatus | null;
}
type IndicatorEvent = { type: 'show'; status: MemorySearchStatus } | { type: 'leave' } | { type: 'gone' };

function indicatorReducer(state: IndicatorState, event: IndicatorEvent): IndicatorState {
  if (event.type === 'show') return { phase: 'shown', shown: event.status };
  if (event.type === 'leave') return state.phase === 'shown' ? { ...state, phase: 'fading' } : state;
  return state.phase === 'fading' ? { phase: 'hidden', shown: null } : state;
}

/** The ring's circumference: r = 6 in a 16-unit box. */
const RING = 2 * Math.PI * 6;

export function MemoryIndexIndicator({ store, onOpen, clock = screenClock }: { store: MemorySearchStore; onOpen: () => void; clock?: IndicatorClock }) {
  const view = useMemorySearchView(store);
  const [{ phase, shown }, dispatch] = useReducer(indicatorReducer, { phase: 'hidden', shown: null });
  const tipId = useId();

  useEffect(() => {
    const status = view.received?.status ?? null;
    const wait = view.connected ? msUntilShown(view.received, clock.now()) : null;
    return clock.after(wait ?? 0, () => dispatch(wait === null || status === null ? { type: 'leave' } : { type: 'show', status }));
  }, [view, clock]);

  useEffect(() => {
    if (phase !== 'fading') return undefined;
    return clock.after(INDICATOR_FADE_MS, () => dispatch({ type: 'gone' }));
  }, [phase, clock]);

  const preparing = t('memory.indexStatus.preparing');
  const progress = shown?.state === 'indexing' ? shown.progress : null;
  const percent = progressPercent(progress);
  const counted = progress !== null && percent !== null ? progress : null;
  const numbers = new Intl.NumberFormat(activeLanguage());
  const progressText = counted !== null
    ? tn('memory.indexStatus.progress', counted.total, { done: numbers.format(counted.done), count: numbers.format(counted.total) })
    : null;

  return (
    <span className="memory-index">
      <span className="ui-visually-hidden" role="status" aria-live="polite">{phase === 'shown' ? preparing : ''}</span>
      {phase !== 'hidden' && shown !== null && (
        <span className={`memory-index-body${phase === 'fading' ? ' is-fading' : ''}`}>
          <Tooltip
            title={preparing}
            content={(
              <span id={tipId}>
                {t('memory.indexStatus.explain')}
                {progressText !== null && <span className="memory-index-tip-progress">{progressText}</span>}
              </span>
            )}
          >
            <button type="button" className="memory-index-open" aria-label={t('memory.indexStatus.open')} aria-describedby={tipId} onClick={onOpen}>
              <span
                className="memory-index-pill"
                role="progressbar"
                aria-label={preparing}
                aria-describedby={tipId}
                aria-valuemin={counted !== null ? 0 : undefined}
                aria-valuemax={counted?.total}
                aria-valuenow={counted?.done}
                aria-valuetext={progressText ?? undefined}
              >
                {percent === null ? (
                  <span className="ui-spinner memory-index-spinner" aria-hidden="true" />
                ) : (
                  <svg className="memory-index-ring" viewBox="0 0 16 16" aria-hidden="true">
                    <circle className="memory-index-ring-track" cx="8" cy="8" r="6" />
                    <circle className="memory-index-ring-arc" cx="8" cy="8" r="6" strokeDasharray={RING.toFixed(2)} strokeDashoffset={(RING * (1 - percent / 100)).toFixed(2)} />
                  </svg>
                )}
                <span className="memory-index-label">{preparing}</span>
                {percent !== null && <span className="memory-index-percent">{percent}%</span>}
              </span>
            </button>
          </Tooltip>
        </span>
      )}
    </span>
  );
}
