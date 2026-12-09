// FR-UIDS-034: a side panel dock area of the desktop, left between the workspace sidebar and the terminal area or right
// beside it. Its open panels stack top to bottom with a splitter between them, or merge into one tabbed group; each
// panel's header holds its title, its owner's buttons, an arrange menu and a fold button. The area has one width,
// sized from its inner edge, and folds to a narrow bar of the panels' icons and counts. An area with no open panel
// takes no space, and a phone draws none: each panel keeps its own phone presentation there.
import { Fragment, useCallback, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { useResponsive } from '../../hooks/useResponsive';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu';
import { Icon } from '../common/Icon.tsx';
import { IconButton } from '../common/IconButton';
import {
  moveSideDockPanel,
  resizeSideDockSplit,
  revealSideDockPanel,
  setSideDockActive,
  setSideDockAreaCollapsed,
  setSideDockAreaWidth,
  setSideDockMerged,
  setSideDockPanelCollapsed,
  sideDockAreaView,
  sideDockPanelMenu,
  sideDockStore,
  useSideDockLayout,
  type SideDockMenuAction,
  type SideDockSide,
} from './sideDockModel.ts';
import { setSideDockPlace, useSideDockPanels, type SideDockPanelInfo } from './sideDockPanels.ts';
import './SideDock.css';

const AREA_LABEL = { left: 'sideDock.left', right: 'sideDock.right' } satisfies Record<SideDockSide, MessageKey>;
const MENU_LABEL = {
  up: 'sideDock.moveUp',
  down: 'sideDock.moveDown',
  merge: 'sideDock.merge',
  split: 'sideDock.split',
  left: 'sideDock.moveLeft',
  right: 'sideDock.moveRight',
} satisfies Record<SideDockMenuAction, MessageKey>;
const MENU_ICON = { up: 'arrow-up', down: 'arrow-down', merge: 'tabs', split: 'rows', left: 'chevron-left', right: 'chevron-right' } as const;

/** Width and height steps of the keyboard on the edges. */
const WIDTH_STEP = 16;
const WEIGHT_STEP = 0.1;

// @req FR-UIDS-034 AC-1 AC-2 AC-3 AC-4 AC-5
export function SideDockArea({ side }: { side: SideDockSide }) {
  const { isMobile } = useResponsive();
  const layout = useSideDockLayout();
  const panels = useSideDockPanels();
  const open = [...panels.keys()];
  const panelsRef = useRef<HTMLDivElement | null>(null);
  const [menu, setMenu] = useState<{ id: string; x: number; y: number; button: HTMLElement } | null>(null);

  // @req FR-UIDS-034 AC-1 AC-5: the inner edge sizes the area: the left edge of the right area, the right edge of the left one.
  const onResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = sideDockStore.getState().areas[side].width;
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const resize = (move: PointerEvent) => {
      const delta = side === 'right' ? startX - move.clientX : move.clientX - startX;
      sideDockStore.update((current) => setSideDockAreaWidth(current, side, startWidth + delta));
    };
    const end = () => {
      target.removeEventListener('pointermove', resize);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    target.addEventListener('pointermove', resize);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  }, [side]);
  const onResizeKey = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    const wider = side === 'right' ? 'ArrowLeft' : 'ArrowRight';
    const narrower = side === 'right' ? 'ArrowRight' : 'ArrowLeft';
    if (event.key !== wider && event.key !== narrower) return;
    event.preventDefault();
    const step = event.key === wider ? WIDTH_STEP : -WIDTH_STEP;
    sideDockStore.update((current) => setSideDockAreaWidth(current, side, current.areas[side].width + step));
  }, [side]);

  if (isMobile) return null;
  const view = sideDockAreaView(layout, side, open);
  if (view.empty) return null;

  const info = (id: string): SideDockPanelInfo => panels.get(id) ?? { title: id, icon: 'document' };
  const run = (id: string, action: SideDockMenuAction) => {
    sideDockStore.update((current) => {
      if (action === 'merge' || action === 'split') return setSideDockMerged(current, side, action === 'merge', open);
      return moveSideDockPanel(current, id, action, open);
    });
  };
  const menuItems = (id: string): ContextMenuItem[] => sideDockPanelMenu(layout, id, open).map((entry) => ({
    label: t(MENU_LABEL[entry.action]),
    icon: MENU_ICON[entry.action],
    disabled: !entry.enabled,
    onClick: () => run(id, entry.action),
  }));
  const expanded = view.panels.filter((panel) => !panel.collapsed && (!view.merged || panel.id === view.active));

  // @req FR-UIDS-034 AC-1: the splitter between two stacked panels moves height from one to the other.
  const onSplitStart = (upper: string, lower: string) => (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startY = event.clientY;
    const height = panelsRef.current?.getBoundingClientRect().height ?? 0;
    const total = expanded.reduce((sum, panel) => sum + panel.grow, 0);
    const start = sideDockStore.getState();
    const target = event.currentTarget;
    target.setPointerCapture?.(event.pointerId);
    const resize = (move: PointerEvent) => {
      if (height <= 0) return;
      const delta = ((move.clientY - startY) / height) * total;
      sideDockStore.update(() => resizeSideDockSplit(start, upper, lower, delta));
    };
    const end = () => {
      target.removeEventListener('pointermove', resize);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    target.addEventListener('pointermove', resize);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  };
  const onSplitKey = (upper: string, lower: string) => (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    sideDockStore.update((current) => resizeSideDockSplit(current, upper, lower, event.key === 'ArrowDown' ? WEIGHT_STEP : -WEIGHT_STEP));
  };

  const first = view.panels[0]?.id;
  return (
    <aside
      className={`side-dock side-dock-${side}${view.collapsed ? ' side-dock-collapsed' : ''}`}
      style={view.collapsed ? undefined : { width: view.width }}
      aria-label={t(AREA_LABEL[side])}
      data-side-dock={side}
    >
      {!view.collapsed && (
        <div
          className="side-dock-resize"
          role="separator"
          aria-orientation="vertical"
          aria-label={t('sideDock.resize')}
          aria-valuenow={view.width}
          tabIndex={0}
          onPointerDown={onResizeStart}
          onKeyDown={onResizeKey}
        />
      )}
      {view.collapsed && (
        // @req FR-UIDS-034 AC-4: the folded area is a bar of the panels' icons and counts.
        <div className="side-dock-bar">
          {view.panels.map((panel) => {
            const { title, icon, count } = info(panel.id);
            return (
              <button
                key={panel.id}
                type="button"
                className="side-dock-bar-item"
                aria-label={t('sideDock.expand', { title })}
                title={t('sideDock.expand', { title })}
                aria-expanded={false}
                data-side-dock-bar={panel.id}
                onClick={() => sideDockStore.update((current) => revealSideDockPanel(current, panel.id))}
              >
                <Icon name={icon} size={18} />
                {count !== null && count !== undefined && <span className="ui-badge ui-badge-accent side-dock-count">{count}</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="side-dock-panels" ref={panelsRef} hidden={view.collapsed}>
        {view.merged && view.panels.length > 1 && (
          // @req FR-UIDS-034 AC-2: merged panels are the tabs of one group.
          <div className="side-dock-tabs" role="tablist" aria-label={t('sideDock.tabs')}>
            {view.panels.map((panel) => {
              const { title, icon } = info(panel.id);
              const selected = panel.id === view.active;
              return (
                <button
                  key={panel.id}
                  type="button"
                  role="tab"
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  className={selected ? 'side-dock-tab side-dock-tab-selected' : 'side-dock-tab'}
                  onClick={() => sideDockStore.update((current) => setSideDockActive(current, side, panel.id))}
                >
                  <Icon name={icon} size={14} />
                  <span className="side-dock-tab-title">{title}</span>
                </button>
              );
            })}
          </div>
        )}
        {view.panels.map((panel, index) => {
          const previous = view.panels[index - 1];
          const split = !view.merged && previous !== undefined && !previous.collapsed && !panel.collapsed;
          return (
            <Fragment key={panel.id}>
              {split && (
                <div
                  className="side-dock-split"
                  role="separator"
                  aria-orientation="horizontal"
                  aria-label={t('sideDock.splitHeight')}
                  tabIndex={0}
                  onPointerDown={onSplitStart(previous.id, panel.id)}
                  onKeyDown={onSplitKey(previous.id, panel.id)}
                />
              )}
              <SideDockPanelFrame
                id={panel.id}
                info={info(panel.id)}
                collapsed={panel.collapsed}
                grow={panel.grow}
                hidden={view.merged && panel.id !== view.active}
                withAreaFold={panel.id === first || (view.merged && panel.id === view.active)}
                side={side}
                onMenu={(button) => {
                  const box = button.getBoundingClientRect();
                  setMenu({ id: panel.id, x: box.left, y: box.bottom, button });
                }}
              />
            </Fragment>
          );
        })}
      </div>
      {menu !== null && (
        <ContextMenu
          position={{ x: menu.x, y: menu.y }}
          items={menuItems(menu.id)}
          title={t('sideDock.arrange')}
          restoreFocusElement={menu.button}
          onClose={() => setMenu(null)}
        />
      )}
    </aside>
  );
}

interface SideDockPanelFrameProps {
  id: string;
  info: SideDockPanelInfo;
  collapsed: boolean;
  grow: number;
  /** Another tab of a merged group shows. */
  hidden: boolean;
  /** This header also folds the whole area. */
  withAreaFold: boolean;
  side: SideDockSide;
  onMenu: (button: HTMLElement) => void;
}

// @req FR-UIDS-034 AC-1 AC-2 AC-3 AC-4
/** One panel: its header, and the body its owner draws into, kept while folded or behind another tab. */
function SideDockPanelFrame({ id, info, collapsed, grow, hidden, withAreaFold, side, onMenu }: SideDockPanelFrameProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const setBody = useCallback((element: HTMLDivElement | null) => {
    bodyRef.current = element;
    setSideDockPlace(id, 'body', element);
  }, [id]);
  const setActions = useCallback((element: HTMLSpanElement | null) => setSideDockPlace(id, 'actions', element), [id]);
  // A body that is not displayed loses its scroll offsets in a browser: they are noted while it shows and given back.
  const scrollsRef = useRef(new Map<Element, { top: number; left: number }>());
  useLayoutEffect(() => {
    const body = bodyRef.current;
    if (body === null) return undefined;
    const onScroll = (event: Event) => {
      const target = event.target as Element | null;
      if (target === null || typeof target.scrollTop !== 'number' || body.closest('[hidden]') !== null) return;
      scrollsRef.current.set(target, { top: target.scrollTop, left: target.scrollLeft });
    };
    body.addEventListener('scroll', onScroll, true);
    return () => body.removeEventListener('scroll', onScroll, true);
  }, []);
  const bodyShown = !collapsed && !hidden;
  useLayoutEffect(() => {
    if (!bodyShown) return;
    for (const [element, position] of scrollsRef.current) {
      if (!element.isConnected) {
        scrollsRef.current.delete(element);
        continue;
      }
      element.scrollTop = position.top;
      element.scrollLeft = position.left;
    }
  }, [bodyShown]);
  useLayoutEffect(() => () => {
    setSideDockPlace(id, 'body', null);
    setSideDockPlace(id, 'actions', null);
  }, [id]);
  return (
    <section
      className={collapsed ? 'side-dock-panel side-dock-panel-collapsed' : 'side-dock-panel'}
      style={collapsed ? undefined : { flexGrow: grow }}
      hidden={hidden}
      data-side-dock-panel={id}
      aria-label={info.title}
    >
      <header className="side-dock-panel-header">
        <Icon name={info.icon} size={16} />
        <h2 className="side-dock-panel-title">{info.title}</h2>
        <span className="side-dock-panel-actions" ref={setActions} />
        <IconButton
          icon="more"
          label={t('sideDock.arrange')}
          aria-haspopup="menu"
          className="side-dock-arrange"
          onClick={(event) => onMenu(event.currentTarget)}
        />
        <IconButton
          icon={collapsed ? 'chevron-right' : 'chevron-down'}
          label={t(collapsed ? 'sideDock.expandPanel' : 'sideDock.collapsePanel')}
          aria-expanded={!collapsed}
          className="side-dock-fold"
          onClick={() => sideDockStore.update((current) => setSideDockPanelCollapsed(current, id, !collapsed))}
        />
        {withAreaFold && (
          <IconButton
            icon={side === 'right' ? 'chevron-right' : 'chevron-left'}
            label={t('sideDock.collapseArea')}
            className="side-dock-fold-area"
            onClick={() => sideDockStore.update((current) => setSideDockAreaCollapsed(current, side, true))}
          />
        )}
      </header>
      <div className="side-dock-panel-body" ref={setBody} hidden={!bodyShown} />
    </section>
  );
}
