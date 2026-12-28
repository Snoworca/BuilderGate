// The to-do panel: a tall resizable column on the right (the whole screen on a phone) with the
// server's list, a show/hide-completed toggle at the top and per category. Each entry's detail sits
// right under it and is written in place; a right-click on a row opens its actions.
// The list can go out into a separate browser window and come back (FR-TODO-009).
// @req FR-TODO-002 FR-TODO-003 FR-TODO-006 FR-TODO-007 FR-TODO-008 FR-TODO-009 FR-TODO-010 FR-TODO-011
import { createPortal } from 'react-dom';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent as ReactDragEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { Icon } from '../common';
import { Banner, Button } from '../ui';
import { ContextMenu } from '../ContextMenu';
import { MessageBox } from '../dialog/MessageBox';
import { WindowDialog } from '../dialog/WindowDialog';
import type { DialogRect, DialogSize } from '../dialog/types';
import { PopoutCompanions } from '../popout/PopoutCompanions.tsx';
import { popoutControls } from '../popout/popoutModel.ts';
import { requestPopOut, usePoppedWindow, usePopOutRequest } from '../popout/popoutStore.ts';
import { useResponsive } from '../../hooks/useResponsive';
import { t, tn } from '../../i18n/i18n.ts';
import { todoApi } from '../../services/api.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { categoryShowsDone, detailSaveRemoves, siblingMove, todoDescendantCount, todoDoingUnder, todoListPlaceholder, siblingParentId, TODO_DETAIL_MAX, todoAuthorLabel, todoDropMove, todoDropZone, todoRows, todoStateOf, type TodoDropZone, type TodoItem, type TodoMove, type TodoRow } from './todoModel.ts';
import { TODO_PANEL_MIN_WIDTH, todoPanelStore, useTodoPanelState } from './todoPanelStore.ts';
import { todoPanelBackClose } from './todoPanelBack.ts';
import { todoDeleteMessage, todoPanelMenuItems, todoRowMenuItems, type TodoRowMenuActions } from './todoRowMenu.ts';
import { TodoDoingUnder, TodoStateButton } from './TodoStateButton.tsx';
import { fitTextarea } from './fitTextarea.ts';
import { TodoTitleField, TodoTitleText } from './TodoTitle.tsx';
import { todoPlainTitle } from './todoTitle.ts';
import { todoProgress, todoTreePath, type TodoTreeAnchor } from './todoTree.ts';
import { useTodos } from './useTodos.ts';
import { useSideDockPanel } from '../sideDock/sideDockPanels.ts';
import { sideDockSideOf, sideDockStore } from '../sideDock/sideDockModel.ts';
import './TodoPanel.css';

interface TodoPanelProps {
  isMobile: boolean;
}

/** The row menu's width (min-width of .context-menu), so it opens under More and stays in the panel. */
const ROW_MENU_WIDTH = 200;

const errorText = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

/** FR-TODO-009: the to-do list's name among the windows that are out. */
const TODO_POPOUT = { id: 'todo', titleKey: 'todo.title' } as const;
const TODO_WINDOW_MIN_SIZE: DialogSize = { width: TODO_PANEL_MIN_WIDTH, height: 200 };
const TREE_LINES_STYLE: CSSProperties = { position: 'absolute', left: 0, top: 0 };
/**
 * How long the list waits for its separate window to get its page. A window closed before that, or one
 * whose page never came, gives the list back to the panel instead of leaving it nowhere.
 * @req FR-TODO-009 AC-3
 */
export const TODO_WINDOW_WAIT_MS = 5000;

/** Where the panel is on the screen, which the separate window opens at (FR-UIDS-028 AC-2). */
function panelRect(aside: HTMLElement | null, width: number): DialogRect {
  const box = aside?.getBoundingClientRect();
  if (box !== undefined && box.width > 0 && box.height > 0) return { x: box.left, y: box.top, width: box.width, height: box.height };
  return { x: Math.max(0, window.innerWidth - width), y: 0, width, height: window.innerHeight };
}

export function TodoPanel({ isMobile }: TodoPanelProps) {
  const panel = useTodoPanelState();
  const { items, loaded, error: loadError, refresh, changeState } = useTodos(panel.open);
  const [error, setError] = useState<string | null>(null);
  /**
   * Where the new-entry box is: under the row it was asked from (`anchorId`), for a child or a same-level
   * entry; or at the end for a category from the header (`anchorId` null).
   */
  const [adding, setAdding] = useState<{ parentId: number | null; anchorId: number | null; depth: number } | null>(null);
  /** FR-TODO-007: the entry whose detail or title is being written. */
  const [editingDetailId, setEditingDetailId] = useState<number | null>(null);
  const [editingTitleId, setEditingTitleId] = useState<number | null>(null);
  /** FR-TODO-007 AC-6/AC-7: a row's menu, or the panel's own (`row` null). `opener` is the row's More button, `href` the link it was opened on. */
  const [menu, setMenu] = useState<{ x: number; y: number; row: TodoRow | null; opener?: HTMLElement; href?: string } | null>(null);
  /** FR-TODO-007 AC-8: the entry the delete modal asks about. */
  const [pendingDelete, setPendingDelete] = useState<{ item: TodoItem; busy: boolean; error: string | null } | null>(null);

  const rows = useMemo(() => todoRows(items, panel), [items, panel]);

  // FR-TODO-003 AC-10: the dotted tree, measured from the rows' marks after every layout change.
  const listRef = useRef<HTMLDivElement>(null);
  const [tree, setTree] = useState({ path: '', width: 0, height: 0 });
  const measureTree = useCallback(() => {
    const list = listRef.current;
    if (!list) return;
    const base = list.getBoundingClientRect();
    const anchors = new Map<number, TodoTreeAnchor>();
    // @req FR-TODO-003 AC-15: as large as the marks reach, not as the list scrolls: the tree lies in the
    // list, so a size taken from the list's scroll size would hold that size up after rows are gone.
    let width = 0;
    let height = 0;
    for (const mark of list.querySelectorAll<HTMLElement>('[data-todo-anchor]')) {
      const box = mark.getBoundingClientRect();
      const left = box.left - base.left + list.scrollLeft;
      const top = box.top - base.top + list.scrollTop;
      anchors.set(Number(mark.dataset.todoAnchor), { left, right: left + box.width, top, bottom: top + box.height });
      width = Math.max(width, Math.ceil(left + box.width));
      height = Math.max(height, Math.ceil(top + box.height));
    }
    const next = { path: todoTreePath(rows.map((row) => row.item), anchors), width, height };
    setTree((current) => (current.path === next.path && current.width === next.width && current.height === next.height ? current : next));
  }, [rows]);
  useLayoutEffect(measureTree);
  useEffect(() => {
    const list = listRef.current;
    // @req FR-TODO-009 AC-2: the observer of the window the list is in; another window's does not report it.
    const Observer = list?.ownerDocument.defaultView?.ResizeObserver ?? (typeof ResizeObserver === 'undefined' ? undefined : ResizeObserver);
    if (!list || Observer === undefined) return undefined;
    // The list, and each row and detail in it: a growing editor or a wrapped title moves the rows below.
    const observer = new Observer(() => measureTree());
    observer.observe(list);
    for (const child of list.children) if (!(child instanceof SVGElement)) observer.observe(child);
    return () => observer.disconnect();
  });

  // A removed entry drops its selection and its open editors.
  useEffect(() => {
    if (items.length === 0) return;
    const exists = (id: number | null) => id === null || items.some((entry) => entry.id === id);
    if (!exists(panel.selectedId)) todoPanelStore.select(null);
    if (!exists(editingDetailId)) setEditingDetailId(null);
    if (!exists(editingTitleId)) setEditingTitleId(null);
  }, [items, panel.selectedId, editingDetailId, editingTitleId]);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    try {
      await action();
      setError(null);
    } catch (reason) {
      setError(errorText(reason));
    }
  }, []);

  const add = useCallback((parentId: number | null, title: string) => run(async () => {
    const created = await todoApi.add({ parentId, title });
    todoPanelStore.select(created.id);
  }), [run]);

  // FR-TODO-006: the broadcast brings the order to every browser; this one reads it at once.
  const move = useCallback((id: number, to: TodoMove | null) => {
    if (!to) return;
    void run(async () => {
      await todoApi.move(id, to);
      await refresh();
    });
  }, [run, refresh]);

  /** FR-TODO-007 AC-3/AC-5: rejects when the server refuses, so the editor keeps what was typed. */
  const save = useCallback(async (id: number, input: { title?: string; detail?: string }) => {
    try {
      await todoApi.update(id, input);
      setError(null);
      await refresh();
    } catch (reason) {
      setError(errorText(reason));
      throw reason;
    }
  }, [refresh]);

  // FR-TODO-006 AC-3: the dragged entry, and where it would land.
  const dragIdRef = useRef<number | null>(null);
  const [dropHint, setDropHint] = useState<{ targetId: number; zone: TodoDropZone } | null>(null);
  const dropFor = (row: TodoRow, event: ReactDragEvent<HTMLDivElement>) => {
    const dragId = dragIdRef.current;
    if (dragId === null) return null;
    const box = event.currentTarget.getBoundingClientRect();
    const zone = todoDropZone(event.clientY - box.top, box.height, row.depth);
    const to = todoDropMove(items, dragId, row.item.id, zone);
    return to ? { zone, to, dragId } : null;
  };
  const drag = {
    onDragStart: (row: TodoRow, event: ReactDragEvent<HTMLDivElement>) => {
      dragIdRef.current = row.item.id;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', String(row.item.id));
    },
    onDragOver: (row: TodoRow, event: ReactDragEvent<HTMLDivElement>) => {
      const drop = dropFor(row, event);
      if (!drop) {
        if (dropHint?.targetId === row.item.id) setDropHint(null);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropHint?.targetId !== row.item.id || dropHint.zone !== drop.zone) setDropHint({ targetId: row.item.id, zone: drop.zone });
    },
    onDrop: (row: TodoRow, event: ReactDragEvent<HTMLDivElement>) => {
      event.preventDefault();
      const drop = dropFor(row, event);
      dragIdRef.current = null;
      setDropHint(null);
      // @req FR-TODO-008 AC-4
      if (drop?.zone === 'inside') todoPanelStore.setCollapsed(row.item.id, false);
      if (drop) move(drop.dragId, drop.to);
    },
    onDragEnd: () => {
      dragIdRef.current = null;
      setDropHint(null);
    },
  };

  const remove = useCallback((entry: TodoItem) => setPendingDelete({ item: entry, busy: false, error: null }), []);
  const confirmDelete = async () => {
    if (!pendingDelete || pendingDelete.busy) return;
    setPendingDelete({ ...pendingDelete, busy: true, error: null });
    try {
      await todoApi.remove(pendingDelete.item.id);
      setPendingDelete(null);
      setError(null);
      await refresh();
    } catch (reason) {
      setPendingDelete({ ...pendingDelete, busy: false, error: errorText(reason) });
    }
  };

  /** FR-TODO-007 AC-7: the app's menu anywhere in the panel; inputs keep the browser's (copy, paste). */
  const openMenu = (event: ReactMouseEvent, row: TodoRow | null) => {
    if ((event.target as HTMLElement).closest('input, textarea')) return;
    event.preventDefault();
    event.stopPropagation();
    if (row) todoPanelStore.select(row.item.id);
    // @req FR-TODO-011 AC-4
    const href = (event.target as HTMLElement).closest('.todo-link')?.getAttribute('href') ?? undefined;
    setMenu({ x: event.clientX, y: event.clientY, row, href });
  };
  // @req FR-TODO-010 AC-7
  const openMenuFromMore = (event: ReactMouseEvent<HTMLButtonElement>, row: TodoRow) => {
    event.stopPropagation();
    todoPanelStore.select(row.item.id);
    const box = event.currentTarget.getBoundingClientRect();
    setMenu({ x: Math.max(0, box.right - ROW_MENU_WIDTH), y: box.bottom + 4, row, opener: event.currentTarget });
  };
  const closeMenu = () => {
    // Only a focus still in the menu goes back to More: a press in the terminal keeps it there, and
    // a phone's menu gives it back itself (restoreFocusElement).
    if (!isMobile && menu?.opener?.ownerDocument.activeElement?.closest('.context-menu')) menu.opener.focus();
    setMenu(null);
  };

  // FR-TODO-002 AC-3: drag the left edge.
  const onResizeStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = todoPanelStore.getState().width;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const resize = (moveEvent: PointerEvent) => todoPanelStore.setWidth(startWidth + (startX - moveEvent.clientX));
    const end = () => {
      target.removeEventListener('pointermove', resize);
      target.removeEventListener('pointerup', end);
      target.removeEventListener('pointercancel', end);
    };
    target.addEventListener('pointermove', resize);
    target.addEventListener('pointerup', end);
    target.addEventListener('pointercancel', end);
  }, []);

  // @req FR-UIDS-026 AC-1: on a phone the panel is a page, so the back gesture closes it.
  useEffect(() => {
    if (!isMobile || !panel.open) return undefined;
    return todoPanelBackClose.attach(() => todoPanelStore.setOpen(false));
  }, [isMobile, panel.open]);

  // @req FR-TODO-009 AC-1 AC-6 AC-7 AC-8
  const { isTouchInput } = useResponsive();
  const canPopOut = !isMobile && popoutControls({ enabled: true, popped: false, isTouchInput }).popOut;
  const popped = usePoppedWindow(TODO_POPOUT.id);
  const inWindow = panel.open && panel.placement === 'window';
  const asideRef = useRef<HTMLElement>(null);
  const openButtonRef = useRef<HTMLButtonElement>(null);
  const [windowRect, setWindowRect] = useState<DialogRect>(() => panelRect(null, panel.width));
  const [popoutBlocked, setPopoutBlocked] = useState(false);
  // @req FR-TODO-009 AC-8: whether the user was last in the separate window or in the page.
  const actedInWindowRef = useRef(false);
  const popOut = (event: ReactMouseEvent<HTMLButtonElement>) => {
    // @req FR-UIDS-034 AC-1: the panel is as wide as its side panel area.
    const dock = sideDockStore.getState();
    setWindowRect(panelRect(asideRef.current, dock.areas[sideDockSideOf(dock, 'todo')].width));
    setPopoutBlocked(false);
    // @req FR-TODO-009 AC-8: a press in a separate window closed before does not count for this one.
    actedInWindowRef.current = false;
    todoPanelStore.popOut();
    requestPopOut(TODO_POPOUT.id, event.currentTarget.ownerDocument.defaultView ?? window);
  };
  const onPopOutRefused = useCallback(() => {
    setPopoutBlocked(true);
    todoPanelStore.dock();
  }, []);
  // @req FR-TODO-009 AC-3 AC-6: the separate window closed, docked or left on a touch device.
  const wasPoppedRef = useRef(false);
  useEffect(() => {
    const was = wasPoppedRef.current;
    wasPoppedRef.current = popped !== null;
    if (was && popped === null) todoPanelStore.dock();
  }, [popped]);
  const popOutRequest = usePopOutRequest(TODO_POPOUT.id);
  useEffect(() => {
    if (!inWindow || popped !== null || popOutRequest !== null) return undefined;
    const timer = setTimeout(() => todoPanelStore.dock(), TODO_WINDOW_WAIT_MS);
    return () => clearTimeout(timer);
  }, [inWindow, popped, popOutRequest]);
  // The pop-out store's own record of where the user acted (actedInPoppedWindow) is cleared when the
  // window is released, before the list learns that it docked; so the list keeps one of its own.
  useEffect(() => {
    if (popped === null) return undefined;
    actedInWindowRef.current = true;
    const popup = popped.window;
    const home = window;
    const inWindow = () => { actedInWindowRef.current = true; };
    const inPage = () => { actedInWindowRef.current = false; };
    for (const type of ['pointerdown', 'keydown'] as const) {
      popup.addEventListener(type, inWindow, true);
      home.addEventListener(type, inPage, true);
    }
    return () => {
      for (const type of ['pointerdown', 'keydown'] as const) {
        popup.removeEventListener(type, inWindow, true);
        home.removeEventListener(type, inPage, true);
      }
    };
  }, [popped]);
  // @req FR-TODO-009 AC-8: the focus does not stay on a panel that went away, and comes to the panel
  // only from the to-do list's own controls: a dock from a terminal leaves it there.
  const wasInWindowRef = useRef(inWindow);
  useEffect(() => {
    if (wasInWindowRef.current === inWindow) return;
    wasInWindowRef.current = inWindow;
    if (inWindow) {
      document.querySelector<HTMLElement>('[data-todo-button]')?.focus();
      return;
    }
    const active = document.activeElement;
    const fromTodo = actedInWindowRef.current || (active instanceof HTMLElement && active.hasAttribute('data-todo-button'));
    if (!fromTodo) return;
    // @req FR-UIDS-034 AC-1: docked, the open button reaches its panel header a moment later; it takes the focus then.
    if (openButtonRef.current !== null) openButtonRef.current.focus();
    else focusOpenButtonRef.current = true;
  }, [inWindow]);
  const focusOpenButtonRef = useRef(false);
  useLayoutEffect(() => {
    if (!focusOpenButtonRef.current || openButtonRef.current === null) return;
    focusOpenButtonRef.current = false;
    openButtonRef.current.focus();
  });
  // @req FR-TODO-009 AC-10: the list is drawn once, into its own container, which moves between the
  // panel and the separate window, so nothing under it is made again.
  const [contentHost] = useState(() => {
    const host = document.createElement('div');
    host.className = 'todo-panel__body';
    return host;
  });
  const listScrollTop = useRef(0);
  // @req FR-UIDS-034 AC-1 AC-4: on a desktop the open list is the to-do panel of the side panel dock, which places, sizes
  // and folds it; a phone keeps its full-screen page (FR-UIDS-026).
  const docked = !isMobile && panel.open && !inWindow;
  const openCount = loaded ? items.filter((item) => !item.done).length : null;
  const dockPanel = useSideDockPanel('todo', docked ? { title: t('todo.title'), icon: 'checklist', count: openCount } : null);

  if (!panel.open) return null;

  const shownError = error ?? (loadError ? t('todo.error.load') : null);
  // FR-TODO-003 AC-9: a failed first load says so in the error line, not as "loading" forever.
  const placeholder = !loaded && loadError ? null : todoListPlaceholder({ loaded, rowCount: rows.length, adding: adding !== null });

  // @req FR-TODO-011 AC-6: a title over the limit waits in its field; what would take the field away goes there instead.
  const returnToOverlongTitle = () => {
    const field = listRef.current?.querySelector<HTMLElement>('.todo-title-field [aria-invalid="true"]');
    field?.focus();
    return field !== null && field !== undefined;
  };
  const mayHideRows = () => !returnToOverlongTitle();
  const setHideDone = (hideDone: boolean) => { if (!hideDone || mayHideRows()) todoPanelStore.setHideDone(hideDone); };
  const startAdding = (at: NonNullable<typeof adding>) => { if (!returnToOverlongTitle()) setAdding(at); };

  // @req FR-TODO-011 AC-4: from the window the list is in, which has the focus.
  const linkActions = (href: string) => {
    const view = contentHost.ownerDocument.defaultView ?? window;
    return {
      open: () => { view.open(href, '_blank', 'noopener,noreferrer'); },
      copy: () => void run(async () => {
        await copyTextToClipboard(href, clipboardDepsOf(view)).catch(() => { throw new Error(t('todo.link.copyFailed')); });
      }),
    };
  };

  const actionsFor = (row: TodoRow): TodoRowMenuActions => ({
    editDetail: () => {
      todoPanelStore.select(row.item.id);
      todoPanelStore.setDetailHidden(row.item.id, false);
      setEditingDetailId(row.item.id);
    },
    editTitle: () => {
      if (returnToOverlongTitle()) return;
      todoPanelStore.select(row.item.id);
      setEditingTitleId(row.item.id);
    },
    addSibling: () => startAdding({ parentId: siblingParentId(row.item), anchorId: row.item.id, depth: row.depth }),
    addChild: () => {
      // @req FR-TODO-008 AC-4
      todoPanelStore.setCollapsed(row.item.id, false);
      startAdding({ parentId: row.item.id, anchorId: row.item.id, depth: row.depth + 1 });
    },
    move: (to) => move(row.item.id, to),
    // @req FR-TODO-010 AC-4
    setState: (state) => { if (state !== todoStateOf(row.item)) void run(() => changeState(row.item.id, state)); },
    remove: () => remove(row.item),
  });

  // As it is now, not as it was when the menu opened: the menu checks the present state.
  const menuRow = menu?.row ? rows.find((row) => row.item.id === menu.row?.item.id) ?? menu.row : null;

  // FR-TODO-002 AC-5, FR-TODO-003: the view controls sit in the panel header, or in the title bar of the
  // separate window while the list is out there.
  const viewControls = (
    <>
      <button
        type="button"
        className={`todo-panel__done-toggle${panel.hideDone ? '' : ' is-on'}`}
        aria-pressed={!panel.hideDone}
        aria-label={panel.hideDone ? t('todo.showDone') : t('todo.hideDone')}
        title={panel.hideDone ? t('todo.showDone') : t('todo.hideDone')}
        onClick={() => setHideDone(!panel.hideDone)}
      >
        <Icon name="check-circle" size={14} />
        {/* @req FR-UIDS-034 AC-1: both labels share one cell, so switching never changes the width. */}
        <span className="todo-panel__done-labels" aria-hidden="true">
          <span className="todo-panel__done-label" data-active={panel.hideDone ? 'true' : 'false'}>{t('todo.doneShort.show')}</span>
          <span className="todo-panel__done-label" data-active={panel.hideDone ? 'false' : 'true'}>{t('todo.doneShort.hide')}</span>
        </span>
      </button>
      {/* FR-TODO-002 AC-5 */}
      <button type="button" className="icon-button todo-panel__icon" title={t('todo.fontSmaller')} aria-label={t('todo.fontSmaller')} onClick={() => todoPanelStore.changeFontSize(-1)}>
        <Icon name="text-smaller" size={16} />
      </button>
      <button type="button" className="icon-button todo-panel__icon" title={t('todo.fontLarger')} aria-label={t('todo.fontLarger')} onClick={() => todoPanelStore.changeFontSize(1)}>
        <Icon name="text-larger" size={16} />
      </button>
      <button type="button" className="icon-button todo-panel__icon" title={t('todo.addCategory')} aria-label={t('todo.addCategory')} onClick={() => startAdding({ parentId: null, anchorId: null, depth: 1 })}>
        <Icon name="plus" size={16} />
      </button>
    </>
  );
  const content = (
    <>
      {shownError && <div className="todo-panel__error" role="alert">{shownError}</div>}
      <div className="todo-panel__list" role="tree" ref={listRef}>
        {/* @req FR-TODO-009 AC-11: out of the flow without waiting for a stylesheet. The list is measured
            to size this svg; in the flow, as it is in a separate window whose copied stylesheet has not
            loaded yet, it would add its own height to every measure and the update would never end. */}
        <svg className="todo-tree-lines" style={TREE_LINES_STYLE} width={tree.width} height={tree.height} aria-hidden="true">
          <path d={tree.path} />
        </svg>
        {placeholder === 'loading' && <div className="todo-panel__empty" role="status">{t('todo.loading')}</div>}
        {placeholder === 'empty' && <div className="todo-panel__empty">{t('todo.empty')}</div>}
        {rows.map((row) => {
          const actions = actionsFor(row);
          // @req FR-TODO-008 AC-1 AC-2 FR-TODO-010 AC-6
          const fold = items.some((entry) => entry.parentId === row.item.id)
            ? { folded: panel.collapsed[row.item.id] === true, count: todoDescendantCount(items, row.item.id), doing: todoDoingUnder(items, row.item.id) }
            : null;
          return (
            <TodoRowView
              key={row.item.id}
              row={row}
              selected={row.item.id === panel.selectedId}
              categoryShowDone={row.depth === 1 ? categoryShowsDone(row.item.id, panel) : undefined}
              progress={row.depth === 1 ? todoProgress(items, row.item.id) : null}
              detailHidden={panel.hiddenDetails[row.item.id] === true}
              fold={fold}
              mayHideRows={mayHideRows}
              editingDetail={editingDetailId === row.item.id}
              editingTitle={editingTitleId === row.item.id}
              addingDepth={adding !== null && adding.anchorId === row.item.id ? adding.depth : null}
              actions={actions}
              menuOpen={menu?.row?.item.id === row.item.id}
              onOpenMenu={(event) => openMenuFromMore(event, row)}
              onSubmitNew={(title) => { const parentId = adding?.parentId ?? null; setAdding(null); if (parentId !== null) todoPanelStore.setCollapsed(parentId, false); void add(parentId, title); }}
              onCancelNew={() => setAdding(null)}
              onSaveTitle={(title) => {
                setEditingTitleId(null);
                if (title !== row.item.title) void save(row.item.id, { title }).catch(() => undefined);
              }}
              onCancelTitle={() => setEditingTitleId(null)}
              onSaveDetail={async (detail) => {
                await save(row.item.id, { detail });
                setEditingDetailId(null);
              }}
              onCancelDetail={() => setEditingDetailId(null)}
              onContextMenu={(event) => openMenu(event, row)}
              dropZone={dropHint?.targetId === row.item.id ? dropHint.zone : null}
              onDragStart={(event) => drag.onDragStart(row, event)}
              onDragOver={(event) => drag.onDragOver(row, event)}
              onDragLeave={() => { if (dropHint?.targetId === row.item.id) setDropHint(null); }}
              onDrop={(event) => drag.onDrop(row, event)}
              onDragEnd={drag.onDragEnd}
            />
          );
        })}
        {adding !== null && adding.anchorId === null && (
          <NewEntryInput depth={1} onSubmit={(title) => { setAdding(null); void add(null, title); }} onCancel={() => setAdding(null)} />
        )}
      </div>
      {/* FR-TODO-007 AC-6 */}
      {menu && (
        <ContextMenu
          position={{ x: menu.x, y: menu.y }}
          restoreFocusElement={menu.opener}
          items={menuRow
            ? todoRowMenuItems({
              item: menuRow.item,
              depth: menuRow.depth,
              moveUp: siblingMove(items, menuRow.item.id, -1),
              moveDown: siblingMove(items, menuRow.item.id, 1),
              link: menu.href === undefined ? null : linkActions(menu.href),
              actions: actionsFor(menuRow),
            })
            : todoPanelMenuItems({
              hideDone: panel.hideDone,
              fontSize: panel.fontSize,
              actions: {
                addCategory: () => startAdding({ parentId: null, anchorId: null, depth: 1 }),
                toggleHideDone: () => setHideDone(!panel.hideDone),
                fontLarger: () => todoPanelStore.changeFontSize(1),
                fontSmaller: () => todoPanelStore.changeFontSize(-1),
              },
            })}
          onClose={closeMenu}
        />
      )}
      {/* FR-TODO-007 AC-8 */}
      {pendingDelete && (
        <MessageBox
          dialogId="todo-delete-confirm"
          title={t('todo.deleteTitle')}
          message={todoDeleteMessage(pendingDelete.item, todoDescendantCount(items, pendingDelete.item.id))}
          okLabel={t('todo.delete')}
          okVariant="danger"
          busy={pendingDelete.busy}
          error={pendingDelete.error}
          onOk={() => void confirmDelete()}
          onCancel={() => { if (!pendingDelete.busy) setPendingDelete(null); }}
        />
      )}
    </>
  );

  const portal = createPortal(
    <PopoutCompanions id={TODO_POPOUT.id}>
      <div className="todo-panel__content" onContextMenu={(event) => openMenu(event, null)}>
        {content}
      </div>
    </PopoutCompanions>,
    contentHost,
  );
  const slot = <TodoContentSlot host={contentHost} scrollTop={listScrollTop} />;

  if (inWindow) {
    return (
      <>
        {/* @req FR-TODO-009 AC-1 AC-2: straight out into a separate window; the in-page window only waits
            there, out of sight, until that window has its page. */}
        <WindowDialog
          dialogId="todo-window"
          title={t('todo.title')}
          mode="modeless"
          defaultRect={windowRect}
          rect={windowRect}
          minSize={TODO_WINDOW_MIN_SIZE}
          resizable={false}
          persistGeometry={false}
          surfaceClassName={popped === null ? 'todo-window todo-window--pending' : 'todo-window'}
          titlebarActions={viewControls}
          popout={TODO_POPOUT}
          onPopOutRefused={onPopOutRefused}
          onClose={() => todoPanelStore.setOpen(false)}
        >
          <div
            className="todo-panel todo-panel--window"
            style={{ '--todo-font-size': `${panel.fontSize}px` } as CSSProperties}
            onContextMenu={(event) => openMenu(event, null)}
          >
            {slot}
          </div>
        </WindowDialog>
        {portal}
      </>
    );
  }

  if (!isMobile) {
    // @req FR-UIDS-034 AC-1: drawn into its side panel; its controls go into the panel header.
    // The list's own portal stays the second child, as in the other branches, so a move never draws it again.
    return (
      <>
        <>
        {dockPanel.actions !== null && createPortal(
          <>
            {viewControls}
            {canPopOut && (
              // @req FR-TODO-009 AC-1 AC-6: the same button as every other window's, left of Close; none on touch.
              <button ref={openButtonRef} type="button" className="icon-button todo-panel__icon" title={t('dialog.popout.open')} aria-label={t('dialog.popout.open')} onClick={popOut}>
                <Icon name="external" size={16} />
              </button>
            )}
            <button type="button" className="icon-button todo-panel__icon" title={t('todo.close')} aria-label={t('todo.close')} onClick={() => todoPanelStore.setOpen(false)}>
              <Icon name="close" size={16} />
            </button>
          </>,
          dockPanel.actions,
        )}
        {dockPanel.body !== null && createPortal(
          <section
            ref={asideRef}
            className="todo-panel todo-panel--docked"
            style={{ '--todo-font-size': `${panel.fontSize}px` } as CSSProperties}
            aria-label={t('todo.title')}
            onContextMenu={(event) => openMenu(event, null)}
          >
            {popoutBlocked && (
              // @req FR-TODO-009 AC-7
              <Banner
                tone="warn"
                icon="alert"
                title={t('dialog.popout.blocked')}
                actions={<Button size="sm" variant="secondary" onClick={() => setPopoutBlocked(false)}>{t('common.close')}</Button>}
              />
            )}
            {slot}
          </section>,
          dockPanel.body,
        )}
        </>
        {portal}
      </>
    );
  }

  return (
    <>
      <aside
        ref={asideRef}
        className={`todo-panel${isMobile ? ' todo-panel--mobile' : ''}`}
        style={{ ...(isMobile ? {} : { width: panel.width }), '--todo-font-size': `${panel.fontSize}px` } as CSSProperties}
        aria-label={t('todo.title')}
        onContextMenu={(event) => openMenu(event, null)}
      >
        {!isMobile && (
          <div className="todo-panel__resize" role="separator" aria-orientation="vertical" aria-label={t('todo.resize')} onPointerDown={onResizeStart} />
        )}
        <header className="todo-panel__header">
          {isMobile && (
            // @req FR-UIDS-026 AC-1
            <button type="button" className="todo-panel__back" aria-label={t('todo.back')} onClick={() => todoPanelStore.setOpen(false)}>
              <Icon name="chevron-left" size={18} />
              <span>{t('todo.back')}</span>
            </button>
          )}
          <span className="todo-panel__title">{t('todo.title')}</span>
          {viewControls}
          {canPopOut && (
            // @req FR-TODO-009 AC-1 AC-6: the same button as every other window's, left of Close; none on touch.
            <button ref={openButtonRef} type="button" className="icon-button todo-panel__icon" title={t('dialog.popout.open')} aria-label={t('dialog.popout.open')} onClick={popOut}>
              <Icon name="external" size={16} />
            </button>
          )}
          <button type="button" className="icon-button todo-panel__icon" title={t('todo.close')} aria-label={t('todo.close')} onClick={() => todoPanelStore.setOpen(false)}>
            <Icon name="close" size={16} />
          </button>
        </header>
        {popoutBlocked && (
          // @req FR-TODO-009 AC-7
          <Banner
            tone="warn"
            icon="alert"
            title={t('dialog.popout.blocked')}
            actions={<Button size="sm" variant="secondary" onClick={() => setPopoutBlocked(false)}>{t('common.close')}</Button>}
          />
        )}
        {slot}
      </aside>
      {portal}
    </>
  );
}

/**
 * Where the list is shown right now, in the panel or in the separate window. The list is drawn into
 * `host`, which this puts here; the list's scroll position goes along.
 * @req FR-TODO-009 AC-10
 */
function TodoContentSlot({ host, scrollTop }: { host: HTMLElement; scrollTop: { current: number } }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const slot = ref.current;
    if (slot === null) return undefined;
    slot.appendChild(host);
    const list = host.querySelector<HTMLElement>('.todo-panel__list');
    if (list !== null) list.scrollTop = scrollTop.current;
    return () => {
      const shown = host.querySelector<HTMLElement>('.todo-panel__list');
      if (shown !== null) scrollTop.current = shown.scrollTop;
    };
  }, [host, scrollTop]);
  return <div ref={ref} className="todo-panel__slot" />;
}

interface TodoRowViewProps {
  row: TodoRow;
  selected: boolean;
  /** Set on a category: whether its completed entries show. */
  categoryShowDone: boolean | undefined;
  /** FR-TODO-003 AC-11: set on a category. */
  progress: { done: number; total: number } | null;
  detailHidden: boolean;
  /** FR-TODO-008 AC-1/AC-2: null when no entry is under this one; else whether it is folded and how many entries, and how many in progress, are under it. */
  fold: { folded: boolean; count: number; doing: number } | null;
  /** FR-TODO-011 AC-6: false, with the focus sent there, while a title over the limit waits in its field. */
  mayHideRows: () => boolean;
  editingDetail: boolean;
  editingTitle: boolean;
  /** The depth of the new-entry box asked from this row, or null. */
  addingDepth: number | null;
  actions: TodoRowMenuActions;
  /** FR-TODO-010 AC-7 */
  menuOpen: boolean;
  onOpenMenu: (event: ReactMouseEvent<HTMLButtonElement>) => void;
  onSubmitNew: (title: string) => void;
  onCancelNew: () => void;
  onSaveTitle: (title: string) => void;
  onCancelTitle: () => void;
  /** Rejects when the server refuses. */
  onSaveDetail: (detail: string) => Promise<void>;
  onCancelDetail: () => void;
  onContextMenu: (event: ReactMouseEvent) => void;
  /** FR-TODO-006 AC-3: where a dragged entry would land on this row. */
  dropZone: TodoDropZone | null;
  onDragStart: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragOver: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragLeave: () => void;
  onDrop: (event: ReactDragEvent<HTMLDivElement>) => void;
  onDragEnd: () => void;
}

function TodoRowView({
  row, selected, categoryShowDone, progress, detailHidden, fold, mayHideRows, editingDetail, editingTitle, addingDepth, actions, menuOpen, onOpenMenu,
  onSubmitNew, onCancelNew, onSaveTitle, onCancelTitle, onSaveDetail, onCancelDetail, onContextMenu,
  dropZone, onDragStart, onDragOver, onDragLeave, onDrop, onDragEnd,
}: TodoRowViewProps) {
  const { item, depth } = row;
  const author = todoAuthorLabel(item.author);
  const hasDetail = item.detail.length > 0;
  const folded = fold?.folded === true;
  const stop = (action: () => void) => (event: ReactMouseEvent) => { event.stopPropagation(); action(); };
  return (
    <>
      <div
        className={`todo-row todo-row--d${depth}${selected ? ' is-selected' : ''}${item.done ? ' is-done' : ''}${menuOpen ? ' has-menu' : ''}${dropZone ? ` is-drop-${dropZone}` : ''}`}
        role="treeitem"
        aria-level={depth}
        aria-selected={selected}
        onClick={() => todoPanelStore.select(item.id)}
        onDoubleClick={(event) => { if (!(event.target as HTMLElement).closest('a, button, textarea')) actions.editTitle(); }}
        onContextMenu={onContextMenu}
        draggable={!editingTitle}
        onDragStart={onDragStart}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onDragEnd={onDragEnd}
      >
        {/* @req FR-TODO-008 AC-1 */}
        {fold
          ? (
            <button
              type="button"
              className="todo-fold"
              aria-expanded={!folded}
              aria-label={folded ? t('todo.unfold') : t('todo.fold')}
              title={folded ? t('todo.unfold') : t('todo.fold')}
              onClick={stop(() => { if (folded || mayHideRows()) todoPanelStore.setCollapsed(item.id, !folded); })}
            >
              <Icon name={folded ? 'chevron-right' : 'chevron-down'} size={14} />
            </button>
          )
          : <span className="todo-fold-space" aria-hidden="true" />}
        <TodoStateButton id={item.id} state={todoStateOf(item)} progress={progress} onChange={actions.setState} />
        <span className="todo-row__id">#{item.id}</span>
        {editingTitle
          ? <TitleEditor id={item.id} title={item.title} onSave={onSaveTitle} onCancel={onCancelTitle} />
          : (
            <span className="todo-row__title" title={todoPlainTitle(item.title)}>
              <TodoTitleText title={item.title} />
              {/* @req FR-TODO-008 AC-2 */}
              {fold?.folded && <span className="todo-row__folded" title={tn('todo.hiddenCount', fold.count)}>+{fold.count}</span>}
              {fold?.folded && fold.doing > 0 && <TodoDoingUnder count={fold.doing} label={tn('todo.doingHidden', fold.doing)} />}
            </span>
          )}
        {/* FR-TODO-007 AC-1/AC-4: there is a detail; when hidden, this shows it again. */}
        {hasDetail && (
          <button
            type="button"
            className={`todo-row__note${detailHidden ? ' is-hidden' : ''}`}
            title={detailHidden ? t('todo.detail.show') : t('todo.detail.heading')}
            aria-label={detailHidden ? t('todo.detail.show') : t('todo.detail.heading')}
            onClick={stop(() => { if (detailHidden) todoPanelStore.setDetailHidden(item.id, false); })}
          >
            <Icon name="document" size={12} />
          </button>
        )}
        {progress && progress.total > 0 && (
          <span className="todo-row__progress" title={`${progress.done}/${progress.total}`}>{progress.done}/{progress.total}</span>
        )}
        {/* The end of the first line: who added the entry, and in its place More while the row is in use. */}
        {!editingTitle && (
          <>
            <span className="todo-row__end">
              {/* FR-TODO-003 AC-7 */}
              {author !== null && (
                <span className={`todo-row__author todo-row__author--${item.author!.kind}`} title={author}>{author}</span>
              )}
            </span>
            {/* @req FR-TODO-010 AC-7 */}
            <span className="todo-row__actions">
              <button type="button" className="icon-button todo-row__action" title={t('todo.more')} aria-label={t('todo.more')} aria-haspopup="menu" aria-expanded={menuOpen} onClick={onOpenMenu}>
                <Icon name="more" size={14} />
              </button>
            </span>
          </>
        )}
        {categoryShowDone !== undefined && (
          <button
            type="button"
            className={`icon-button todo-row__done-toggle${categoryShowDone ? ' is-on' : ''}`}
            aria-pressed={categoryShowDone}
            title={categoryShowDone ? t('todo.categoryHideDone') : t('todo.categoryShowDone')}
            aria-label={categoryShowDone ? t('todo.categoryHideDone') : t('todo.categoryShowDone')}
            onClick={(event) => { event.stopPropagation(); if (!categoryShowDone || mayHideRows()) todoPanelStore.toggleCategoryDone(item.id); }}
          >
            <Icon name="check-circle" size={14} />
          </button>
        )}
      </div>
      {editingDetail
        ? <DetailEditor depth={depth} detail={item.detail} onSave={onSaveDetail} onCancel={onCancelDetail} />
        : hasDetail && !detailHidden && (
          // FR-TODO-007 AC-1: the whole detail, right under the entry; a click edits it.
          <div className={`todo-detail todo-detail--d${depth}`} title={t('todo.detail.edit')} onClick={actions.editDetail} onContextMenu={onContextMenu}>
            {item.detail}
            <button type="button" className="todo-detail__hide" onClick={stop(() => todoPanelStore.setDetailHidden(item.id, true))}>
              {t('todo.detail.hide')}
            </button>
          </div>
        )}
      {addingDepth !== null && <NewEntryInput depth={addingDepth} onSubmit={onSubmitNew} onCancel={onCancelNew} />}
    </>
  );
}

/** FR-TODO-007 AC-5: the title, edited where it is. */
function TitleEditor({ id, title, onSave, onCancel }: { id: number; title: string; onSave: (title: string) => void; onCancel: () => void }) {
  // Taking the field away after Enter or Escape can send its blur, which must not save again.
  const done = useRef(false);
  const finish = (next: string) => {
    if (done.current) return;
    done.current = true;
    if (next) onSave(next);
    else onCancel();
  };
  return <TodoTitleField subject={`#${id}`} initial={title} className="todo-row__input todo-row__title-input" label={t('todo.editTitle')} onSubmit={finish} onCancel={() => finish('')} />;
}

const DETAIL_EDITOR_MIN_HEIGHT = 58;

/** FR-TODO-007 AC-2/AC-3: in the detail's own place and width; grows, then scrolls. */
function DetailEditor({ depth, detail, onSave, onCancel }: { depth: number; detail: string; onSave: (detail: string) => Promise<void>; onCancel: () => void }) {
  const [value, setValue] = useState(detail);
  const [saving, setSaving] = useState(false);
  /** FR-TODO-007 AC-9: the removing save waiting for the user's answer. */
  const [confirmRemove, setConfirmRemove] = useState(false);
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const area = ref.current;
    if (!area) return;
    fitTextarea(area, DETAIL_EDITOR_MIN_HEIGHT);
  }, [value]);
  useEffect(() => {
    const area = ref.current;
    area?.focus();
    area?.setSelectionRange(area.value.length, area.value.length);
  }, []);
  const commit = (next: string) => {
    if (saving) return;
    setSaving(true);
    onSave(next.trim() ? next : '').catch(() => undefined).finally(() => setSaving(false));
  };
  const save = (next: string) => {
    if (detailSaveRemoves(detail, next)) setConfirmRemove(true);
    else commit(next);
  };
  const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); save(value); }
    if (event.key === 'Escape') { event.preventDefault(); onCancel(); }
  };
  return (
    <div className={`todo-detail-edit todo-detail--d${depth}`}>
      <textarea
        ref={ref}
        value={value}
        maxLength={TODO_DETAIL_MAX}
        placeholder={t('todo.detail.placeholder')}
        aria-label={t('todo.detail.detail')}
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="todo-detail-edit__bar">
        {detail && (
          <button type="button" className="todo-detail-edit__clear" disabled={saving} onClick={() => save('')}>{t('todo.detail.clear')}</button>
        )}
        <span className="todo-detail-edit__hint">{t('todo.detail.hint')}</span>
        <Button size="sm" variant="secondary" onClick={onCancel}>{t('todo.detail.cancel')}</Button>
        <Button size="sm" variant="primary" disabled={saving || value === detail} onClick={() => save(value)}>{t('todo.detail.save')}</Button>
      </div>
      {confirmRemove && (
        <MessageBox
          dialogId="todo-detail-clear-confirm"
          title={t('todo.detail.clear')}
          message={t('todo.detail.clearConfirm')}
          okLabel={t('todo.detail.clear')}
          okVariant="danger"
          onOk={() => { setConfirmRemove(false); commit(''); }}
          onCancel={() => { setConfirmRemove(false); ref.current?.focus(); }}
        />
      )}
    </div>
  );
}

function NewEntryInput({ depth, onSubmit, onCancel }: { depth: number; onSubmit: (title: string) => void; onCancel: () => void }) {
  return (
    <div className={`todo-row todo-row--d${Math.min(depth, 3)} todo-row--new`}>
      {/* @req FR-TODO-008 AC-1 */}
      <span className="todo-fold-space" aria-hidden="true" />
      <TodoTitleField
        subject="new"
        initial=""
        className="todo-row__input"
        label={depth === 1 ? t('todo.addCategory') : t('todo.addChild')}
        placeholder={t('todo.newPlaceholder')}
        onSubmit={(title, by) => {
          if (by === 'enter' && title) onSubmit(title);
          if (by === 'blur' && !title) onCancel();
        }}
        onCancel={onCancel}
      />
    </div>
  );
}

/** FR-TODO-002 AC-2: the header button. */
export function TodoButton() {
  const panel = useTodoPanelState();
  // @req FR-TODO-009 AC-4: out in a separate window, said by a mark and the name, not by colour alone.
  const poppedOut = panel.open && panel.placement === 'window';
  const label = poppedOut ? t('todo.buttonPoppedOut') : t('todo.button');
  return (
    <button
      type="button"
      data-todo-button
      className={`icon-button icon-button-md header-action-button${panel.open ? ' is-active' : ''}${poppedOut ? ' is-popped-out' : ''}`}
      onClick={() => todoPanelStore.toggle()}
      aria-pressed={panel.open}
      aria-label={label}
      title={label}
    >
      <Icon name="checklist" size={18} />
      {poppedOut && (
        <span className="todo-button__popped" aria-hidden="true">
          <Icon name="external" size={10} />
        </span>
      )}
    </button>
  );
}
