/**
 * A row's menu opened the way the chip's is (FR-GIT-003 AC-2): right click, Shift+F10 or the
 * menu key on the focused list, and a 500 ms long press. One menu at a time; closing it gives
 * the focus back to the list.
 *
 * @req FR-GIT-021 AC-1
 * @req NFR-GIT-003 AC-3 AC-4
 */
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ContextMenu, type ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import { isContextMenuKey } from '../ContextMenu/contextMenuModel.ts';

export const LONG_PRESS_MS = 500;
/** The browser's own contextmenu after a long press is not a second request. */
const AFTER_PRESS_MS = 800;

type Items = () => ContextMenuItem[] | null;

/** The menu took the focus: the list gets it back, unless it went somewhere else meanwhile. */
function giveBack(to: Element | null) {
  const doc = to?.ownerDocument;
  const active = doc?.activeElement;
  if (!to || !doc || (active && active !== doc.body && !active.closest('.context-menu, .context-menu-dialog'))) return;
  (to as HTMLElement).focus?.({ preventScroll: true });
}

export interface GitRowMenu {
  /** The handlers of a row; restore is the element the focus goes back to. */
  bind: (items: Items, restore: () => Element | null) => {
    onContextMenu: (e: React.MouseEvent) => void;
    onTouchStart: (e: React.TouchEvent) => void;
    onTouchEnd: () => void;
    onTouchMove: () => void;
  };
  /** Shift+F10 or the menu key on a list: the menu of its active row, under that row. True when it opened. */
  onKey: (e: React.KeyboardEvent, items: Items, anchor: Element | null) => boolean;
  element: ReactNode;
}

export function useGitRowMenu(): GitRowMenu {
  const [menu, setMenu] = useState<{ x: number; y: number; items: ContextMenuItem[]; restore: Element | null } | null>(null);
  const press = useRef<{ timer: ReturnType<typeof setTimeout> | null; at: number }>({ timer: null, at: 0 });
  useEffect(() => () => { if (press.current.timer) clearTimeout(press.current.timer); }, []);
  const stop = () => {
    if (press.current.timer) clearTimeout(press.current.timer);
    press.current.timer = null;
  };
  const open = (x: number, y: number, items: ContextMenuItem[] | null, restore: Element | null) => {
    if (items?.length) setMenu({ x, y, items, restore });
  };
  return {
    bind: (items, restore) => ({
      onContextMenu: (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (Date.now() - press.current.at < AFTER_PRESS_MS) return;
        open(e.clientX, e.clientY, items(), restore());
      },
      onTouchStart: (e) => {
        stop();
        const touch = e.touches[0];
        const x = touch?.clientX ?? 0;
        const y = touch?.clientY ?? 0;
        press.current.timer = setTimeout(() => {
          press.current.timer = null;
          press.current.at = Date.now();
          open(x, y, items(), restore());
        }, LONG_PRESS_MS);
      },
      onTouchEnd: stop,
      onTouchMove: stop,
    }),
    onKey: (e, items, anchor) => {
      if (!isContextMenuKey(e)) return false;
      e.preventDefault();
      e.stopPropagation();
      const r = anchor?.getBoundingClientRect();
      open(r ? r.left + 8 : 0, r ? r.bottom : 0, items(), e.currentTarget);
      return true;
    },
    element: menu ? <ContextMenu position={{ x: menu.x, y: menu.y }} items={menu.items} onClose={() => { setMenu(null); giveBack(menu.restore); }} restoreFocusElement={menu.restore} /> : null,
  };
}
