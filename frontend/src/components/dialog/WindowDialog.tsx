import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Rnd } from 'react-rnd';
import { IconButton } from '../common/IconButton';
import {
  clampDialogRect,
  readDialogGeometry,
  writeDialogGeometry,
} from './dialogGeometry';
import { useDialogStack } from './dialogStack';
import { createWindowDialogBehaviorModel, fitDialogPlacement, fitWindowRectToViewport, selectGeometryToPersist, WINDOW_DIALOG_DRAG_CANCEL, windowDialogTitleText } from './windowDialogModel';
import { isDialogRectMoved } from './dialogDragCommit';
import type { DialogRect, DialogSize, WindowDialogProps } from './types';
import './WindowDialog.css';
import { t } from '../../i18n/i18n.ts';
import { readSafeViewportSize } from '../../utils/standaloneViewport';

function getViewportSize(): DialogSize {
  // FR-ARCH-016 AC-7: the safe area in the home-screen app, the window elsewhere.
  return readSafeViewportSize();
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
  fitContent,
}: WindowDialogHostProps) {
  const [uncontrolledRect, setUncontrolledRect] = useState<DialogRect>(() =>
    readDialogGeometry(dialogId, defaultRect, getViewportSize(), minSize),
  );
  // readDialogGeometry above runs on every mount whatever persistGeometry
  // says, so a stored rect would reach the screen unless the host supplies a
  // controlled one from the first render. That is why the controlled value
  // wins here rather than being merged in later.
  const isControlled = controlledRect !== undefined;
  const rect = controlledRect ?? uncontrolledRect;
  const stackState = useDialogStack(dialogId, mode);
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
  const surfaceRef = useRef<HTMLElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  // @req FR-UIDS-021 AC-1 AC-3: a fitted dialog takes its height from its content until the user
  // resizes it by hand. A controlled host owns its own rect, so it never fits.
  const [fitted, setFitted] = useState(Boolean(fitContent) && controlledRect === undefined);
  const [fitMaxHeight, setFitMaxHeight] = useState<number | null>(null);
  const fitPlacedRef = useRef(false);
  const rectRef = useRef(rect);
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
      : clampDialogRect(nextRect, getViewportSize(), minSize);

    if (!isDialogRectMoved(rectRef.current, bounded)) {
      return;
    }

    commitRect(bounded);
  }, [commitRect, isControlled, minSize]);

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
  // @req FR-MDE-003
  useEffect(() => {
    if (mode !== 'modeless') return undefined;

    const layer = layerRef.current;
    if (layer === null) return undefined;

    const handlePointerDown = () => raiseSelf();
    layer.addEventListener('pointerdown', handlePointerDown, true);
    return () => layer.removeEventListener('pointerdown', handlePointerDown, true);
  }, [mode, raiseSelf]);

  useEffect(() => {
    if (mode !== 'modal') return;

    const layer = layerRef.current;
    if (!layer) return;

    const previouslyFocused = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    const siblings = Array.from(document.body.children)
      .filter((child): child is HTMLElement => child instanceof HTMLElement && child !== layer);
    const siblingState = siblings.map((element) => ({
      element,
      inert: element.inert,
      ariaHidden: element.getAttribute('aria-hidden'),
    }));

    siblings.forEach((element) => {
      element.inert = true;
      element.setAttribute('aria-hidden', 'true');
    });

    return () => {
      siblingState.forEach(({ element, inert, ariaHidden }) => {
        element.inert = inert;
        if (ariaHidden === null) {
          element.removeAttribute('aria-hidden');
        } else {
          element.setAttribute('aria-hidden', ariaHidden);
        }
      });
      if (previouslyFocused && document.contains(previouslyFocused)) {
        previouslyFocused.focus();
      }
    };
  }, [mode]);

  useEffect(() => {
    if (mode !== 'modal' || !stackState.isTopmost) return;

    const focusFirstDialogElement = () => {
      const surface = surfaceRef.current;
      if (!surface || surface.contains(document.activeElement)) {
        return;
      }

      // The close button is found rather than held by a ref: it is the shared
      // IconButton, which does not forward one.
      const firstFocusable = getFocusableElements(surface)[0];
      const closeButton = surface.querySelector<HTMLElement>('.window-dialog-close');
      (firstFocusable ?? closeButton ?? surface).focus();
    };

    const animationFrame = requestAnimationFrame(focusFirstDialogElement);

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
      const active = document.activeElement;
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

    document.addEventListener('keydown', handleKeyDown, true);
    document.addEventListener('focusin', handleFocusIn, true);

    return () => {
      cancelAnimationFrame(animationFrame);
      document.removeEventListener('keydown', handleKeyDown, true);
      document.removeEventListener('focusin', handleFocusIn, true);
    };
  }, [keyboardCapture, mode, stackState.isTopmost]);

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
      const next = fitWindowRectToViewport(current, getViewportSize());
      // A content-sized dialog places its own top and height (FR-UIDS-021); only its x and width are fitted here.
      applyRect(fittedRef.current ? { ...next, y: current.y, height: current.height } : next);
    };

    const visualViewport = window.visualViewport ?? null;
    window.addEventListener('resize', handleResize);
    window.addEventListener('orientationchange', handleResize);
    visualViewport?.addEventListener('resize', handleResize);
    return () => {
      window.removeEventListener('resize', handleResize);
      window.removeEventListener('orientationchange', handleResize);
      visualViewport?.removeEventListener('resize', handleResize);
    };
  }, [applyRect, isControlled]);

  const handleDragStop = useCallback((_event: unknown, data: { x: number; y: number }) => {
    applyRect({
      ...rectRef.current,
      x: data.x,
      y: data.y,
    });
  }, [applyRect]);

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
  }, [applyRect]);

  // @req FR-UIDS-021 AC-1 AC-2: measure the natural height (title bar plus the body's full
  // scroll height) whenever the content or the viewport changes, and place the window from it.
  useEffect(() => {
    if (!fitted) return;
    const surface = surfaceRef.current;
    const body = bodyRef.current;
    if (!surface || !body) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const chrome = surface.offsetHeight - body.clientHeight;
        const contentHeight = chrome + body.scrollHeight;
        const placement = fitDialogPlacement({
          viewportHeight: getViewportSize().height,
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
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    for (const child of Array.from(body.children)) observer.observe(child);
    const mutations = new MutationObserver(() => {
      for (const child of Array.from(body.children)) observer.observe(child);
      measure();
    });
    mutations.observe(body, { childList: true, subtree: true });
    // Until the user touches the window it re-centres as content arrives (a dialog that loads its
    // data opens small first); after that the top stays put so a tab switch only moves the bottom.
    const markPlaced = () => { fitPlacedRef.current = true; };
    surface.addEventListener('pointerdown', markPlaced, true);
    surface.addEventListener('keydown', markPlaced, true);
    window.addEventListener('resize', measure);
    measure();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      mutations.disconnect();
      surface.removeEventListener('pointerdown', markPlaced, true);
      surface.removeEventListener('keydown', markPlaced, true);
      window.removeEventListener('resize', measure);
    };
  }, [fitted, commitRect]);

  const handleClose = useCallback(() => {
    if (behavior.persistGeometry) {
      const persisted = selectGeometryToPersist({
        isControlled,
        liveRect: rectRef.current,
        floatingRect: uncontrolledRect,
      });
      writeDialogGeometry(dialogId, clampDialogRect(persisted, getViewportSize(), minSize));
    }
    onClose();
  }, [behavior.persistGeometry, dialogId, isControlled, minSize, onClose, uncontrolledRect]);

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
  const viewportSize = getViewportSize();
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
    <div
      ref={layerRef}
      className={`window-dialog-layer window-dialog-layer-${mode}`}
      role="presentation"
      style={{ zIndex: behavior.layerZ }}
    >
      {mode === 'modal' && (
        <div
          className="window-dialog-backdrop"
          aria-hidden="true"
          style={{ zIndex: behavior.backdropZ }}
        />
      )}
      <Rnd
        className="window-dialog"
        style={{ zIndex: behavior.dialogZ }}
        bounds={boundsElement ?? 'window'}
        disableDragging={!movable}
        dragHandleClassName="window-dialog-titlebar"
        cancel={WINDOW_DIALOG_DRAG_CANCEL}
        size={{ width: drawnRect.width, height: fitted ? 'auto' : drawnRect.height }}
        position={{ x: drawnRect.x, y: drawnRect.y }}
        minWidth={renderedMinSize.width}
        minHeight={fitted ? undefined : renderedMinSize.height}
        enableResizing={behavior.resizable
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
          ref={surfaceRef}
          className={['window-dialog-surface', fitted ? 'window-dialog-surface-fit' : undefined, surfaceClassName].filter(Boolean).join(' ')}
          style={fitted && fitMaxHeight !== null ? { maxHeight: fitMaxHeight } : undefined}
          role={behavior.role}
          aria-modal={mode === 'modal'}
          aria-labelledby={`${dialogId}-title`}
          aria-describedby={ariaDescribedBy}
          data-dirty={dirty ? 'true' : undefined}
          tabIndex={-1}
        >
          <div className="window-dialog-titlebar">
            <h2 id={`${dialogId}-title`} className="window-dialog-title">
              {windowDialogTitleText(title, dirty)}
            </h2>
            {titlebarActions}
            {behavior.showCloseButton && (
              <IconButton
                icon="close"
                label={t('common.close')}
                className="window-dialog-close"
                onClick={handleClose}
              />
            )}
          </div>
          <div ref={bodyRef} className="window-dialog-body">
            {children}
          </div>
        </section>
      </Rnd>
    </div>,
    document.body,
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
