// FR-USAGE-007 AC-1 AC-2 AC-7 AC-8, FR-UIDS-016 AC-4: the sidebar usage cells, apart from React so
// the layout decisions can be tested -- which accounts get a cell, in what order, which bars show,
// and what the tooltip and aria-label say.
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { durationParts } from './usageLimitsModel.ts';
import { AGENT_KEYS, SOURCE_KEYS, WINDOW_KEYS } from './usageLimitsMessages.ts';
import type { UsageAccountView, UsageAgent, UsageLevel, UsageSource, UsageState, UsageWindowKind, UsageWindowView } from './usageLimitsTypes.ts';

type UsageView = UsageState['view'];

export interface UsageCellWindow {
  kind: UsageWindowKind;
  /** Whole percent; a window that has reset counts as 0. */
  usedPercent: number;
  level: UsageLevel;
  resetsAt: number | null;
  reset: boolean;
}

export interface UsageCell {
  key: string;
  agent: UsageAgent;
  /** '' alone, '1', '2', ... among several accounts of one agent, '?' for an unknown account. */
  index: string;
  account: UsageAccountView;
  fiveHour: UsageCellWindow | null;
  weekly: UsageCellWindow | null;
}

const AGENT_ORDER: readonly UsageAgent[] = ['claude', 'codex'];
const SOURCE_ORDER: Record<UsageSource, number> = { windows: 0, local: 1, wsl: 2 };

function cellWindow(window: UsageWindowView | undefined): UsageCellWindow | null {
  if (!window) return null;
  return {
    kind: window.kind,
    usedPercent: window.reset ? 0 : Math.round(window.usedPercent),
    level: window.reset ? 'plenty' : window.level,
    resetsAt: window.resetsAt,
    reset: window.reset,
  };
}

/**
 * @req FR-USAGE-007 AC-1 AC-8
 * One cell per logged-in account with at least one window: Claude then Codex; within an agent
 * Windows, local, WSL, then name in the UI language, an unknown account last. An agent with no
 * records has no cell. Several accounts of one agent are numbered; an unknown one reads ?.
 */
export function usageCells(view: UsageView, language: string = activeLanguage()): UsageCell[] {
  const collator = new Intl.Collator(language);
  return AGENT_ORDER.flatMap((agent) => {
    const accounts = view.agents
      .filter((group) => group.agent === agent)
      .flatMap((group) => group.accounts)
      .filter((account) => !account.loggedOut && account.windows.length > 0)
      .sort((a, b) => Number(a.unknownAccount) - Number(b.unknownAccount)
        || SOURCE_ORDER[a.source] - SOURCE_ORDER[b.source]
        || collator.compare(a.label, b.label));
    let number = 0;
    return accounts.map((account): UsageCell => {
      if (!account.unknownAccount) number += 1;
      const index = account.unknownAccount ? '?' : accounts.length > 1 ? String(number) : '';
      return {
        key: `${agent}:${account.accountKey ?? `?${account.source}`}`,
        agent,
        index,
        account,
        fiveHour: cellWindow(account.windows.find((w) => w.kind === 'fiveHour')),
        weekly: cellWindow(account.windows.find((w) => w.kind === 'weekly')),
      };
    });
  });
}

/** @req FR-USAGE-007 AC-2 AC-7: the windows a cell draws, 5-hour on top; a missing one draws nothing. */
export function cellWindows(cell: UsageCell): UsageCellWindow[] {
  return [cell.fiveHour, cell.weekly].filter((w): w is UsageCellWindow => w !== null);
}

/** @req FR-USAGE-007 AC-2 AC-7: one window left centres it in a cell of the same height; a stale cell is dimmed. */
export function usageCellClassName(cell: UsageCell, variant: 'grid' | 'rail'): string {
  return [
    variant === 'rail' ? 'usage-rail-cell' : 'usage-cell',
    cellWindows(cell).length === 1 ? 'usage-cell-single' : '',
    cell.account.stale ? 'usage-stale' : '',
  ].filter(Boolean).join(' ');
}

/** @req FR-USAGE-007 AC-2: a used window of 1% or more is drawn at least 2 px wide. */
export function barWidth(usedPercent: number): string {
  return usedPercent > 0 ? `max(2px, ${usedPercent}%)` : '0%';
}

export function resetText(window: Pick<UsageWindowView, 'reset' | 'resetsAt'>, now: number): string {
  if (window.reset) return t('usage.reset.done');
  if (window.resetsAt === null) return '';
  const { days, hours, minutes } = durationParts(window.resetsAt - now);
  const span = days > 0 ? t('usage.duration.daysHours', { days, hours }) : hours > 0 ? t('usage.duration.hoursMinutes', { hours, minutes }) : t('usage.duration.minutes', { minutes });
  return t('usage.reset.in', { time: span });
}

export function ageText(observedAt: number, now: number): string {
  const minutes = Math.floor((now - observedAt) / 60_000);
  if (minutes < 1) return t('usage.age.now');
  if (minutes < 60) return t('usage.age.minutes', { minutes });
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? t('usage.age.hours', { hours }) : t('usage.age.days', { days: Math.floor(hours / 24) });
}

/** The agent name with the account's number, as the tooltip and label say it. */
export function cellAgentName(cell: UsageCell): string {
  const agent = t(AGENT_KEYS[cell.agent]);
  return cell.index && cell.index !== '?' ? t('usage.cell.agentIndex', { agent, index: cell.index }) : agent;
}

export function cellAccountName(cell: UsageCell): string {
  return cell.account.unknownAccount ? t('usage.account.unknown') : cell.account.label;
}

function windowPhrase(kind: UsageWindowKind, window: UsageCellWindow | null, now: number): string {
  const name = t(WINDOW_KEYS[kind]);
  if (!window) return t('usage.cell.noWindow', { window: name });
  const reset = resetText(window, now);
  return reset
    ? t('usage.cell.window', { window: name, percent: window.usedPercent, reset })
    : t('usage.cell.windowNoReset', { window: name, percent: window.usedPercent });
}

/** @req FR-USAGE-007 AC-8: agent and number, account, where, and both windows with their reset. */
export function cellLabel(cell: UsageCell, now: number): string {
  return t('usage.cell.label', {
    agent: cellAgentName(cell),
    account: cellAccountName(cell),
    source: t(SOURCE_KEYS[cell.account.source]),
    five: windowPhrase('fiveHour', cell.fiveHour, now),
    weekly: windowPhrase('weekly', cell.weekly, now),
  });
}

const TIP_GAP = 6;

/** The size a tooltip is drawn at before it has been measured. */
export const TIP_ESTIMATED_SIZE = { width: 244, height: 120 };

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(value, max));

/**
 * @req FR-USAGE-007 AC-8
 * @req FR-UIDS-016 AC-4
 * Where the tooltip goes: above the cell, below it when there is no room; from the folded rail, to
 * its right. Either way it is kept inside the window, so the bottom cell's tooltip moves up.
 */
export function tipPlacement(
  cell: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>,
  variant: 'grid' | 'rail',
  viewport: { width: number; height: number },
  tip: { width: number; height: number },
): { left: number; top: number } {
  let left = cell.left;
  let top = cell.top;
  if (variant === 'rail') {
    left = cell.right + TIP_GAP;
  } else {
    const above = cell.top - TIP_GAP - tip.height;
    top = above >= TIP_GAP ? above : cell.bottom + TIP_GAP;
  }
  return {
    left: clamp(left, TIP_GAP, viewport.width - tip.width - TIP_GAP),
    top: clamp(top, TIP_GAP, viewport.height - tip.height - TIP_GAP),
  };
}

/** @req FR-USAGE-007 AC-8: how long the mouse rests on a cell before its tooltip shows. */
export const TIP_HOVER_DELAY_MS = 300;

export type TipState = { key: string; pinned: boolean } | null;
export type TipEvent =
  | { type: 'hoverElapsed' | 'focus' | 'tap' | 'leave' | 'blur'; key: string }
  | { type: 'outside' | 'escape' | 'open' | 'scroll' };

/**
 * @req FR-USAGE-007 AC-8
 * The tooltip: a resting mouse or keyboard focus shows it, leaving hides it; a tap pins it (a
 * second tap on the same cell, a tap outside, Esc or opening the detail closes it). Scrolling closes
 * a tooltip that is not pinned.
 */
export function nextTip(state: TipState, event: TipEvent): TipState {
  switch (event.type) {
    case 'hoverElapsed':
    case 'focus':
      return state?.pinned ? state : { key: event.key, pinned: false };
    case 'leave':
    case 'blur':
      return state && !state.pinned && state.key === event.key ? null : state;
    case 'tap':
      return state?.pinned && state.key === event.key ? null : { key: event.key, pinned: true };
    case 'scroll':
      return state?.pinned ? state : null;
    default:
      return null;
  }
}
