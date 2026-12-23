// FR-SBOARD-023 AC-3: the timeline with its bars, in a window of its own beside the terminals.
import { t } from '../../i18n/i18n.ts';
import { WindowDialog } from '../dialog/WindowDialog';
import { useWorkTimeline } from './useWorkTimeline.ts';
import { WorkTimeline } from './WorkTimeline.tsx';
import type { TimelineRange } from './workTimelineModel.ts';

export const WORK_TIMELINE_DIALOG_ID = 'work-timeline';

// @req FR-SBOARD-023 AC-3
export function WorkTimelineWindow({ range, onRange, onGo, onClose }: { range: TimelineRange; onRange: (range: TimelineRange) => void; onGo: (sessionKey: string) => void; onClose: () => void }) {
  const state = useWorkTimeline(range);
  return (
    <WindowDialog
      dialogId={WORK_TIMELINE_DIALOG_ID}
      title={t('sessionTimeline.title')}
      mode="modeless"
      defaultRect={{ x: 90, y: 70, width: 1120, height: 660 }}
      minSize={{ width: 640, height: 360 }}
      onClose={onClose}
      surfaceClassName="work-timeline-window"
    >
      <WorkTimeline state={state} range={range} onRange={onRange} wide onGo={onGo} />
    </WindowDialog>
  );
}
