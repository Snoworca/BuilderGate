import { t } from '../../i18n/i18n.ts';
import { Spinner } from '../ui/ProgressBar';
import './LazyWindowFallback.css';

/**
 * What shows while a window's code is fetched on its first opening: a small pill
 * at the top of the screen, so the opening is visibly under way and nothing in the
 * layout moves for it.
 * @req PERF-BGSTAB-034 AC-2
 */
export function LazyWindowFallback() {
  const label = t('app.lazyWindow.loading');
  return (
    <div className="lazy-window-fallback" role="status" aria-live="polite">
      <Spinner />
      <span>{label}</span>
    </div>
  );
}
