// FR-SBOARD-023: the pieces of work of a range under who gave them. A list in the side panel and on a phone, bars
// against a time axis in the wide window.
import { useState, type CSSProperties, type ReactNode } from 'react';
import { t, tn } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { Banner, Button, Chip } from '../ui/index.ts';
import { WAITING_STATE_LOOK } from './sessionBoardModel.ts';
import type { WorkTimelineState } from './useWorkTimeline.ts';
import {
  axisTicks, drawnFrom, durationText, spanText, TIMELINE_RANGE_LABEL, TIMELINE_RANGES, WORK_STATE_LOOK,
  type TimelineRange, type TimelineSegment, type TimelineWork, type WorkTimeline as Timeline,
} from './workTimelineModel.ts';
import './WorkTimeline.css';

interface WorkTimelineProps {
  state: WorkTimelineState;
  range: TimelineRange;
  onRange: (range: TimelineRange) => void;
  /** Draws the bars. */
  wide?: boolean;
  /** Beside the range, e.g. the way to the wide window. */
  actions?: ReactNode;
  onGo: (sessionKey: string) => void;
}

interface Scale {
  from: number;
  now: number;
}

const place = (scale: Scale, from: number, to = from): CSSProperties => {
  const whole = Math.max(1, scale.now - scale.from);
  return { left: `${((from - scale.from) / whole) * 100}%`, ...(to === from ? {} : { width: `${((to - from) / whole) * 100}%` }) };
};

// @req FR-SBOARD-023 AC-3 AC-4
function Track({ segments, merges, scale, picked, onPick }: {
  segments: readonly TimelineSegment[];
  merges?: TimelineWork['merges'];
  scale: Scale;
  picked: string | null;
  onPick: (segment: TimelineSegment) => void;
}) {
  return (
    <div className="work-timeline__track">
      {segments.map((segment) => {
        const style = place(scale, Date.parse(segment.from), Date.parse(segment.to));
        const lasted = `${spanText(segment.from, segment.to, scale.now)} · ${durationText(Date.parse(segment.to) - Date.parse(segment.from))}`;
        if (segment.kind !== 'wait' || !segment.state) {
          return <span key={segment.from} className={`work-timeline__bar is-${segment.kind}`} style={style} title={`${t(segment.kind === 'work' ? 'sessionTimeline.worked' : 'sessionTimeline.rested')} · ${lasted}`} />;
        }
        const label = `${t(WAITING_STATE_LOOK[segment.state].label)} · ${lasted}`;
        return (
          <button
            key={segment.from}
            type="button"
            className="work-timeline__bar is-wait"
            style={style}
            title={label}
            aria-label={label}
            aria-pressed={picked === segment.from}
            onClick={() => onPick(segment)}
          />
        );
      })}
      {merges?.filter((merge) => Date.parse(merge.at) >= scale.from).map((merge) => {
        const label = `${t('sessionTimeline.mergedPr', { pr: merge.pr })} · ${spanText(merge.at, merge.at, scale.now).split(' – ')[0]}`;
        return <span key={merge.pr} className="work-timeline__merge" style={place(scale, Date.parse(merge.at))} role="img" aria-label={label} title={label} />;
      })}
    </div>
  );
}

function Times({ whole, waitedMs }: { whole: number | null; waitedMs: number }) {
  return (
    <span className="work-timeline__times">
      {whole !== null && durationText(whole)}
      {waitedMs >= 60_000 && `${whole === null ? '' : ' · '}${t('sessionTimeline.waited', { time: durationText(waitedMs) })}`}
    </span>
  );
}

/** What a picked wait waited for, under the row it belongs to. */
function WaitDetail({ segment, now }: { segment: TimelineSegment; now: number }) {
  const look = WAITING_STATE_LOOK[segment.state!];
  return (
    <p className="work-timeline__detail" role="status">
      <Chip tone={look.tone} icon={look.icon}>{t(look.label)}</Chip>
      <span>{spanText(segment.from, segment.to, now)} · {durationText(Date.parse(segment.to) - Date.parse(segment.from))}</span>
      {segment.reason && <span className="work-timeline__reason">{segment.reason}</span>}
    </p>
  );
}

function Name({ sessionKey, onGo, children }: { sessionKey: string | null; onGo: (sessionKey: string) => void; children: ReactNode }) {
  if (sessionKey === null) return <span className="work-timeline__name">{children}</span>;
  return <button type="button" className="work-timeline__name is-link" title={t('sessionBoard.goToTab')} onClick={() => onGo(sessionKey)}>{children}</button>;
}

// @req FR-SBOARD-023 AC-2 AC-4 AC-5
function WorkRow({ work, scale, wide, onGo }: { work: TimelineWork; scale: Scale; wide: boolean; onGo: (sessionKey: string) => void }) {
  const [unfolded, setUnfolded] = useState(false);
  const [picked, setPicked] = useState<{ row: string; from: string } | null>(null);
  const look = WORK_STATE_LOOK[work.state];
  const several = work.sessions.length > 1;
  const openSession = work.sessions.filter((session) => session.open).at(-1)?.sessionKey ?? null;
  const pickIn = (row: string) => (segment: TimelineSegment) => setPicked((now) => (now?.row === row && now.from === segment.from ? null : { row, from: segment.from }));
  const pickedFrom = (row: string) => (picked?.row === row ? picked.from : null);
  const detail = (row: string, segments: readonly TimelineSegment[]) => {
    const segment = segments.find((one) => one.kind === 'wait' && one.from === pickedFrom(row));
    return segment?.state ? <WaitDetail segment={segment} now={scale.now} /> : null;
  };
  return (
    <li className="work-timeline__work">
      <div className="work-timeline__row">
        <div className="work-timeline__about">
          <span className="work-timeline__line">
            {work.issue !== null && <span className="work-timeline__issue">#{work.issue}</span>}
            <Name sessionKey={openSession} onGo={onGo}>{work.name}</Name>
          </span>
          {(work.repo !== null || (work.issue === null && work.branch !== null)) && (
            <span className="work-timeline__where">{[work.repo, work.issue === null ? work.branch : null].filter(Boolean).join(' · ')}</span>
          )}
          <span className="work-timeline__line">
            <Chip tone={look.tone} icon={look.icon} title={work.state === 'closed' ? t('sessionTimeline.closedWhy') : undefined}>{t(look.label)}</Chip>
            <Times whole={Date.parse(work.end) - Date.parse(work.start)} waitedMs={work.waitedMs} />
          </span>
          {several && (
            <button type="button" className="work-timeline__unfold" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
              <Icon name={unfolded ? 'chevron-down' : 'chevron-right'} size={12} />
              {tn('sessionTimeline.sessions', work.sessions.length)}
            </button>
          )}
        </div>
        {wide && <Track segments={work.segments} merges={work.merges} scale={scale} picked={pickedFrom('')} onPick={pickIn('')} />}
      </div>
      {wide && detail('', work.segments)}
      {several && unfolded && (
        <ul className="work-timeline__sessions">
          {work.sessions.map((session) => (
            <li key={session.sessionKey}>
              <div className="work-timeline__row is-session">
                <div className="work-timeline__about">
                  <Name sessionKey={session.open ? session.sessionKey : null} onGo={onGo}>{session.name}</Name>
                  <span className="work-timeline__times">
                    {t('sessionTimeline.workedFor', { time: durationText(session.workedMs) })}
                    {session.waitedMs >= 60_000 && ` · ${t('sessionTimeline.waited', { time: durationText(session.waitedMs) })}`}
                  </span>
                </div>
                {wide && <Track segments={session.segments} scale={scale} picked={pickedFrom(session.sessionKey)} onPick={pickIn(session.sessionKey)} />}
              </div>
              {wide && detail(session.sessionKey, session.segments)}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

// @req FR-SBOARD-023 AC-1 AC-3
function Groups({ timeline, wide, onGo }: { timeline: Timeline; wide: boolean; onGo: (sessionKey: string) => void }) {
  const scale: Scale = { from: drawnFrom(timeline), now: Date.parse(timeline.now) };
  const ticks = wide ? axisTicks(scale.from, scale.now) : [];
  return (
    <div className={wide ? 'work-timeline__plot' : undefined}>
      {wide && (
        <>
          <div className="work-timeline__axis">
            {ticks.map((tick) => <span key={tick.at} className="work-timeline__tick" style={place(scale, tick.at)}>{tick.label}</span>)}
          </div>
          <div className="work-timeline__grid" aria-hidden="true">
            {ticks.map((tick) => <span key={tick.at} style={place(scale, tick.at)} />)}
          </div>
        </>
      )}
      {timeline.groups.map((group) => (
        <section key={group.key} className="work-timeline__group" aria-label={group.name}>
          <h3 className="work-timeline__giver">
            <Icon name={group.kind === 'session' ? 'terminal' : 'folder'} size={14} />
            <Name sessionKey={group.sessionKey} onGo={onGo}>{group.name || t('sessionTimeline.unknownWorkspace')}</Name>
            <span className="work-timeline__count">{tn('sessionTimeline.works', group.works.length)}</span>
          </h3>
          <ul className="work-timeline__works">
            {group.works.map((work) => <WorkRow key={work.key} work={work} scale={scale} wide={wide} onGo={onGo} />)}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Legend() {
  return (
    <span className="work-timeline__legend">
      <span><i className="work-timeline__key is-work" />{t('sessionTimeline.worked')}</span>
      <span><i className="work-timeline__key is-wait" />{t('sessionTimeline.waiting')}</span>
      <span><i className="work-timeline__key is-idle" />{t('sessionTimeline.rested')}</span>
      <span><i className="work-timeline__key is-merge" />{t('sessionTimeline.state.merged')}</span>
    </span>
  );
}

// @req FR-SBOARD-023 AC-1 AC-3 AC-6
export function WorkTimeline({ state, range, onRange, wide = false, actions, onGo }: WorkTimelineProps) {
  const { timeline } = state;
  return (
    <div className={`work-timeline${wide ? ' is-wide' : ''}`}>
      <div className="work-timeline__bar-top">
        <div className="session-board-choice" role="group" aria-label={t('sessionTimeline.range.label')}>
          {TIMELINE_RANGES.map((one) => (
            <button key={one} type="button" aria-pressed={one === range} onClick={() => onRange(one)}>{t(TIMELINE_RANGE_LABEL[one])}</button>
          ))}
        </div>
        {wide && <Legend />}
        {actions}
      </div>
      <div className="work-timeline__body">
        {state.kind === 'off' && <p className="session-board__note">{t('sessionBoard.off')}</p>}
        {state.failed && (
          <Banner
            tone="warn"
            icon="alert"
            title={t('sessionTimeline.failed')}
            actions={<Button size="sm" variant="secondary" onClick={state.reload}>{t('sessionBoard.retry')}</Button>}
          />
        )}
        {state.kind === 'loading' && !state.failed && <p className="session-board__note">{t('sessionBoard.loading')}</p>}
        {timeline !== null && timeline.groups.length === 0 && !state.failed && <p className="session-board__note">{t('sessionTimeline.empty')}</p>}
        {timeline !== null && timeline.groups.length > 0 && <Groups timeline={timeline} wide={wide} onGo={onGo} />}
      </div>
    </div>
  );
}
