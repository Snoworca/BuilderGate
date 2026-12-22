import { useCallback, useContext, useEffect, useInsertionEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Rnd } from 'react-rnd';
import { IconButton } from '../common/IconButton';
import { Banner, Button } from '../ui';
import {
  centeredX,
  clampDialogRect,
  readDialogGeometry,
  writeDialogGeometry,
} from './dialogGeometry';
import { useDialogStack } from './dialogStack';
import { createWindowDialogBehaviorModel, fitDialogPlacement, fitWindowRectToViewport, selectGeometryToPersist, WINDOW_DIALOG_DRAG_CANCEL, windowDialogTitleText } from './windowDialogModel';
import { isTitlebarControl, titlebarDoubleClickToggles, type TitlebarPoint } from './titlebarDoubleClick';
import { isDialogRectMoved } from './dialogDragCommit';
import type { DialogRect, DialogSize, WindowDialogProps } from './types';
import './WindowDialog.css';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { readSafeViewportSize } from '../../utils/standaloneViewport';
import { useResponsive } from '../../hooks/useResponsive';
import { isHTMLElementNode, mainOwnerDocument, MovableWindowContext, OwnerDocumentContext, useOwnerDocument, type OwnerDocument } from '../popout/ownerDocument.ts';
import { moveKeepingScroll } from '../popout/popoutDocument.ts';
import { mustDockBack, popoutControls } from '../popout/popoutModel.ts';
import { actedInPoppedWindow, discardPopout, dockWindow, popOutWindow, takePopOutRequest, usePopOutRequest, usePoppedWindow } from '../popout/popoutStore.ts';

function getViewportSize(owner: OwnerDocument): DialogSize {
  // @req FR-UIDS-028 AC-8: a window opened inside a separate browser window measures that window.
  if (owner.window !== mainOwnerDocument().window) {
    return { width: owner.window.innerWidth, height: owner.window.innerHeight };
  }
  // FR-ARCH-016 AC-7: the safe area in the home-screen app, the window elsewhere.
  return readSafeViewportSize();
}

/** A window that is out fills its separate window, which draws the frame. @req FR-UIDS-028 AC-2 */
const POPPED_SIZE = { width: '100%', height: '100%' };
const POPPED_POSITION = { x: 0, y: 0 };

/** How a window that can pop out goes out on its own and tells its host where the user put it. */
export interface WindowPopoutOptions {
  /**
   * Goes out into a separate window as it opens. A refused separate window leaves it in the page
   * with the notice named by openBlockedKey.
   * @req FR-DEC-020 AC-6 AC-7
   */
  openOut?: boolean;
  /** The notice shown when openOut is refused; the generic pop-up notice when left out. @req FR-DEC-020 AC-7 */
  openBlockedKey?: MessageKey;
  /**
   * The user took the window out with its button ('out'), or put it back with Return to page or by
   * closing its separate window ('page'). Not called when the window closes or the page hides.
   * @req FR-DEC-020 AC-5
   */
  onPlaced?: (where: 'out' | 'page') => void;
}

/**
 * What a window host adds on top of the shared dialog contract. All five are
 * optional and omitting every one of them leaves the dialog behaving exactly
 * as it did before they existed, which is what keeps the six modal call sites
 * untouched.
 * @req FR-MDE-001
 */
export interface WindowDialogHostProps extends WindowDialogProps {
  /**
   * Controlled coordinates. When supplied they are handed to Rnd verbatim:
   * the host clamps against the stage rather than the viewport, so
   * clampDialogRect is skipped for the whole interaction.
   */
  rect?: DialogRect;
  onRectChange?: (rect: DialogRect) => void;
  /**
   * The window can be moved by its title bar. Defaults to true.
   *
   * Turned off for a window that fills the screen it is in: there is nowhere to
   * move it to, and a drag would still emit a rect, which a host that caches
   * rects would then store.
   */
  movable?: boolean;
  /** Drag boundary for Rnd. Defaults to the viewport, as before. */
  boundsElement?: string | Element;
  /** Rendered in the title bar, to the left of the close button. */
  titlebarActions?: ReactNode;
  /** Marks the surface as holding unsaved content. */
  dirty?: boolean;
  /**
   * Data attributes put on the window surface, the element that holds the title bar and the body and
   * goes out whole into a separate window, e.g. a theme the window draws in on its own (FR-DEC-011 AC-5).
   */
  surfaceAttributes?: Readonly<Record<`data-${string}`, string>>;
  /**
   * Lets the user take the window out into a separate browser window and bring it back
   * (FR-UIDS-028). `id` names the window among the windows that are out and is read once, when
   * the window mounts. `titleKey`, or `title` for a window whose title is made of data, is the
   * separate window's title as it is when the window goes out.
   */
  popout?: ({ id: string; titleKey: MessageKey } | { id: string; title: string }) & WindowPopoutOptions;
  /**
   * A request made for this window to go out was not carried out: the browser refused the
   * separate window, or the request waited too long. The host shows the window in the page.
   * @req FR-MDE-036 AC-11
   */
  onPopOutRefused?: () => void;
  /**
   * A double click on the title bar itself, not on one of its buttons, not after a drag and not while the
   * window is out. The host decides what it means; a host that leaves it out gets nothing.
   * @req FR-UIDS-033 AC-1 AC-4
   */
  onTitlebarDoubleClick?: () => void;
}

export function WindowDialog({
  dialogId,
  title,
  mode,
  defaultRect,
  minSize,
  onClose,
  children,
  role,
  ariaDescribedBy,
  showCloseButton,
  resizable,
  persistGeometry,
  surfaceClassName,
  keyboardCapture,
  rect: controlledRect,
  onRectChange,
  movable = true,
  boundsElement,
  titlebarActions,
  dirty,
  surfaceAttributes,
  fitContent,
  keepCentered,
  popout,
  onPopOutRefused,
  onTitlebarDoubleClick,
}: WindowDialogHostProps) {
  // The page this window sits in while it is not out. Its rect is measured against that page's
  // viewport, also while the window is out. A window opened inside a separate window is given
  // that window by the context.
  const hostOwner = useOwnerDocument();
  const [uncontrolledRect, setUncontrolledRect] = useState<DialogRect>(() =>
    readDialogGeometry(dialogId, defaultRect, getViewportSize(hostOwner), minSize),
  );
  // readDialogGeometry above runs on every mount whatever persistGeometry
  // says, so a stored rect would reach the screen unless the host supplies a
  // controlled one from the first render. That is why the controlled value
  // wins here rather than being merged in later.
  const isControlled = controlledRect !== undefined;
  const rect = controlledRect ?? uncontrolledRect;
  // @req FR-UIDS-028 AC-2: everything this window draws goes into one container, created once and
  // moved whole between the page and the separate window, so nothing under it remounts. The
  // settings are read once, when the window mounts: a later id would orphan the separate window.
  // @req FR-MSG-022 AC-11: so does a window opened in or beside one that can go out: its
  // container follows the document it is drawn in, and what was typed into it is kept.
  const [popoutSettings] = useState(popout);
  const followsOwner = useContext(MovableWindowContext);
  const [windowHost] = useState(() => (popoutSettings === undefined && !followsOwner ? null : hostOwner.document.createElement('div')));
  const popoutHost = popoutSettings === undefined ? null : windowHost;
  const popoutId = popoutSettings?.id;
  const popoutTitleRef = useRef(popout);
  popoutTitleRef.current = popout;
  const popped = usePoppedWindow(popoutId);
  const isPopped = popped !== null;
  // The document this window's DOM is in right now.
  const owner = popped?.owner ?? hostOwner;
  const { isTouchInput } = useResponsive();
  const popoutButtons = popoutControls({ enabled: popoutHost !== null, popped: isPopped, isTouchInput });
  /** The notice a refused separate window shows, or null. */
  const [popoutBlocked, setPopoutBlocked] = useState<MessageKey | null>(null);
  const stackState = useDialogStack(dialogId, mode, owner.document);
  const raiseSelf = stackState.raise;
  const behavior = createWindowDialogBehaviorModel({
    role,
    showCloseButton,
    resizable,
    persistGeometry,
    layerIndex: stackState.layerIndex,
    mode,
  });
  const layerRef = useRef<HTMLDivElement>(null);
  const rndRef = useRef<Rnd>(null);
  // @req FR-MSG-022 AC-13: react-rnd measures its `window` bounds on the main tab's window. In a
  // separate window the drag is left free and the result is fitted to that window on release.
  const freeDrag = owner.window !== mainOwnerDocument().window;
  const surfaceRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // @req FR-UIDS-021 AC-1 AC-3: a fitted dialog takes its height from its content until the user
  // resizes it by hand. A controlled host owns its own rect, so it never fits.
  const [fitted, setFitted] = useState(Boolean(fitContent) && controlledRect === undefined);
  // A window that is out fills its separate window instead (FR-UIDS-028 AC-2).
  const fitActive = fitted && !isPopped;
  const [fitMaxHeight, setFitMaxHeight] = useState<number | null>(null);
  const fitPlacedRef = useRef(false);
  const draggedRef = useRef(false);
  const rectRef = useRef(rect);
  // @req FR-UIDS-033 AC-2: where the last press on the title bar began, to tell a double click from a drag.
  const titlebarPressRef = useRef<TitlebarPoint | null>(null);
  const fittedRef = useRef(fitted);
  fittedRef.current = fitted;
  // Bumped on a viewport change so a controlled rect is re-fitted when drawn (FR-UIDS-026 AC-3).
  const [, setViewportTick] = useState(0);

  const commitRect = useCallback((nextRect: DialogRect) => {
    rectRef.current = nextRect;
    onRectChange?.(nextRect);
    if (!isControlled) {
      setUncontrolledRect(nextRect);
    }
  }, [isControlled, onRectChange]);

  // The single place the clamp is chosen. A controlled rect is already bounded
  // by whatever the host measured, and clamping it again against the viewport
  // would undo that.
  //
  // A report that changes nothing is dropped here rather than at each handler.
  // `Rnd` raises a drag stop for a press on its handle even when nothing moved,
  // and for a window whose title bar carries buttons that is every press of
  // them. The host reads an arriving rect as "the user placed this window",
  // which turns the placement `floating` -- so 최대화 went to `stage` and came
  // straight back, and from the second press onwards the button appeared dead.
  const applyRect = useCallback((nextRect: DialogRect) => {
    const bounded = isControlled
      ? nextRect
      : clampDialogRect(nextRect, getViewportSize(hostOwner), minSize);

    if (!isDialogRectMoved(rectRef.current, bounded)) {
      return;
    }

    commitRect(bounded);
  }, [commitRect, hostOwner, isControlled, minSize]);

  useEffect(() => {
    rectRef.current = rect;
  }, [rect]);

  // A press anywhere inside this window brings it forward.
  //
  // The listener is on the layer and runs in the capture phase, so a press deep
  // inside whatever the window contains is seen on the way down rather than
  // after the content has had it. It is a native listener rather than a React
  // handler because React's synthetic layer is the thing that would give a
  // descendant somewhere to swallow the press before this ran.
  //
  // The body is one call. Raising is an observation of the press, not a
  // substitute for it, so neither stopPropagation nor preventDefault is reached
  // for: the drag handle, the title bar buttons, the resize handles and the
  // content all still get the event they would have had. Raising reorders the
  // stack array and repaints; it re-inserts no DOM node, which is what keeps a
  // text selection drag started by the same press alive.
  //
  // The layer is where the listener goes rather than the surface because
  // react-rnd's positioned root sits between them and carries the resize
  // handles, and a press on one of those is a press on this window too.
  //
  // Modal dialogs listen for nothing. `useDialogStack` already refuses to raise
  // one, so this decides only whether a listener exists at all -- it is not
  // where the rule lives, and deleting it would cost a listener rather than the
  // modal's focus trap.
  //
  // A window opened inside a window that goes out to a separate browser window follows it into
  // that document (FR-UIDS-028 AC-8).
  // @req FR-MDE-003
  useEffect(() => {
    if (mode !== 'modeless') return undefined;

    const layer = layerRef.current;
    if (layer === null) return undefined;

    const handlePointerDown = () => raiseSelf();
    layer.addEventListener('pointerdown', handlePointerDown, true);
    return () => layer.removeEventListener('pointerdown', handlePointerDown, true);
  }, [mode, owner, raiseSelf]);

  useEffect(() => {
    if (mode !== 'modal') return;

    const layer = layerRef.current;
    if (!layer) return;

    // @req FR-UIDS-028 AC-8: the document this dialog is drawn in, so a dialog in a separate
    // window blocks that window and leaves the main tab alone, and the other way round. Nodes are
    // told apart by type: another window's nodes fail `instanceof HTMLElement`. A window that can
    // pop out sits one level down, in its own container, hence `contains`.
    const ownerDocument = owner.document;
    const activeElement = ownerDocument.activeElement;
    const previouslyFocused = isHTMLElementNode(activeElement) ? activeElement : null;
    const siblingState: Array<{ element: HTMLElement; inert: boolean; ariaHidden: string | null }> = [];
    const block = (element: HTMLElement) => {
      siblingState.push({ element, inert: element.inert, ariaHidden: element.getAttribute('aria-hidden') });
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    };

    Array.from(ownerDocument.body.children)
      .filter((child): child is HTMLElement => isHTMLElementNode(child) && !child.contains(layer))
      .forEach(block);

    // @req FR-UIDS-028 AC-4 AC-8: a window that joins the page while this dialog is open -- one
    // coming back from a separate window -- is blocked as well. Only windows: a menu or a dialog
    // opened from this dialog joins the page too, and has to stay usable.
    const observer = new owner.window.MutationObserver((records) => {
      for (const record of records) {
        record.addedNodes.forEach((node) => {
          if (
            isHTMLElementNode(node)
            && node.parentNode === ownerDocument.body
            && holdsModelessWindow(node)
            && !siblingState.some((entry) => entry.element === node)
          ) {
            block(node);
          }
        });
      }
    });
    observer.observe(ownerDocument.body, { childList: true });

    return () => {
      observer.disconnect();
      siblingState.forEach(({ element, inert, ariaHidden }) => {
        element.inert = inert;
        if (ariaHidden === null) {
          element.removeAttribute('aria-hidden');
        } else {
          element.setAttribute('aria-hidden', ariaHidden);
        }
      });
      if (previouslyFocused && ownerDocument.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [mode, owner]);

  useEffect(() => {
    if (mode !== 'modal' || !stackState.isTopmost) return;

    // @req FR-UIDS-028 AC-8: keys, focus and frames of the window this dialog is drawn in.
    const ownerDocument = owner.document;
    const ownerWindow = owner.window;
    const focusFirstDialogElement = () => {
      const surface = surfaceRef.current;
      if (!surface || surface.contains(ownerDocument.activeElement)) {
        return;
      }

      // The close button is found rather than held by a ref: it is the shared
      // IconButton, which does not forward one.
      const firstFocusable = getFocusableElements(surface)[0];
      const closeButton = surface.querySelector<HTMLElement>('.window-dialog-close');
      (firstFocusable ?? closeButton ?? surface).focus();
    };

    const animationFrame = ownerWindow.requestAnimationFrame(focusFirstDialogElement);

    const handleKeyDown = (event: KeyboardEvent) => {
      if (keyboardCapture?.active && keyboardCapture.onKeyDown(event)) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (event.key !== 'Tab') return;

      const focusable = getFocusableElements(surfaceRef.current);
      if (focusable.length === 0) {
        event.preventDefault();
        surfaceRef.current?.focus();
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = ownerDocument.activeElement;
      if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };

    const handleFocusIn = (event: FocusEvent) => {
      if (!surfaceRef.current?.contains(event.target as Node)) {
        focusFirstDialogElement();
      }
    };

    ownerDocument.addEventListener('keydown', handleKeyDown, true);
    ownerDocument.addEventListener('focusin', handleFocusIn, true);

    return () => {
      ownerWindow.cancelAnimationFrame(animationFrame);
      ownerDocument.removeEventListener('keydown', handleKeyDown, true);
      ownerDocument.removeEventListener('focusin', handleFocusIn, true);
    };
  }, [keyboardCapture, mode, owner, stackState.isTopmost]);

  // @req FR-UIDS-026 AC-3: a viewport that shrank (window resize, rotation, the visual viewport)
  // pulls the window back inside it, so its title bar and close button stay reachable.
  useEffect(() => {
    const handleResize = () => {
      // A controlled host recomputes its own rect on resize, so re-emitting the
      // current one here would only fight it; it is only re-fitted where it is drawn.
      if (isControlled) {
        setViewportTick((tick) => tick + 1);
        return;
      }
      const current = rectRef.current;
      const viewport = getViewportSize(hostOwner);
      const fit = fitWindowRectToViewport(current, viewport);
      // @req FR-TODO-007 AC-10
      const next = keepCentered && !draggedRef.current ? { ...fit, x: centeredX(fit.width, { innerWidth: viewport.width }) } : fit;
      // A content-sized dialog places its own top and height (FR-UIDS-021); only its x and width are fitted here.
      applyRect(fittedRef.current ? { ...next, y: current.y, height: current.height } : next);
    };

    // The page's own viewport, which the in-page rect is measured against even while it is out.
    const hostWindow = hostOwner.window;
    const visualViewport = hostWindow.visualViewport ?? null;
    hostWindow.addEventListener('resize', handleResize);
    hostWindow.addEventListener('orientationchange', handleResize);
    visualViewport?.addEventListener('resize', handleResize);
    return () => {
      hostWindow.removeEventListener('resize', handleResize);
      hostWindow.removeEventListener('orientationchange', handleResize);
      visualViewport?.removeEventListener('resize', handleResize);
    };
  }, [applyRect, hostOwner, isControlled, keepCentered]);

  const handleDragStop = useCallback((_event: unknown, data: { x: number; y: number }) => {
    // A press on the title bar without a move ends here too.
    if (data.x !== rectRef.current.x || data.y !== rectRef.current.y) draggedRef.current = true;
    applyRect({
      ...rectRef.current,
      x: data.x,
      y: data.y,
    });
    // A drop outside the separate window that fits back to where the drag began changes no rect,
    // so the box is put there by hand.
    if (freeDrag) rndRef.current?.updatePosition({ x: rectRef.current.x, y: rectRef.current.y });
  }, [applyRect, freeDrag]);

  const handleResizeStop = useCallback((
    _event: unknown,
    _direction: unknown,
    ref: HTMLElement,
    _delta: unknown,
    position: { x: number; y: number },
  ) => {
    // @req FR-UIDS-021 AC-3: a hand-made size wins over fitting for as long as the window is open.
    setFitted(false);
    setFitMaxHeight(null);
    applyRect({
      x: position.x,
      y: position.y,
      width: ref.offsetWidth,
      height: ref.offsetHeight,
    });
    if (freeDrag) {
      rndRef.current?.updatePosition({ x: rectRef.current.x, y: rectRef.current.y });
      rndRef.current?.updateSize({ width: rectRef.current.width, height: rectRef.current.height });
    }
  }, [applyRect, freeDrag]);

  // @req FR-UIDS-021 AC-1 AC-2: measure the natural height (title bar plus the body's full
  // scroll height) whenever the content or the viewport changes, and place the window from it.
  useEffect(() => {
    if (!fitActive) return;
    const surface = surfaceRef.current;
    const body = bodyRef.current;
    if (!surface || !body) return;
    // @req FR-UIDS-028 AC-8: frames and observers of the window this dialog is drawn in; another
    // window's observers do not report it.
    const ownerWindow = owner.window;
    let frame = 0;
    const measure = () => {
      ownerWindow.cancelAnimationFrame(frame);
      frame = ownerWindow.requestAnimationFrame(() => {
        const chrome = surface.offsetHeight - body.clientHeight;
        const contentHeight = chrome + body.scrollHeight;
        const placement = fitDialogPlacement({
          viewportHeight: getViewportSize(hostOwner).height,
          contentHeight,
          y: rectRef.current.y,
          placed: fitPlacedRef.current,
        });
        setFitMaxHeight(placement.maxHeight);
        if (placement.y !== rectRef.current.y) {
          commitRect({ ...rectRef.current, y: placement.y });
        }
      });
    };
    const observer = new ownerWindow.ResizeObserver(measure);
    observer.observe(body);
    for (const child of Array.from(body.children)) observer.observe(child);
    const mutations = new ownerWindow.MutationObserver(() => {
      for (const child of Array.from(body.children)) observer.observe(child);
      measure();
    });
    mutations.observe(body, { childList: true, subtree: true });
    // Until the user touches the window it re-centres as content arrives (a dialog that loads its
    // data opens small first); after that the top stays put so a tab switch only moves the bottom.
    const markPlaced = () => { fitPlacedRef.current = true; };
    surface.addEventListener('pointerdown', markPlaced, true);
    surface.addEventListener('keydown', markPlaced, true);
    ownerWindow.addEventListener('resize', measure);
    measure();
    return () => {
      ownerWindow.cancelAnimationFrame(frame);
      observer.disconnect();
      mutations.disconnect();
      surface.removeEventListener('pointerdown', markPlaced, true);
      surface.removeEventListener('keydown', markPlaced, true);
      ownerWindow.removeEventListener('resize', measure);
    };
  }, [fitActive, commitRect, hostOwner, owner]);

  const handleClose = useCallback(() => {
    if (behavior.persistGeometry) {
      const persisted = selectGeometryToPersist({
        isControlled,
        liveRect: rectRef.current,
        floatingRect: uncontrolledRect,
      });
      writeDialogGeometry(dialogId, clampDialogRect(persisted, getViewportSize(hostOwner), minSize));
    }
    onClose();
  }, [behavior.persistGeometry, dialogId, hostOwner, isControlled, minSize, onClose, uncontrolledRect]);

  // @req FR-UIDS-028 AC-2: the container joins the page before anything under it measures itself
  // or takes focus, which layout effects do.
  useInsertionEffect(() => {
    if (windowHost === null) return undefined;
    return () => windowHost.remove();
  }, [windowHost]);
  // A window that can go out is moved by the pop-out store. One drawn in or beside it follows the
  // document it is given (FR-MSG-022 AC-6).
  useInsertionEffect(() => {
    if (windowHost === null) return;
    const follows = popoutSettings === undefined && windowHost.ownerDocument !== hostOwner.document;
    if (!windowHost.isConnected || follows) moveKeepingScroll(windowHost, hostOwner.document.body);
  }, [hostOwner, popoutSettings, windowHost]);

  // @req FR-MSG-022 AC-11: a window that changed document is fitted to its new viewport.
  const fittedOwnerRef = useRef(hostOwner);
  useEffect(() => {
    if (fittedOwnerRef.current === hostOwner) return;
    fittedOwnerRef.current = hostOwner;
    if (!isControlled) applyRect(rectRef.current);
  }, [applyRect, hostOwner, isControlled]);

  // @req FR-UIDS-028 AC-4: a window closed while it is out takes its separate window with it.
  useEffect(() => {
    if (popoutId === undefined) return undefined;
    return () => discardPopout(popoutId);
  }, [popoutId]);

  // @req FR-UIDS-028 AC-10: the main tab turning into a phone or a touch device brings the window back.
  useEffect(() => {
    if (popoutId !== undefined && mustDockBack({ popped: isPopped, isTouchInput })) dockWindow(popoutId);
  }, [isPopped, isTouchInput, popoutId]);

  // @req FR-UIDS-028 AC-2 AC-4: the focus goes with the window, into the separate window and back
  // into the page, unless a dialog open there holds it.
  const wasPoppedRef = useRef(isPopped);
  useEffect(() => {
    if (wasPoppedRef.current === isPopped) return;
    wasPoppedRef.current = isPopped;
    const surface = surfaceRef.current;
    if (surface === null || owner.document.querySelector('.window-dialog-layer-modal') !== null) return;
    surface.focus({ preventScroll: true });
  }, [isPopped, owner]);

  // @req FR-UIDS-028 AC-2 AC-3: the separate window is opened while the click is handled, which is
  // what a pop-up blocker lets through. A refused window leaves this one in the page, with a notice.
  const handlePopOut = useCallback(() => {
    const named = popoutTitleRef.current ?? popoutSettings;
    if (popoutId === undefined || named === undefined || popoutHost === null) return;
    const title = 'title' in named ? named.title : t(named.titleKey);
    const onPlaced = popoutTitleRef.current?.onPlaced;
    const result = popOutWindow({ id: popoutId, element: popoutHost, rect: rectRef.current, title, onClosed: onPlaced && (() => popoutTitleRef.current?.onPlaced?.('page')) });
    setPopoutBlocked(result === 'blocked' ? 'dialog.popout.blocked' : null);
    // @req FR-DEC-020 AC-5
    if (result === 'opened') onPlaced?.('out');
  }, [popoutHost, popoutId, popoutSettings]);

  // @req FR-DEC-020 AC-6 AC-7: a window asked to open out does so as it opens. The press that opened it, if any, lets
  // the separate window through; without one the browser may refuse it, and the window stays in the page with the
  // notice its host named.
  useEffect(() => {
    if (popoutSettings?.openOut !== true || popoutId === undefined || popoutHost === null || isTouchInput) return undefined;
    // Taken on the next turn, as a request is: development's double run would otherwise open a window its own
    // teardown closes.
    const timer = setTimeout(() => {
      const named = popoutTitleRef.current ?? popoutSettings;
      const title = 'title' in named ? named.title : t(named.titleKey);
      const onPlaced = popoutTitleRef.current?.onPlaced;
      const result = popOutWindow({
        id: popoutId,
        element: popoutHost,
        rect: rectRef.current,
        title,
        opener: actedInPoppedWindow()?.window,
        onClosed: onPlaced && (() => popoutTitleRef.current?.onPlaced?.('page')),
      });
      setPopoutBlocked(result === 'blocked' ? popoutSettings.openBlockedKey ?? 'dialog.popout.blocked' : null);
    }, 0);
    return () => clearTimeout(timer);
    // Once, when the window mounts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // @req FR-MDE-036 AC-6: a request made for this window -- a file opened from a separate window
  // -- takes it out, opened by the window that was clicked.
  const popOutRequest = usePopOutRequest(popoutId);
  const onPopOutRefusedRef = useRef(onPopOutRefused);
  useEffect(() => {
    onPopOutRefusedRef.current = onPopOutRefused;
  }, [onPopOutRefused]);
  useEffect(() => {
    if (popOutRequest === null || popoutId === undefined || popoutHost === null) return undefined;
    // Taken on the next turn rather than here: an effect that is set up, torn down and set up
    // again (development's double run) would otherwise open a window its own teardown closes.
    const timer = setTimeout(() => {
      const ask = takePopOutRequest(popoutId);
      const named = popoutTitleRef.current ?? popoutSettings;
      if (named === undefined) return;
      const title = 'title' in named ? named.title : t(named.titleKey);
      const result = ask === null || isTouchInput
        ? 'refused'
        : popOutWindow({ id: popoutId, element: popoutHost, rect: rectRef.current, title, opener: ask.opener });
      setPopoutBlocked(result === 'blocked' ? 'dialog.popout.blocked' : null);
      // @req FR-MDE-036 AC-11: the window is shown where it is, since it did not go out.
      if (result !== 'opened') onPopOutRefusedRef.current?.();
    }, 0);
    return () => clearTimeout(timer);
  }, [isTouchInput, popOutRequest, popoutHost, popoutId, popoutSettings]);

  // @req FR-UIDS-028 AC-4
  const handleDock = useCallback(() => {
    if (popoutId === undefined) return;
    dockWindow(popoutId);
    // @req FR-DEC-020 AC-5
    popoutTitleRef.current?.onPlaced?.('page');
  }, [popoutId]);

  // What Rnd is allowed to render the box at, which is not always `minSize`.
  //
  // A docked window is placed inside one terminal's area, and that area can be
  // narrower than the editor's own minimum -- three tiles across a narrow stage
  // is enough. Holding the minimum there would render a box wider than the rect
  // the host computed, and the surplus lands on the terminal of the tile beside
  // it: a window that is too small is an inconvenience, a window over someone
  // else's terminal is a defect. Staying inside the target therefore outranks
  // the minimum, and the rect already on screen is what says so.
  //
  // Where the rect is at or above the minimum -- every modal, and every window
  // whose target has room -- this is `minSize` unchanged.
  // @req FR-MDE-004
  const viewportSize = getViewportSize(hostOwner);
  // @req FR-UIDS-026 AC-3: a controlled rect is drawn fitted to the viewport. A host bounded by its
  // own element (a docked editor) already keeps its windows inside that element, so it is left alone.
  const drawnRect = isControlled && boundsElement === undefined
    ? fitWindowRectToViewport(rect, viewportSize)
    : rect;
  const renderedMinSize: DialogSize = {
    width: lowerFloorTo(minSize.width, drawnRect.width, viewportSize.width),
    height: lowerFloorTo(minSize.height, drawnRect.height, viewportSize.height),
  };

  return createPortal(
    // @req FR-UIDS-028 AC-8: what the content opens is drawn in the document this window is in, so
    // a dialog or a menu opened in the separate window appears there.
    <OwnerDocumentContext.Provider value={owner}>
      <MovableWindowContext.Provider value={windowHost !== null}>
      <div
        ref={layerRef}
        className={`window-dialog-layer window-dialog-layer-${mode}`}
        role="presentation"
        // @req FR-MSG-022 AC-12: a window that is out fills its separate window, so it stays under
        // every window opened there; raised above one, it would hide it completely.
        style={{ zIndex: isPopped ? 0 : behavior.layerZ }}
      >
        {mode === 'modal' && (
          <div
            className="window-dialog-backdrop"
            aria-hidden="true"
            style={{ zIndex: behavior.backdropZ }}
          />
        )}
        <Rnd
          ref={rndRef}
          className="window-dialog"
          style={{ zIndex: behavior.dialogZ }}
          bounds={boundsElement ?? (freeDrag ? undefined : 'window')}
          disableDragging={!movable || isPopped}
          dragHandleClassName="window-dialog-titlebar"
          cancel={WINDOW_DIALOG_DRAG_CANCEL}
          size={isPopped ? POPPED_SIZE : { width: drawnRect.width, height: fitActive ? 'auto' : drawnRect.height }}
          position={isPopped ? POPPED_POSITION : { x: drawnRect.x, y: drawnRect.y }}
          minWidth={isPopped ? undefined : renderedMinSize.width}
          minHeight={fitActive || isPopped ? undefined : renderedMinSize.height}
          enableResizing={behavior.resizable && !isPopped
            ? {
              top: true,
              right: true,
              bottom: true,
              left: true,
              topRight: true,
              bottomRight: true,
              bottomLeft: true,
              topLeft: true,
            }
            : false}
          onDragStop={handleDragStop}
          onResizeStop={handleResizeStop}
        >
          <section
            {...surfaceAttributes}
            ref={surfaceRef}
            className={['window-dialog-surface', fitActive ? 'window-dialog-surface-fit' : undefined, isPopped ? 'window-dialog-surface-popped' : undefined, surfaceClassName].filter(Boolean).join(' ')}
            style={fitActive && fitMaxHeight !== null ? { maxHeight: fitMaxHeight } : undefined}
            role={behavior.role}
            aria-modal={mode === 'modal'}
            aria-labelledby={`${dialogId}-title`}
            aria-describedby={ariaDescribedBy}
            data-dirty={dirty ? 'true' : undefined}
            tabIndex={-1}
          >
            <div
              className="window-dialog-titlebar"
              onPointerDown={(event) => { titlebarPressRef.current = { x: event.clientX, y: event.clientY }; }}
              onDoubleClick={(event) => {
                if (onTitlebarDoubleClick === undefined) return;
                const toggles = titlebarDoubleClickToggles({
                  onControl: isTitlebarControl(event.target),
                  pressedAt: titlebarPressRef.current,
                  at: { x: event.clientX, y: event.clientY },
                  popped: isPopped,
                });
                if (toggles) onTitlebarDoubleClick();
              }}
            >
              <h2 id={`${dialogId}-title`} className="window-dialog-title">
                {windowDialogTitleText(title, dirty)}
              </h2>
              {titlebarActions}
              {popoutButtons.popOut && (
                <IconButton
                  icon="external"
                  label={t('dialog.popout.open')}
                  className="window-dialog-popout"
                  onClick={handlePopOut}
                />
              )}
              {popoutButtons.dock && (
                <IconButton
                  icon="dock"
                  label={t('dialog.popout.dock')}
                  className="window-dialog-popout"
                  onClick={handleDock}
                />
              )}
              {behavior.showCloseButton && (
                <IconButton
                  icon="close"
                  label={t('common.close')}
                  className="window-dialog-close"
                  onClick={handleClose}
                />
              )}
            </div>
            {popoutBlocked !== null && (
              <Banner
                tone="warn"
                icon="alert"
                title={t(popoutBlocked)}
                actions={(
                  <Button size="sm" variant="secondary" onClick={() => setPopoutBlocked(null)}>
                    {t('common.close')}
                  </Button>
                )}
              />
            )}
            <div ref={bodyRef} className="window-dialog-body">
              {children}
            </div>
          </section>
        </Rnd>
      </div>
      </MovableWindowContext.Provider>
    </OwnerDocumentContext.Provider>,
    windowHost ?? owner.document.body,
  );
}

/**
 * The smallest size Rnd may render this box at.
 *
 * The rect lowers the floor but never removes it. `rendered` is the rect the
 * host computed, and a window docked to a terminal narrower than the editor's
 * own minimum has to stay inside that terminal -- a window inflated past its
 * tile covers the terminal of the tile beside it, and being too small is an
 * inconvenience while being over someone else's terminal is a defect.
 *
 * A rect of zero is not a size, though: it is what a window holds while its
 * target has not been measured yet. Taking it literally would hand Rnd a
 * minimum of zero, and since the same rect is also the rendered size, the box
 * would paint with no title bar left to grab it by. So a zero leaves the floor
 * where it was.
 * @req FR-MDE-004
 */
function lowerFloorTo(minimum: number, rendered: number, viewport: number): number {
  const floor = rendered > 0 ? Math.min(minimum, rendered) : minimum;

  return Math.min(floor, viewport);
}

/** Whether `element` is, or holds, a window of the page. */
function holdsModelessWindow(element: HTMLElement): boolean {
  return element.matches('.window-dialog-layer-modeless') || element.querySelector('.window-dialog-layer-modeless') !== null;
}

function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];

  const selector = [
    'a[href]',
    'button:not([disabled])',
    'textarea:not([disabled])',
    'input:not([disabled])',
    'select:not([disabled])',
    '[tabindex]:not([tabindex="-1"])',
  ].join(',');

  return Array.from(container.querySelectorAll<HTMLElement>(selector))
    .filter(element => !element.hasAttribute('disabled') && element.offsetParent !== null);
}
