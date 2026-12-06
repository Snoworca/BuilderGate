// FR-USAGE-007: usage bars under the workspace list, with refresh and settings.
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { FocusEvent, PointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { WindowDialog } from '../dialog';
import { Icon } from '../common/Icon';
import { t } from '../../i18n/i18n.ts';
import { usageLimitsApi } from '../../services/api.ts';
import { useWebSocketActions } from '../../contexts/WebSocketContext';
import { activeAgents, agentClassName, loggedOutAgents } from './usageLimitsModel.ts';
import { ageText, nextTip, resetText, tipPlacement, TIP_ESTIMATED_SIZE, TIP_HOVER_DELAY_MS, usageCells, type TipEvent, type TipState } from './usageCellModel.ts';
import { UsageCellView, UsageTip, type UsageCellHandlers, type UsageCellVariant } from './UsageCells.tsx';
import { AgentMark } from './AgentMark.tsx';
import { AGENT_KEYS, SOURCE_KEYS, WINDOW_KEYS } from './usageLimitsMessages.ts';
import type { UsageAccountView, UsageState, UsageWindowView } from './usageLimitsTypes.ts';
import { USAGE_CHANGED_EVENT, UsageLimitsForm } from './UsageLimitsForm.tsx';
import './UsageLimits.css';

const DEFAULT_POLL_MS = 60_000;
/** FR-USAGE-005 AC-5: the server's broadcast when it has read new values. */
export const USAGE_PUSH_EVENT = 'usage:changed';

function WindowBar({ window, now }: { window: UsageWindowView; now: number }) {
  const used = Math.round(window.usedPercent);
  return (
    <div className="usage-win">
      <span className="usage-win-label">{t(WINDOW_KEYS[window.kind])}</span>
      <div className="usage-bar" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={used} aria-label={t(WINDOW_KEYS[window.kind])}>
        <div className={`usage-bar-fill usage-${window.level}`} style={{ width: `${used}%` }} />
      </div>
      <div className="usage-win-text"><span>{used}%</span><span className="usage-reset">{resetText(window, now)}</span></div>
    </div>
  );
}

function AccountRows({ accounts, now, alwaysNamed = false }: { accounts: UsageAccountView[]; now: number; alwaysNamed?: boolean }) {
  if (accounts.length === 1 && !alwaysNamed) {
    const [only] = accounts;
    return <>{only.windows.map((w) => <WindowBar key={w.kind} window={w} now={now} />)}</>;
  }
  return (
    <>
      {accounts.map((account) => (
        <div key={account.accountKey ?? `?${account.source}`} className={`usage-account${account.stale ? ' usage-stale' : ''}`}>
          {/* The name has a line of its own so a full address is not cut off. */}
          <div className={`usage-account-name${account.unknownAccount ? ' usage-unknown' : ''}`} title={account.label}>{account.unknownAccount ? t('usage.account.unknown') : account.label}</div>
          <div className="usage-account-head">
            <span className="usage-account-where">{t(SOURCE_KEYS[account.source])}</span>
            <span className="usage-age">{ageText(account.observedAt, now)}</span>
          </div>
          {account.windows.map((w) => <WindowBar key={w.kind} window={w} now={now} />)}
        </div>
      ))}
    </>
  );
}

/** @req FR-USAGE-007 AC-1 AC-3 AC-8 AC-9 FR-UIDS-016 AC-4: the grid under the workspace list, or the rail when the sidebar is folded. */
export function UsageLimitsPanel({ variant = 'grid' }: { variant?: UsageCellVariant }) {
  const [state, setState] = useState<UsageState | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [loggedOutOpen, setLoggedOutOpen] = useState(false);
  const [detailOpen, setDetailOpen] = useState(false);
  const [tip, setTip] = useState<TipState>(null);
  const [anchor, setAnchor] = useState<{ key: string; rect: DOMRect } | null>(null);
  const tipRef = useRef<HTMLDivElement | null>(null);
  const [tipSize, setTipSize] = useState(TIP_ESTIMATED_SIZE);
  const hoverTimer = useRef<number | undefined>(undefined);
  const pointerType = useRef('mouse');

  const { registerAppEventHandler } = useWebSocketActions();

  const apply = useCallback((request: Promise<UsageState>) =>
    request.then((next) => { setState(next); setNow(Date.now()); }).catch(() => { /* keep the last view */ }), []);
  const load = useCallback(() => apply(usageLimitsApi.get()), [apply]);
  const reread = useCallback(() => apply(usageLimitsApi.refresh()), [apply]);

  useEffect(() => { load(); }, [load]);

  // FR-USAGE-007 AC-3: a save on the settings page shows here at once.
  useEffect(() => {
    window.addEventListener(USAGE_CHANGED_EVENT, load);
    return () => window.removeEventListener(USAGE_CHANGED_EVENT, load);
  }, [load]);

  // @req FR-USAGE-005 AC-3: the server announces new values as soon as it has read them.
  useEffect(() => registerAppEventHandler(USAGE_PUSH_EVENT, load), [registerAppEventHandler, load]);

  // @req FR-USAGE-005 AC-4: a background tab's timers are throttled, so coming back has the server
  // read the records again, and the ages and countdowns tick between reads.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') reread(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', reread);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', reread);
    };
  }, [reread]);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // FR-USAGE-005 AC-3: the browser also follows the server's refresh interval, should an announcement be missed.
  const pollMs = (state?.settings.refreshSeconds ?? DEFAULT_POLL_MS / 1000) * 1000;
  useEffect(() => {
    const timer = window.setInterval(load, pollMs);
    return () => window.clearInterval(timer);
  }, [load, pollMs]);

  // @req FR-USAGE-007 AC-8: the tooltip. A pinned one closes on a tap outside it and its cells; any closes on Esc.
  const showTip = useCallback((event: TipEvent, rect?: DOMRect) => {
    if (rect && 'key' in event) setAnchor({ key: event.key, rect });
    setTip((current) => nextTip(current, event));
  }, []);
  const tipOpen = tip !== null;
  const tipPinned = tip?.pinned === true;
  useEffect(() => {
    if (!tipOpen) return undefined;
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') showTip({ type: 'escape' }); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [tipOpen, showTip]);
  useEffect(() => {
    if (!tipPinned) return undefined;
    const onDown = (event: Event) => {
      const target = event.target as Element | null;
      if (target && (tipRef.current?.contains(target) || target.closest?.('[data-usage-cell]'))) return;
      showTip({ type: 'outside' });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [tipPinned, showTip]);
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  // Scrolling moves the cell: a hovering tooltip closes, a pinned one follows its cell.
  useEffect(() => {
    if (!tip) return undefined;
    const onScroll = () => {
      window.clearTimeout(hoverTimer.current);
      if (!tip.pinned) { showTip({ type: 'scroll' }); return; }
      const button = [...document.querySelectorAll<HTMLButtonElement>('[data-usage-cell]')].find((el) => el.dataset.usageCell === tip.key);
      if (button) setAnchor({ key: tip.key, rect: button.getBoundingClientRect() });
    };
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', onScroll, { capture: true });
  }, [tip, showTip]);
  // The tooltip is placed with its measured size, so one near the window's edge stays inside it.
  useLayoutEffect(() => {
    const el = tipRef.current;
    if (!el) return;
    const width = el.offsetWidth;
    const height = el.offsetHeight;
    if (width > 0 && height > 0 && (width !== tipSize.width || height !== tipSize.height)) setTipSize({ width, height });
  });

  const refresh = () => {
    setSpinning(true);
    void reread().finally(() => setSpinning(false));
  };

  if (!state || !state.settings.showInSidebar) return null;
  const claudeOff = !state.settings.claudeCollection;
  const agents = activeAgents(state.view);
  const loggedOut = loggedOutAgents(state.view);
  const anyLoggedOut = loggedOut.length > 0;
  const hasClaude = agents.some((agent) => agent.agent === 'claude');

  const cells = usageCells(state.view);
  const showClaudeOff = claudeOff && !hasClaude;
  const openDetail = () => { window.clearTimeout(hoverTimer.current); showTip({ type: 'open' }); load(); setDetailOpen(true); };
  const handlers: UsageCellHandlers = {
    onPointerEnter: (key, event: PointerEvent<HTMLButtonElement>) => {
      if (event.pointerType !== 'mouse') return;
      const rect = event.currentTarget.getBoundingClientRect();
      window.clearTimeout(hoverTimer.current);
      hoverTimer.current = window.setTimeout(() => showTip({ type: 'hoverElapsed', key }, rect), TIP_HOVER_DELAY_MS);
    },
    onPointerLeave: (key) => { window.clearTimeout(hoverTimer.current); showTip({ type: 'leave', key }); },
    onPointerDown: (event) => { pointerType.current = event.pointerType; },
    onFocus: (key, event: FocusEvent<HTMLButtonElement>) => {
      if (event.currentTarget.matches(':focus-visible')) showTip({ type: 'focus', key }, event.currentTarget.getBoundingClientRect());
    },
    onBlur: (key) => showTip({ type: 'blur', key }),
    // A tap on a phone pins the tooltip; its button opens the detail. A click or Enter opens the detail.
    onClick: (key, event) => {
      const tapped = event.detail !== 0 && pointerType.current === 'touch';
      if (tapped) showTip({ type: 'tap', key }, event.currentTarget.getBoundingClientRect());
      else openDetail();
    },
  };
  const tipCell = tip && anchor?.key === tip.key ? cells.find((cell) => cell.key === tip.key) : undefined;
  const placement = tipCell && anchor ? tipPlacement(anchor.rect, variant, { width: window.innerWidth, height: window.innerHeight }, tipSize) : null;

  return (
    <div className={variant === 'rail' ? 'usage-panel usage-panel-rail' : 'usage-panel usage-panel-compact'} data-testid="usage-limits-panel">
      {/* @req FR-USAGE-007 AC-9: nothing recorded keeps one line that opens the detail. */}
      {cells.length === 0 ? (
        <button type="button" className="usage-empty" onClick={openDetail}
          title={variant === 'rail' ? t('usage.cell.noRecords') : undefined} aria-label={variant === 'rail' ? t('usage.cell.noRecords') : undefined}>
          {variant === 'rail' ? '-' : t('usage.cell.noRecords')}
        </button>
      ) : (
        <div className="usage-grid" role="group" aria-label={t('usage.cell.group')}>
          {cells.map((cell) => <UsageCellView key={cell.key} cell={cell} variant={variant} now={now} handlers={handlers} />)}
        </div>
      )}
      {tipCell && placement && createPortal(
        <UsageTip cell={tipCell} now={now} pinned={tip?.pinned === true} tipRef={tipRef} onOpenDetail={openDetail}
          style={{ left: placement.left, top: placement.top }} />,
        document.body,
      )}
      {detailOpen && (
        <WindowDialog fitContent dialogId="usage-limits-detail" title={t('usage.panel.title')} mode="modal"
          defaultRect={{ x: 160, y: 80, width: 420, height: 480 }} minSize={{ width: 300, height: 200 }} onClose={() => setDetailOpen(false)}>
          <div className="usage-panel usage-detail">
            <div className="usage-panel-head">
              <span className="usage-panel-title" />
              {anyLoggedOut && (
                <button type="button" className="usage-icon-btn" title={t('usage.panel.showLoggedOut')} aria-label={t('usage.panel.showLoggedOut')}
                  onClick={() => { load(); setLoggedOutOpen(true); }}><Icon name="archive" size={15} /></button>
              )}
              <button type="button" className={`usage-icon-btn${spinning ? ' usage-spin' : ''}`} title={t('usage.panel.refresh')} aria-label={t('usage.panel.refresh')} onClick={refresh}><Icon name="refresh" size={15} /></button>
              <button type="button" className="usage-icon-btn" title={t('usage.panel.settings')} aria-label={t('usage.panel.settings')} onClick={() => setSettingsOpen(true)}><Icon name="settings" size={15} /></button>
            </div>
            {showClaudeOff && (
              <div className="usage-agent">
                <div className="usage-agent-head"><AgentMark agent="claude" /><span className="usage-agent-name">{t(AGENT_KEYS.claude)}</span></div>
                <div className="usage-off">{t('usage.panel.claudeOff')} <button type="button" className="usage-link" onClick={() => setSettingsOpen(true)}>{t('usage.panel.turnOn')}</button></div>
              </div>
            )}
            {/* @req FR-USAGE-007 AC-9: with nothing recorded the detail says how to get records. */}
            {cells.length === 0 && !claudeOff && (
              <div className="usage-off">{t('usage.panel.onlyLoggedOut')} <button type="button" className="usage-link" onClick={() => setSettingsOpen(true)}>{t('usage.panel.openSettings')}</button></div>
            )}
            {agents.map((group) => (
              <div key={group.agent} className={agentClassName(group.accounts)}>
                <div className="usage-agent-head">
                  <AgentMark agent={group.agent} />
                  <span className="usage-agent-name">{t(AGENT_KEYS[group.agent])}</span>
                  {group.accounts.length === 1 && <span className="usage-age">{ageText(group.accounts[0].observedAt, now)}</span>}
                </div>
                <AccountRows accounts={group.accounts} now={now} />
              </div>
            ))}
          </div>
        </WindowDialog>
      )}
      {/* FR-USAGE-007 AC-6: read once when it opens; these records no longer change. */}
      {loggedOutOpen && (
        <WindowDialog fitContent dialogId="usage-limits-logged-out" title={t('usage.loggedOut.title')} mode="modal"
          defaultRect={{ x: 180, y: 80, width: 420, height: 460 }} minSize={{ width: 300, height: 220 }} onClose={() => setLoggedOutOpen(false)}>
          <div className="usage-panel usage-logged-out-dialog">
            <div className="usage-off">{t('usage.loggedOut.note')}</div>
            {loggedOut.length === 0 && <div className="usage-off">{t('usage.loggedOut.none')}</div>}
            {loggedOut.map((group) => (
              <div key={group.agent} className="usage-agent">
                <div className="usage-agent-head"><AgentMark agent={group.agent} /><span className="usage-agent-name">{t(AGENT_KEYS[group.agent])}</span></div>
                <AccountRows accounts={group.accounts} now={now} alwaysNamed />
              </div>
            ))}
          </div>
        </WindowDialog>
      )}
      {settingsOpen && (
        <WindowDialog fitContent dialogId="usage-limits-settings" title={t('usage.dialog.title')} mode="modal"
          defaultRect={{ x: 160, y: 60, width: 600, height: 680 }} minSize={{ width: 380, height: 420 }} onClose={() => setSettingsOpen(false)}>
          <UsageLimitsForm onCancel={() => setSettingsOpen(false)} onSaved={(next) => { setState(next); setSettingsOpen(false); }} />
        </WindowDialog>
      )}
    </div>
  );
}
