// FR-DEC-015: a drawn decision mermaid diagram with zoom, pan, original size and a separate window.
// The diagram is the SVG string decisionMermaid.ts already secured; this file never renders mermaid
// and has no other way to put content anywhere. A view is one CSS transform on the element around
// the SVG, so changing it draws nothing again. The separate window is the app's pop-out page, which
// loads no script: the same component is drawn into it through a portal from this tree.
import { memo, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { t } from '../../i18n/i18n.ts';
import { useResponsive } from '../../hooks/useResponsive.ts';
import { IconButton } from '../common/IconButton.tsx';
import { OwnerDocumentContext, mainOwnerDocument, useOwnerDocument, type OwnerDocument } from '../popout/ownerDocument.ts';
import { popoutControls, popupFeatures } from '../popout/popoutModel.ts';
import { openPopoutPage, type PopoutPage } from '../popout/popoutStore.ts';
import type { DecisionMermaidTheme } from './decisionMermaid.ts';
import {
  FITTED_VIEW,
  canZoomIn,
  canZoomOut,
  diagramWindowSize,
  heightCapApplies,
  keyAction,
  naturalSize,
  panBy,
  pinchFactor,
  touchActionFor,
  touchPans,
  viewAfterKey,
  viewTransform,
  viewWhenCapStarts,
  wheelFactor,
  wheelZooms,
  zoomBy,
  zoomIn,
  zoomOut,
  type BoxPlace,
  type MermaidView,
  type ViewPoint,
} from './decisionMermaidView.ts';

export interface DecisionMermaidViewerProps {
  /** The SVG renderDecisionMermaid returned: already secured, shown as it is. */
  svg: string;
  /** The decision theme that SVG was drawn for; the separate window carries it. */
  theme: DecisionMermaidTheme;
}

interface SurfaceProps {
  svg: string;
  /** Drawn in the diagram's own window, where there is nothing else to scroll. */
  standalone: boolean;
  /** The device is a touch input device. */
  touchInput: boolean;
  /** Opens the separate window for the diagram this surface draws; no button without it. */
  onOpenWindow?: (diagram: DrawnDiagram) => void;
}

/** What a surface tells about the diagram it draws, for the window that will show it too. */
interface DrawnDiagram {
  /** Where the surface is on the screen. */
  place: DOMRect;
  /** The viewBox of the drawn SVG, or null when it has none. */
  viewBox: string | null;
}

/** Changes the view of a surface from the view it has. */
type ChangeView = (change: (current: MermaidView) => MermaidView) => void;

// @req FR-DEC-015 AC-15
/** Where the viewport is on the screen, and where the part of the page that its scroller shows starts. */
function boxPlace(viewport: HTMLElement): BoxPlace {
  const box = viewport.getBoundingClientRect();
  const styleOf = viewport.ownerDocument.defaultView;
  let scroller = viewport.parentElement;
  while (scroller !== null && styleOf !== null && !/^(?:auto|scroll)$/.test(styleOf.getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
  return { boxTop: box.top, boxHeight: box.height, visibleTop: scroller?.getBoundingClientRect().top ?? 0 };
}

const distance = (a: ViewPoint, b: ViewPoint) => Math.hypot(a.x - b.x, a.y - b.y);
const middle = (a: ViewPoint, b: ViewPoint): ViewPoint => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

// @req FR-DEC-015 AC-3
// @req SEC-DEC-002 AC-9
/**
 * The secured SVG as elements. Memoized on the string, so a new view moves these elements and
 * never parses the SVG again.
 */
const DiagramSvg = memo(function DiagramSvg({ svg }: { svg: string }) {
  // The SVG is mermaid's own output at securityLevel strict, secured by decisionMermaid.ts; no agent HTML reaches it raw.
  return <div className="decision-md-mermaid-svg" dangerouslySetInnerHTML={{ __html: svg }} />;
});

interface PointerGestures {
  /** A drag or a pinch is under way. */
  dragging: boolean;
  onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void;
  onPointerMove(event: ReactPointerEvent<HTMLDivElement>): void;
  onPointerEnd(event: ReactPointerEvent<HTMLDivElement>): void;
}

// @req FR-DEC-015 AC-5 AC-6
/** The drag that pans and the pinch that zooms, as handlers for the viewport. */
function usePointerGestures(
  view: MermaidView,
  standalone: boolean,
  setView: ChangeView,
  pointAt: (clientX: number, clientY: number) => ViewPoint,
): PointerGestures {
  const [dragging, setDragging] = useState(false);
  /** The pointers that are down, by id, at their last place on the screen. */
  const pointers = useRef(new Map<number, ViewPoint>());
  /** The pointer type of the pointers that are down: a mouse and a finger never make one gesture. */
  const pointerKind = useRef('');

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const touch = event.pointerType === 'touch';
    if (!touch && event.button !== 0) return;
    // A press on a link of the diagram stays a click on that link.
    if ((event.target as Element).closest('a') !== null) return;
    // A pointer of another type that never ended is not part of this gesture.
    if (pointerKind.current !== event.pointerType) pointers.current.clear();
    pointerKind.current = event.pointerType;
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    // At the fitted size one finger is the page scroll, which the browser keeps (touch-action).
    if (touch && pointers.current.size === 1 && !touchPans(view, standalone)) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDragging(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const before = pointers.current.get(event.pointerId);
    if (before === undefined) return;
    const now = { x: event.clientX, y: event.clientY };
    pointers.current.set(event.pointerId, now);
    if (pointers.current.size === 2) {
      const [other] = [...pointers.current].filter(([id]) => id !== event.pointerId).map(([, place]) => place);
      const factor = pinchFactor(distance(before, other), distance(now, other));
      const from = middle(before, other);
      const to = middle(now, other);
      const around = pointAt(to.x, to.y);
      setView((current) => zoomBy(panBy(current, to.x - from.x, to.y - from.y), factor, around));
      return;
    }
    if (pointers.current.size !== 1) return;
    const touch = event.pointerType === 'touch';
    setView((current) => (touch && !touchPans(current, standalone) ? current : panBy(current, now.x - before.x, now.y - before.y)));
  };
  const onPointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointers.current.delete(event.pointerId)) return;
    if (pointers.current.size === 0) setDragging(false);
  };
  return { dragging, onPointerDown, onPointerMove, onPointerEnd };
}

// @req FR-DEC-015 AC-1 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8
/** The toolbar and the viewport of one diagram, with a view of its own. */
function DiagramSurface({ svg, standalone, touchInput, onOpenWindow }: SurfaceProps) {
  const [view, setView] = useState<MermaidView>(FITTED_VIEW);
  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const capped = heightCapApplies(view, { touchInput, standalone });

  // @req FR-DEC-015 AC-15
  /**
   * Every zoom and pan goes through here. The change that starts the height cap -- on touch input,
   * the first zoom-in from the fitted size -- is anchored to what the user was looking at. The
   * measurement only reads the page, so running the update twice gives the same view.
   */
  const changeView = useCallback<ChangeView>((change) => {
    setView((current) => {
      const next = change(current);
      const viewport = viewportRef.current;
      const capStarts = !heightCapApplies(current, { touchInput, standalone }) && heightCapApplies(next, { touchInput, standalone });
      return capStarts && viewport !== null ? viewWhenCapStarts(current, next, boxPlace(viewport)) : next;
    });
  }, [touchInput, standalone]);

  // @req FR-DEC-015 AC-15
  // The box just became the short one; the page may have been showing a part of the tall one that is gone.
  const wasCapped = useRef(capped);
  useLayoutEffect(() => {
    if (touchInput && capped && !wasCapped.current) viewportRef.current?.scrollIntoView?.({ block: 'nearest' });
    wasCapped.current = capped;
  }, [capped, touchInput]);

  /** A place on the screen, measured from the top-left of the fitted diagram. Offsets ignore the transform. */
  const pointAt = useCallback((clientX: number, clientY: number): ViewPoint => {
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (viewport === null || canvas === null) return { x: 0, y: 0 };
    const box = viewport.getBoundingClientRect();
    return { x: clientX - box.left - viewport.clientLeft - canvas.offsetLeft, y: clientY - box.top - viewport.clientTop - canvas.offsetTop };
  }, []);
  /** The middle of the viewport: what a button or a key zooms around. */
  const centre = useCallback((): ViewPoint => {
    const viewport = viewportRef.current;
    const canvas = canvasRef.current;
    if (viewport === null || canvas === null) return { x: 0, y: 0 };
    return { x: viewport.clientWidth / 2 - canvas.offsetLeft, y: viewport.clientHeight / 2 - canvas.offsetTop };
  }, []);

  // @req FR-DEC-015 AC-5 AC-7 AC-8
  // Native listeners on the viewport itself. React's wheel listener is passive and cannot keep the
  // browser from zooming the page; a key handled here stops before the decision window's own
  // native key listener, which sits on an element around this one.
  useEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return undefined;
    const onWheel = (event: WheelEvent) => {
      if (!wheelZooms(event, standalone)) return;
      event.preventDefault();
      const around = pointAt(event.clientX, event.clientY);
      changeView((current) => zoomBy(current, wheelFactor(event.deltaY), around));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.target !== viewport || keyAction(event) === null) return;
      event.preventDefault();
      event.stopPropagation();
      const around = centre();
      changeView((current) => viewAfterKey(current, event, around) ?? current);
    };
    viewport.addEventListener('wheel', onWheel, { passive: false });
    viewport.addEventListener('keydown', onKeyDown);
    return () => {
      viewport.removeEventListener('wheel', onWheel);
      viewport.removeEventListener('keydown', onKeyDown);
    };
  }, [standalone, pointAt, centre, changeView]);

  const { dragging, onPointerDown, onPointerMove, onPointerEnd } = usePointerGestures(view, standalone, changeView, pointAt);

  return (
    <div ref={rootRef} className="decision-mermaid-viewer">
      <div className="decision-mermaid-toolbar" role="toolbar" aria-label={t('decision.mermaid.toolbar')}>
        <IconButton icon="plus" label={t('decision.mermaid.zoomIn')} data-decision-mermaid-action="zoomIn" disabled={!canZoomIn(view)} onClick={() => changeView((current) => zoomIn(current, centre()))} />
        <IconButton icon="minimize" label={t('decision.mermaid.zoomOut')} data-decision-mermaid-action="zoomOut" disabled={!canZoomOut(view)} onClick={() => changeView((current) => zoomOut(current, centre()))} />
        <IconButton icon="maximize" label={t('decision.mermaid.reset')} data-decision-mermaid-action="reset" onClick={() => setView(FITTED_VIEW)} />
        {onOpenWindow !== undefined && (
          <IconButton
            icon="external"
            label={t('decision.mermaid.openWindow')}
            data-decision-mermaid-action="openWindow"
            onClick={() => {
              const root = rootRef.current;
              if (root === null) return;
              onOpenWindow({ place: root.getBoundingClientRect(), viewBox: canvasRef.current?.querySelector('svg')?.getAttribute('viewBox') ?? null });
            }}
          />
        )}
      </div>
      <div
        ref={viewportRef}
        className="decision-mermaid-viewport"
        tabIndex={0}
        role="group"
        aria-label={t('decision.mermaid.viewport')}
        data-decision-mermaid-dragging={dragging ? 'true' : 'false'}
        data-decision-mermaid-height-capped={capped ? 'true' : undefined}
        style={{ touchAction: touchActionFor(view, standalone) }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
        onLostPointerCapture={onPointerEnd}
      >
        <div ref={canvasRef} className="decision-mermaid-canvas" style={{ transform: viewTransform(view) }}>
          <DiagramSvg svg={svg} />
        </div>
      </div>
    </div>
  );
}

// @req FR-DEC-015 AC-1 AC-8 AC-9 AC-10 AC-11 AC-12
// @req SEC-DEC-002 AC-9
// @req FR-DEC-011 AC-11
/**
 * A drawn diagram in the page and, when the user asks, in one separate window as well. That window
 * shows the same SVG under the decision theme, so a theme change that brings a new SVG shows there
 * too; it closes with the diagram, with the window the diagram is in, and with the main tab.
 */
export function DecisionMermaidViewer({ svg, theme }: DecisionMermaidViewerProps) {
  const owner = useOwnerDocument();
  const { isTouchInput } = useResponsive();
  const diagramId = useId();
  const page = useRef<PopoutPage | null>(null);
  const [windowOwner, setWindowOwner] = useState<OwnerDocument | null>(null);
  const [blocked, setBlocked] = useState(false);
  // @req FR-DEC-015 AC-12: the rule of every window pop-out (FR-UIDS-028 AC-1).
  const offersWindow = popoutControls({ enabled: true, popped: false, isTouchInput }).popOut;

  const forgetWindow = useCallback(() => {
    page.current = null;
    setWindowOwner(null);
  }, []);
  const closeWindow = useCallback(() => {
    page.current?.close();
    forgetWindow();
  }, [forgetWindow]);

  // @req FR-DEC-015 AC-10
  useEffect(() => {
    const main = mainOwnerDocument().window;
    owner.window.addEventListener('pagehide', closeWindow);
    if (main !== owner.window) main.addEventListener('pagehide', closeWindow);
    return () => {
      owner.window.removeEventListener('pagehide', closeWindow);
      if (main !== owner.window) main.removeEventListener('pagehide', closeWindow);
      closeWindow();
    };
  }, [owner, closeWindow]);

  // @req FR-DEC-015 AC-8 AC-9 AC-11
  const openWindow = ({ place, viewBox }: DrawnDiagram) => {
    const open = page.current;
    if (open !== null && !open.window.closed) {
      open.window.focus();
      return;
    }
    closeWindow();
    const size = diagramWindowSize(naturalSize(viewBox), owner.window.screen);
    const opened = openPopoutPage({
      id: 'decision-mermaid-' + diagramId,
      opening: owner.window,
      home: owner.document,
      features: popupFeatures({ x: place.left, y: place.top, width: size.width, height: size.height }, owner.window),
      title: t('decision.mermaid.windowTitle'),
      onReady: setWindowOwner,
      // A window that reloaded or navigated is closed as well: its page is empty now.
      onClosed: closeWindow,
    });
    setBlocked(opened === null);
    if (opened === null) return;
    page.current = opened;
    opened.checkReady();
    opened.window.focus();
  };

  return (
    <>
      <DiagramSurface svg={svg} standalone={false} touchInput={isTouchInput} onOpenWindow={offersWindow ? openWindow : undefined} />
      {blocked && <p className="decision-mermaid-notice" role="status">{t('decision.mermaid.windowBlocked')}</p>}
      {windowOwner !== null && createPortal(
        <OwnerDocumentContext.Provider value={windowOwner}>
          <div className="decision-mermaid-window" data-decision-theme={theme}>
            <DiagramSurface svg={svg} standalone touchInput={isTouchInput} />
          </div>
        </OwnerDocumentContext.Provider>,
        windowOwner.document.body,
      )}
    </>
  );
}
