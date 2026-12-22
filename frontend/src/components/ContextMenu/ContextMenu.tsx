import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { useResponsive } from '../../hooks/useResponsive';
import { isHTMLElementNode, useOwnerDocument } from '../popout/ownerDocument.ts';
import { Icon, isIconName } from '../common';
import {
  createContextMenuChildPage,
  formatContextMenuPath,
  resolveContextMenuPages,
  type ContextMenuNavigationPage,
} from './contextMenuNavigation';
import { placeRootContextMenu, placeSubContextMenu } from './contextMenuGeometry';
import { normalizeContextMenuItems, shouldBackdropPressClose } from './contextMenuModel';
import { useContextMenuHistory } from './useContextMenuHistory';
import './ContextMenu.css';
import { t } from '../../i18n/i18n.ts';

export interface ContextMenuActionItem {
  label: string;
  /**
   * Extra classes for this row alone.
   *
   * A caller whose rows differ from every other menu's -- the editor tray, whose
   * rows are absolute paths -- styles them through this rather than by reaching
   * for `.context-menu-item`, which would repaint every menu in the application.
   */
  className?: string;
  /**
   * A glyph name from the shared icon set draws that icon (FR-UIDS-001). Any
   * other string is caller data -- a shell's own mark, say -- and is shown as
   * text, never interpreted as markup.
   */
  icon?: string;
  onClick?: () => void;
  disabled?: boolean;
  destructive?: boolean;
  /** Given for one choice of several: whether it is the present one. A check at the end marks it. @req FR-SBOARD-014 AC-6 */
  checked?: boolean;
  shortcut?: string;
  /** A tooltip, e.g. why a disabled entry cannot be used. */
  title?: string;
  /**
   * A second, smaller line under the label, e.g. a file's folder. With it the
   * label wraps instead of being cut, so a long file name stays readable (FR-ARCH-013 AC-7).
   */
  description?: string;
  children?: ContextMenuItem[];
  separator?: false;
}

export interface ContextMenuSeparatorItem {
  separator: true;
  /** Names the entries that follow; drawn in place of the line. @req FR-TODO-010 AC-4 */
  heading?: string;
}

export type ContextMenuItem = ContextMenuActionItem | ContextMenuSeparatorItem;

interface Props {
  position: { x: number; y: number };
  onClose: () => void;
  items: ContextMenuItem[];
  restoreFocusElement?: Element | null;
  /** The phone sheet's title; the generic "Menu" when absent. @req FR-UIDS-023 AC-5 */
  title?: string;
}

function MenuItemIcon({ icon }: { icon: string }) {
  return (
    <span className="context-menu-icon">
      {isIconName(icon) ? <Icon name={icon} size={16} /> : icon}
    </span>
  );
}

function CheckedMark() {
  return (
    <span className="context-menu-arrow">
      <Icon name="check" size={16} />
    </span>
  );
}

function SubmenuArrow() {
  return (
    <span className="context-menu-arrow">
      <Icon name="chevron-right" size={14} />
    </span>
  );
}

function getEnabledMenuItems(menu: HTMLElement): HTMLElement[] {
  return Array.from(menu.children).filter((child): child is HTMLElement => {
    // @req FR-UIDS-028 AC-8: by node type, since a menu drawn in a separate window is made of that
    // window's nodes, which fail `instanceof HTMLElement`.
    return isHTMLElementNode(child)
      && child.classList.contains('context-menu-item')
      && !child.classList.contains('disabled')
      && child.getAttribute('aria-disabled') !== 'true';
  });
}

function focusFirstMenuItem(menu: HTMLElement): void {
  getEnabledMenuItems(menu)[0]?.focus({ preventScroll: true });
}

function focusMenuItemByOffset(current: HTMLElement, offset: number): void {
  const menu = current.closest<HTMLElement>('.context-menu');
  if (!menu) {
    return;
  }
  const items = getEnabledMenuItems(menu);
  if (items.length === 0) {
    return;
  }
  const currentIndex = Math.max(0, items.indexOf(current));
  const nextIndex = (currentIndex + offset + items.length) % items.length;
  items[nextIndex]?.focus({ preventScroll: true });
}

function focusBoundaryMenuItem(current: HTMLElement, boundary: 'first' | 'last'): void {
  const menu = current.closest<HTMLElement>('.context-menu');
  if (!menu) {
    return;
  }
  const items = getEnabledMenuItems(menu);
  const target = boundary === 'first' ? items[0] : items[items.length - 1];
  target?.focus({ preventScroll: true });
}

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  const selector = [
    'button:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    'textarea:not([disabled])',
    'a[href]',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  return Array.from(container.querySelectorAll<HTMLElement>(selector)).filter(element => {
    return element.offsetWidth > 0 || element.offsetHeight > 0 || element === document.activeElement;
  });
}

// REL-BGSTAB-052: held weakly, and only while still in the document, so the element of a
// closed window (an editor, a dialog) does not keep that whole detached tree alive.
let lastFocusedRef: WeakRef<Element> | null = null;
function lastFocusedElement(): Element | null {
  const element = lastFocusedRef?.deref() ?? null;
  return element?.isConnected ? element : null;
}

if (typeof document !== 'undefined') {
  document.addEventListener('focusin', (event) => {
    if (!(event.target instanceof Element)) {
      return;
    }
    if (event.target.closest('.context-menu') || event.target.closest('.context-menu-dialog')) {
      return;
    }
    lastFocusedRef = new WeakRef(event.target);
  }, true);
}

function getPreviousActiveElement(): Element | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const activeElement = document.activeElement;
  if (
    activeElement instanceof Element
    && (activeElement.closest('.context-menu') || activeElement.closest('.context-menu-dialog'))
  ) {
    return lastFocusedElement();
  }
  if (activeElement && activeElement !== document.body && activeElement !== document.documentElement) {
    return activeElement;
  }
  return lastFocusedElement();
}

// ---------------------------------------------------------------------------
// Submenu component (rendered recursively)
// ---------------------------------------------------------------------------

interface SubmenuProps {
  items: ContextMenuItem[];
  parentRect: DOMRect;
  onClose: () => void;
  onNavigateBack: () => void;
  autoFocusFirst?: boolean;
}

function Submenu({ items, parentRect, onClose, onNavigateBack, autoFocusFirst }: SubmenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  // @req FR-UIDS-028 AC-8: the window the menu is drawn in.
  const owner = useOwnerDocument();

  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!menu) return;

    const rect = menu.getBoundingClientRect();
    const placement = placeSubContextMenu(
      {
        left: parentRect.left,
        top: parentRect.top,
        width: parentRect.width,
        height: parentRect.height,
      },
      { width: rect.width, height: rect.height },
      { width: owner.window.innerWidth, height: owner.window.innerHeight },
    );

    menu.style.left = `${placement.left}px`;
    menu.style.top = `${placement.top}px`;
    menu.style.maxWidth = `${placement.maxWidth}px`;
    menu.style.maxHeight = `${placement.maxHeight}px`;
  }, [owner, parentRect]);

  useEffect(() => {
    if (!autoFocusFirst) {
      return;
    }
    const ownerWindow = owner.window;
    const frame = ownerWindow.requestAnimationFrame(() => {
      if (menuRef.current) {
        focusFirstMenuItem(menuRef.current);
      }
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [autoFocusFirst, owner]);

  return (
    <div ref={menuRef} className="context-menu context-submenu" style={{ left: 0, top: 0 }}>
      <MenuItemList items={items} onClose={onClose} onNavigateBack={onNavigateBack} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Single menu item with optional submenu hover logic
// ---------------------------------------------------------------------------

interface MenuItemRowProps {
  item: ContextMenuActionItem;
  onClose: () => void;
  onNavigateBack?: () => void;
}

function MenuItemRow({ item, onClose, onNavigateBack }: MenuItemRowProps) {
  const [submenuOpen, setSubmenuOpen] = useState(false);
  const [submenuAnchorRect, setSubmenuAnchorRect] = useState<DOMRect | null>(null);
  const [submenuAutoFocusFirst, setSubmenuAutoFocusFirst] = useState(false);
  const rowRef = useRef<HTMLDivElement>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasChildren = item.children && item.children.length > 0;

  const clearTimers = useCallback(() => {
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  // Cleanup timers on unmount
  useEffect(() => {
    return () => clearTimers();
  }, [clearTimers]);

  const openSubmenu = useCallback((options: { focusFirst?: boolean } = {}) => {
    const rect = rowRef.current?.getBoundingClientRect() ?? null;
    if (!rect) {
      return;
    }
    clearTimers();
    setSubmenuAnchorRect(rect);
    setSubmenuAutoFocusFirst(options.focusFirst === true);
    setSubmenuOpen(true);
  }, [clearTimers]);

  const closeSubmenuAndFocusParent = useCallback(() => {
    setSubmenuOpen(false);
    rowRef.current?.focus({ preventScroll: true });
  }, []);

  const handleMouseEnter = useCallback(() => {
    if (!hasChildren) return;
    // Cancel any pending close
    if (closeTimerRef.current) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
    // Open submenu after 300ms delay
    openTimerRef.current = setTimeout(() => {
      openTimerRef.current = null;
      openSubmenu();
    }, 300);
  }, [hasChildren, openSubmenu]);

  const handleMouseLeave = useCallback(() => {
    if (!hasChildren) return;
    // Cancel any pending open
    if (openTimerRef.current) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    // Close submenu after 300ms delay
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setSubmenuOpen(false);
    }, 300);
  }, [hasChildren]);

  const handleClick = useCallback(() => {
    if (item.disabled) return;
    // Items with children don't fire onClick — they open submenus
    if (hasChildren) {
      openSubmenu({ focusFirst: true });
      return;
    }
    if (item.onClick) {
      item.onClick();
    }
    onClose();
  }, [item, hasChildren, onClose, openSubmenu]);

  const handleKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (['Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End', 'ArrowLeft', 'ArrowRight', 'Enter', ' '].includes(event.key)) {
      event.stopPropagation();
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      focusMenuItemByOffset(event.currentTarget, 1);
      return;
    }

    if (event.key === 'ArrowUp') {
      event.preventDefault();
      focusMenuItemByOffset(event.currentTarget, -1);
      return;
    }

    if (event.key === 'Home') {
      event.preventDefault();
      focusBoundaryMenuItem(event.currentTarget, 'first');
      return;
    }

    if (event.key === 'End') {
      event.preventDefault();
      focusBoundaryMenuItem(event.currentTarget, 'last');
      return;
    }

    if (event.key === 'ArrowLeft' && onNavigateBack) {
      event.preventDefault();
      onNavigateBack();
      return;
    }

    if (item.disabled) return;
    if (hasChildren && (event.key === 'Enter' || event.key === ' ' || event.key === 'ArrowRight')) {
      event.preventDefault();
      openSubmenu({ focusFirst: true });
      return;
    }
    if (!hasChildren && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      item.onClick?.();
      onClose();
    }
  }, [hasChildren, item, onClose, onNavigateBack, openSubmenu]);

  const classNames = [
    'context-menu-item',
    item.disabled ? 'disabled' : '',
    item.destructive ? 'destructive' : '',
    hasChildren ? 'has-children' : '',
    item.className ?? '',
  ].filter(Boolean).join(' ');

  return (
    <div
      ref={rowRef}
      className={classNames}
      onClick={handleClick}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onKeyDown={handleKeyDown}
      role={item.checked === undefined ? 'menuitem' : 'menuitemradio'}
      aria-checked={item.checked}
      title={item.title}
      aria-disabled={item.disabled}
      aria-haspopup={hasChildren ? 'menu' : undefined}
      aria-expanded={hasChildren ? submenuOpen : undefined}
      tabIndex={item.disabled ? -1 : 0}
    >
      {item.icon && <MenuItemIcon icon={item.icon} />}
      <MenuItemLabel label={item.label} description={item.description} />
      {item.checked && <CheckedMark />}
      {item.shortcut && <span className="context-menu-shortcut">{item.shortcut}</span>}
      {hasChildren && <SubmenuArrow />}

      {/* Submenu portal */}
      {hasChildren && submenuOpen && submenuAnchorRect && (
        <Submenu
          items={item.children!}
          parentRect={submenuAnchorRect}
          onClose={onClose}
          onNavigateBack={closeSubmenuAndFocusParent}
          autoFocusFirst={submenuAutoFocusFirst}
        />
      )}
    </div>
  );
}

function MenuSeparator({ heading }: { heading?: string }) {
  if (heading === undefined) return <div className="context-menu-separator" role="separator" />;
  return <div className="context-menu-group" role="presentation">{heading}</div>;
}

// ---------------------------------------------------------------------------
// Menu item list (handles separators)
// ---------------------------------------------------------------------------

interface MenuItemListProps {
  items: ContextMenuItem[];
  onClose: () => void;
  onNavigateBack?: () => void;
}

function MenuItemList({ items, onClose, onNavigateBack }: MenuItemListProps) {
  return (
    <>
      {items.map((item, index) => {
        if (item.separator) {
          return <MenuSeparator key={index} heading={item.heading} />;
        }
        return <MenuItemRow key={index} item={item} onClose={onClose} onNavigateBack={onNavigateBack} />;
      })}
    </>
  );
}

// ---------------------------------------------------------------------------
// Main ContextMenu (portal to document.body)
// ---------------------------------------------------------------------------

// FR-ARCH-013 AC-7: a description puts the label over a smaller second line.
function MenuItemLabel({ label, description }: { label: string; description?: string }) {
  if (!description) return <span className="context-menu-label">{label}</span>;
  return (
    <span className="context-menu-label context-menu-label--stacked">
      <span className="context-menu-label-main">{label}</span>
      <span className="context-menu-description">{description}</span>
    </span>
  );
}

export function ContextMenu({ position, onClose, items, restoreFocusElement, title }: Props) {
  const menuRef = useRef<HTMLDivElement>(null);
  // @req FR-UIDS-028 AC-8: a menu opened in a separate browser window is drawn there, measures
  // that window and listens there for outside presses and Escape.
  const owner = useOwnerDocument();
  const { isMobile } = useResponsive();
  const normalizedItems = useMemo(() => {
    return normalizeContextMenuItems(items, {
      onDepthExceeded: (diagnostic) => {
        console.debug('[ContextMenu] Stripped unsupported child menu depth', diagnostic);
      },
    });
  }, [items]);

  useLayoutEffect(() => {
    // Adjust position to stay within viewport by directly mutating DOM style
    const menu = menuRef.current;
    if (!menu) return;
    const rect = menu.getBoundingClientRect();
    const placement = placeRootContextMenu(
      position,
      { width: rect.width, height: rect.height },
      { width: owner.window.innerWidth, height: owner.window.innerHeight },
    );
    menu.style.left = `${placement.left}px`;
    menu.style.top = `${placement.top}px`;
    menu.style.maxWidth = `${placement.maxWidth}px`;
    menu.style.maxHeight = `${placement.maxHeight}px`;
  }, [owner, position]);

  useEffect(() => {
    if (isMobile) {
      return;
    }

    const handleClickOutside = (e: MouseEvent) => {
      // Don't close if clicking inside any context-menu (including submenus)
      const target = e.target as HTMLElement;
      if (target.closest('.context-menu') || target.closest('.context-menu-dialog')) return;
      onClose();
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };

    const ownerDocument = owner.document;
    ownerDocument.addEventListener('mousedown', handleClickOutside);
    ownerDocument.addEventListener('keydown', handleEscape);
    return () => {
      ownerDocument.removeEventListener('mousedown', handleClickOutside);
      ownerDocument.removeEventListener('keydown', handleEscape);
    };
  }, [isMobile, onClose, owner]);

  useEffect(() => {
    if (isMobile) {
      return;
    }
    const ownerWindow = owner.window;
    const frame = ownerWindow.requestAnimationFrame(() => {
      if (menuRef.current) {
        focusFirstMenuItem(menuRef.current);
      }
    });
    return () => ownerWindow.cancelAnimationFrame(frame);
  }, [isMobile, normalizedItems, owner]);

  if (normalizedItems.length === 0) {
    return null;
  }

  if (isMobile) {
    return <MobileContextMenuDialog items={normalizedItems} onClose={onClose} restoreFocusElement={restoreFocusElement} title={title} />;
  }

  return createPortal(
    <div
      ref={menuRef}
      className="context-menu"
      style={{ left: position.x, top: position.y }}
      role="menu"
    >
      <MenuItemList items={normalizedItems} onClose={onClose} />
    </div>,
    owner.document.body
  );
}

/** The submenu labels behind the pages shown, so the next state starts from what is on screen. */
function labelsOfPages(pages: ContextMenuNavigationPage[]): string[] {
  return pages.slice(1).map(page => page.path[page.path.length - 1]);
}

function MobileContextMenuDialog({
  items,
  onClose,
  restoreFocusElement,
  title,
}: {
  items: ContextMenuItem[];
  onClose: () => void;
  restoreFocusElement?: Element | null;
  title?: string;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousActiveElementRef = useRef<Element | null>(restoreFocusElement ?? getPreviousActiveElement());
  const skipNextFocusRestoreRef = useRef(false);
  // FR-FEX-020 AC-2: set by a pointerdown on the backdrop after the menu opened.
  const backdropPressRef = useRef(false);
  const backdropCloseOnTouchEndRef = useRef(false);
  // FR-ARCH-013 AC-11: only the open submenus' labels are state. The pages are rebuilt from the
  // latest items, so a menu whose items change while it is open (the path check) shows the change.
  const [childLabels, setChildLabels] = useState<string[]>([]);
  // @req FR-UIDS-023 AC-5
  const pageStack = useMemo(() => resolveContextMenuPages(items, childLabels, title), [items, childLabels, title]);

  const restorePreviousFocus = useCallback(() => {
    if (skipNextFocusRestoreRef.current) {
      skipNextFocusRestoreRef.current = false;
      return;
    }
    const previous = previousActiveElementRef.current;
    if (previous instanceof HTMLElement && document.contains(previous)) {
      previous.focus({ preventScroll: true });
    }
  }, []);

  const closeAndRestoreFocus = useCallback(() => {
    onClose();
    window.setTimeout(() => {
      restorePreviousFocus();
    }, 50);
  }, [onClose, restorePreviousFocus]);

  const canGoBack = useCallback(() => pageStack.length > 1, [pageStack.length]);
  const goBack = useCallback(() => {
    setChildLabels(labelsOfPages(pageStack).slice(0, -1));
  }, [pageStack]);
  const { backWithHistory, closeWithHistory, pushChildPage } = useContextMenuHistory({
    enabled: true,
    canGoBack,
    onBack: goBack,
    onClose: closeAndRestoreFocus,
  });
  const currentPage = pageStack[pageStack.length - 1];

  useEffect(() => {
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        closeWithHistory();
      }
    };

    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [closeWithHistory]);

  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      const dialog = dialogRef.current;
      if (!dialog) {
        return;
      }
      const firstItem = dialog.querySelector<HTMLElement>('.context-menu-dialog-item:not(:disabled)');
      (firstItem ?? dialog).focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [currentPage]);

  const handleDialogKeyDown = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') {
      return;
    }

    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    const focusableElements = getFocusableElements(dialog);
    if (focusableElements.length === 0) {
      event.preventDefault();
      dialog.focus({ preventScroll: true });
      return;
    }

    const first = focusableElements[0];
    const last = focusableElements[focusableElements.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus({ preventScroll: true });
      return;
    }
    if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus({ preventScroll: true });
    }
  }, []);

  const openChildPage = useCallback((item: ContextMenuActionItem) => {
    const childPage = createContextMenuChildPage(currentPage, item);
    if (!childPage) {
      return;
    }
    setChildLabels([...labelsOfPages(pageStack), item.label]);
    pushChildPage();
  }, [currentPage, pageStack, pushChildPage]);

  const handleAction = useCallback((item: ContextMenuActionItem) => {
    if (item.disabled) {
      return;
    }
    if (item.children && item.children.length > 0) {
      openChildPage(item);
      return;
    }
    skipNextFocusRestoreRef.current = true;
    item.onClick?.();
    closeWithHistory();
  }, [closeWithHistory, openChildPage]);

  return createPortal(
    <div
      className="context-menu-dialog-backdrop"
      onPointerDown={(event) => {
        backdropPressRef.current = event.target === event.currentTarget;
      }}
      // Pointer events, not mousedown: a browser that cancels a tap's compatibility mouse events
      // sends no mousedown at all, and the release of the press that opened the menu sends one
      // onto this backdrop. A touch's pointerup goes to where its press started.
      onPointerUp={(event) => {
        const close = shouldBackdropPressClose({
          onBackdrop: event.target === event.currentTarget,
          pressStartedSinceOpen: backdropPressRef.current,
        });
        backdropPressRef.current = false;
        if (!close) return;
        // A touch closes on its touchend instead, below: closing here would remove the backdrop
        // before the touchend, which then could not be cancelled.
        if (event.pointerType === 'touch') {
          backdropCloseOnTouchEndRef.current = true;
          return;
        }
        closeWithHistory();
      }}
      onTouchEnd={(event) => {
        if (!backdropCloseOnTouchEndRef.current) return;
        backdropCloseOnTouchEndRef.current = false;
        // Cancelled so the tap's compatibility mousedown and click do not land on whatever is
        // under the menu once it is gone.
        event.preventDefault();
        closeWithHistory();
      }}
    >
      <div
        ref={dialogRef}
        className="context-menu-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={formatContextMenuPath(currentPage.path)}
        tabIndex={-1}
        onKeyDown={handleDialogKeyDown}
      >
        <div className="context-menu-dialog-header">
          <button
            type="button"
            className="context-menu-dialog-back"
            onClick={backWithHistory}
            disabled={pageStack.length <= 1}
          >
            {t('contextMenu.back')}
          </button>
          <div className="context-menu-dialog-title">
            {formatContextMenuPath(currentPage.path)}
          </div>
          <button
            type="button"
            className="context-menu-dialog-close"
            onClick={closeWithHistory}
            aria-label={t('common.close')}
            title={t('common.close')}
          >
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="context-menu-dialog-list">
          {currentPage.items.map((item, index) => {
            if (item.separator) {
              return <MenuSeparator key={index} heading={item.heading} />;
            }

            const hasChildren = item.children && item.children.length > 0;
            return (
              <button
                key={index}
                type="button"
                className={[
                  'context-menu-dialog-item',
                  item.disabled ? 'disabled' : '',
                  item.destructive ? 'destructive' : '',
                  hasChildren ? 'has-children' : '',
                  item.className ?? '',
                ].filter(Boolean).join(' ')}
                onClick={() => handleAction(item)}
                disabled={item.disabled}
                title={item.title}
                aria-haspopup={hasChildren ? 'menu' : undefined}
                aria-pressed={item.checked}
              >
                {item.icon && <MenuItemIcon icon={item.icon} />}
                <MenuItemLabel label={item.label} description={item.description} />
                {item.checked && <CheckedMark />}
                {item.shortcut && <span className="context-menu-shortcut">{item.shortcut}</span>}
                {hasChildren && <SubmenuArrow />}
              </button>
            );
          })}
        </div>
      </div>
    </div>,
    document.body,
  );
}