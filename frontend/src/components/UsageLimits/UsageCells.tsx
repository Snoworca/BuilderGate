// FR-USAGE-007 AC-2 AC-7 AC-8, FR-UIDS-016 AC-4: one usage cell (grid or folded rail) and its tooltip.
// Both are hookless so a test can render them from their source; UsageLimitsPanel owns the state.
import { Fragment } from 'react';
import type { CSSProperties, FocusEvent, MouseEvent, PointerEvent, Ref } from 'react';
import { t } from '../../i18n/i18n.ts';
import { AgentMark } from './AgentMark.tsx';
import { SOURCE_KEYS, WINDOW_KEYS } from './usageLimitsMessages.ts';
import { ageText, barWidth, cellAccountName, cellAgentName, cellLabel, cellWindows, resetText, usageCellClassName, type UsageCell } from './usageCellModel.ts';

export type UsageCellVariant = 'grid' | 'rail';

export interface UsageCellHandlers {
  onPointerEnter?: (key: string, event: PointerEvent<HTMLButtonElement>) => void;
  onPointerLeave?: (key: string) => void;
  onPointerDown?: (event: PointerEvent<HTMLButtonElement>) => void;
  onFocus?: (key: string, event: FocusEvent<HTMLButtonElement>) => void;
  onBlur?: (key: string) => void;
  onClick?: (key: string, event: MouseEvent<HTMLButtonElement>) => void;
}

interface UsageCellViewProps {
  cell: UsageCell;
  variant: UsageCellVariant;
  now: number;
  handlers: UsageCellHandlers;
}

/**
 * @req FR-USAGE-007 AC-2 AC-7 AC-8
 * @req FR-UIDS-016 AC-4
 * The mark (with its number) and, per recorded window, a bar -- in the grid with its % beside it,
 * in the rail without. No window names: the tooltip and aria-label carry them.
 */
export function UsageCellView({ cell, variant, now, handlers }: UsageCellViewProps) {
  const key = cell.key;
  const windows = cellWindows(cell);
  const rail = variant === 'rail';
  return (
    <button type="button" data-usage-cell={key} className={usageCellClassName(cell, variant)} aria-label={cellLabel(cell, now)}
      onPointerEnter={(event) => handlers.onPointerEnter?.(key, event)}
      onPointerLeave={() => handlers.onPointerLeave?.(key)}
      onPointerDown={(event) => handlers.onPointerDown?.(event)}
      onFocus={(event) => handlers.onFocus?.(key, event)}
      onBlur={() => handlers.onBlur?.(key)}
      onClick={(event) => handlers.onClick?.(key, event)}>
      <span className={rail ? 'usage-rail-top' : 'usage-cell-id'} aria-hidden="true">
        <AgentMark agent={cell.agent} />
        {cell.index && <span className={cell.index === '?' ? 'usage-cell-idx usage-cell-idx-unknown' : 'usage-cell-idx'}>{cell.index}</span>}
      </span>
      {rail ? (
        <span className="usage-rail-bars" aria-hidden="true">
          {windows.map((w) => (
            <span key={w.kind} className={`usage-rail-bar usage-${w.level}`}><span className="usage-cell-fill" style={{ width: barWidth(w.usedPercent) }} /></span>
          ))}
        </span>
      ) : windows.map((w) => [
        <span key={`${w.kind}-bar`} className={`usage-cell-bar usage-${w.level}`} aria-hidden="true"><span className="usage-cell-fill" style={{ width: barWidth(w.usedPercent) }} /></span>,
        <span key={`${w.kind}-pct`} className={`usage-cell-pct usage-${w.level}`} aria-hidden="true">{w.usedPercent}%</span>,
      ])}
    </button>
  );
}

interface UsageTipProps {
  cell: UsageCell;
  now: number;
  pinned: boolean;
  style: CSSProperties;
  tipRef: Ref<HTMLDivElement>;
  onOpenDetail: () => void;
}

/**
 * @req FR-USAGE-007 AC-8
 * The account name, where it is and when it was read, and both windows with their % and reset.
 * Pinned (a tap on a phone) it offers the detail as a button.
 */
export function UsageTip({ cell, now, pinned, style, tipRef, onOpenDetail }: UsageTipProps) {
  const rows = [['fiveHour', cell.fiveHour], ['weekly', cell.weekly]] as const;
  return (
    <div ref={tipRef} role="tooltip" className={pinned ? 'usage-tip usage-tip-pinned' : 'usage-tip'} style={style}>
      <div className="usage-tip-head">
        <AgentMark agent={cell.agent} />
        <span className={cell.account.unknownAccount ? 'usage-tip-name usage-unknown' : 'usage-tip-name'}>{cellAccountName(cell)}</span>
      </div>
      <div className="usage-tip-sub">
        {cellAgentName(cell)} · {t(SOURCE_KEYS[cell.account.source])} · <span className={cell.account.stale ? 'usage-tip-stale' : undefined}>{ageText(cell.account.observedAt, now)}</span>
      </div>
      <div className="usage-tip-rows">
        {rows.map(([kind, w]) => (
          <Fragment key={kind}>
            <span className="usage-tip-k">{t(WINDOW_KEYS[kind])}</span>
            <span className={w ? `usage-tip-v usage-${w.level}` : 'usage-tip-v'}>{w ? `${w.usedPercent}%` : ''}</span>
            <span className="usage-tip-r">{w ? resetText(w, now) : t('usage.cell.noRecord')}</span>
          </Fragment>
        ))}
      </div>
      {pinned
        ? <button type="button" className="usage-tip-open" onClick={onOpenDetail}>{t('usage.cell.openDetail')}</button>
        : <div className="usage-tip-foot">{t('usage.cell.openHint')}</div>}
    </div>
  );
}
