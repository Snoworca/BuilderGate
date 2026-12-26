// FR-DEC-003: the decision window. One component tree for every surface (AC-14): in a modeless
// WindowDialog that can go out into a separate browser window, or filling a page or a phone screen.
// The request is data drawn by BuilderGate, never HTML of the agent (AC-1). The user's in-progress
// choices live here and are saved as the server draft on each change (AC-9); a reread replaces only
// the server record (AC-10).
// FR-DEC-007: the summary shows what will be typed and where, a banner shows the delivery once decided, and a
// target picker lets the user type the result into another session or only record it.
// FR-DEC-013: a decision whose delivery ended can be decided again as a correction, and a request replaced by a
// new one says so with a link to it.
// FR-DEC-014: Fill with recommendations, a table of contents with folded chosen cards for long requests, and
// keyboard shortcuts that act only while the focus is inside the window.
// FR-DEC-010: on a phone or touch device the view fills the screen and pages through the items one at a time, with a
// bottom bar whose Next becomes View summary and then Decide; every item stays in the tree, only hidden.
// FR-DEC-011: every surface draws in the decision theme, light or dark on its own, toggled from its header.
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { activeLanguage, t, type MessageKey } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon.tsx';
import { IconButton } from '../common/IconButton';
import { IconToggleButton } from '../common/IconToggleButton';
import { WindowDialog, type WindowPopoutOptions } from '../dialog/WindowDialog';
import { Button, Chip } from '../ui';
import type { ChipTone } from '../ui';
import { useResponsive } from '../../hooks/useResponsive';
import { useStageRect } from '../../hooks/useStageRect';
import { measureStage } from '../../hooks/useStageRect.ts';
import { toggleMaximize, type EditorWindowPlacementState } from '../editor/editorWindowPlacement.ts';
import { MovableWindowContext, OwnerDocumentContext, mainOwnerDocument } from '../popout/ownerDocument.ts';
import { usePoppedWindow } from '../popout/popoutStore.ts';
import { DecisionDeliveryBanner, showsDeliveryBar } from './DecisionDeliveryBanner.tsx';
import { DecisionHtmlBackground } from './DecisionHtmlBackground.tsx';
import { decisionBackgroundHtmlOf, decisionHtmlScriptsAlways } from './decisionHtmlFrame.ts';
import { useDecisionStoredFlag } from './decisionStoredFlag.ts';
import { DecisionExportButton, DecisionExportLine, useDecisionExport } from './DecisionExportButton.tsx';
import { DECISION_RESULT_TOO_LARGE, collectMermaidSources, isResultFileTooLarge } from './decisionExportModel.ts';
import { DecisionImportPanel, readFileText } from './DecisionImportPanel.tsx';
import type { DecisionExplainActions } from './DecisionExplanationThread.tsx';
import { DecisionChangeLines, DecisionChangeMark, DecisionItemCard } from './DecisionItemCard.tsx';
import { DecisionList, useDecisionListOpen, type DecisionListBatch } from './DecisionList.tsx';
import { closeDecisionList, showAllDecisions, type DecisionListClient, type DecisionListSource } from './decisionListModel.ts';
import { readDecisionLastSurface, rememberDecisionSurface } from './decisionSurfaceMemory.ts';
import { decisionDockBadge, decisionDockOpenPlace, decisionDockStore, decisionDocked, useDecisionDockState, type DecisionDockView } from './decisionDockModel.ts';
import { revealSideDockPanel, sideDockStore } from '../sideDock/sideDockModel.ts';
import { useSideDockPanel } from '../sideDock/sideDockPanels.ts';
import { decisionTabKeyTarget, decisionTabLabel } from './decisionTabsModel.ts';
import { DecisionMarkdown } from './DecisionMarkdown.tsx';
import { DecisionDecideBar, DecisionSummary } from './DecisionSummary.tsx';
import { DecisionToc, type DecisionTocEntry } from './DecisionToc.tsx';
import { decisionShortcut, isTextField, itemAfter, nextUnansweredItem, type DecisionShortcut } from './decisionKeyboard.ts';
import {
  answerOf,
  answeredCount,
  arrivedExplanationItems,
  chosenAnswers,
  choicesFromAnswers,
  choicesWithNewerDraft,
  createDraftSaver,
  deliveredFromThisScreen,
  explanationAnswerKey,
  fillWithRecommendations,
  pickOption,
  pruneRemovedOptions,
  EMPTY_CHOICE,
  firstUnanswered,
  DECISION_IMPORT_BY_USER,
  isDecidedElsewhere,
  isUnanswered,
  isUnreadExplanation,
  NO_EXPLANATIONS,
  offersDecideAgain,
  offersExplainMore,
  readDecisionDocument,
  unreadExplanationItems,
  waitingExplanationItems,
  type DecisionAnswerInput,
  type DecisionAnswerRecord,
  type DecisionBackgroundFrame,
  type DecisionBodyChange,
  type DecisionCallResult,
  type DecisionChoice,
  type DecisionClient,
  type DecisionDeliveryAction,
  type DecisionDeliveryView,
  type DecisionDocItem,
  type DecisionExplanationView,
  type DecisionExplanationsResult,
  type DecisionListRow,
  type DecisionRecord,
  type DecisionStatus,
  type DecisionTargetCandidate,
  type DecisionVersionEntry,
  type DraftSaver,
} from './decisionModel.ts';
import { isDeliveryTargetGone, rankDecisionTargets } from './decisionTargetModel.ts';
import { DECISION_LIST_DIALOG_ID, DECISION_WINDOW_DIALOG_ID, activateDecisionTab, closeAllDecisions, closeDecision, requestDecisionFocus, setDecisionWindowCloser, takeDecisionFocusRequest, useActiveDecision, useDecisionFocusRequest, useOpenDecisions, useUnseenDecisions, decisionWindowDialogId, openDecision, openDecisionBatch, showDecisionList, takeDecisionImport, useDecisionListInFront, useDecisionRereadToken, useOpenedInsteadOfList, usePendingDecisionImport } from './decisionWindowStore.ts';
import type { DecisionTheme } from './decisionTheme.ts';
import { DecisionThemeContext, useDecisionTheme } from './useDecisionTheme.ts';
import './DecisionWindow.css';

import { decisionSurfaceFor, type DecisionSurface } from './decisionSurface.ts';
export { decisionSurfaceFor, type DecisionSurface };

export interface DecisionWindowProps {
  id: string;
  surface: DecisionSurface;
  client: DecisionClient;
  onClose: () => void;
  /** Brings the terminal of a session forward (FR-DEC-007 AC-3); without it Go to terminal is disabled. */
  onGoToTerminal?: (sessionKey: string) => void;
  /** FR-DEC-019 AC-7: the other results Send all would send; without it the delivery bar shows no link to it. */
  batchOthers?: number;
  /** FR-DEC-020: drawn as one tab of the decision window instead of in a window of its own. */
  tab?: DecisionTabSlot;
}

/** How a request is drawn as a tab of the decision window (FR-DEC-020). */
export interface DecisionTabSlot {
  /** This request is the shown tab; the others stay mounted, hidden. */
  active: boolean;
  /** Whether the window has more than one tab, so the view is one of a tab strip's panels. */
  strip: boolean;
  /** Where the shown tab draws its title bar actions. */
  actionsHost: HTMLElement | null;
  /** Closes this tab; the last one closes the window as its close button does. */
  close: () => void;
  panelId: string;
  tabId: string;
  /** A tab closed while the focus was in the tab strip: the window puts the focus on the tab now shown, not the view. */
  stripFocused?: boolean;
  /** FR-DEC-021 AC-1 AC-2: the element the keys of the window are heard on; it changes when the tabs move between the window and the dock. */
  keyHost?: HTMLElement | null;
}

/** The element of a decision surface that hears its keys and holds the focus for it: the dock, or the window. */
function decisionKeyHostOf(element: HTMLElement): HTMLElement | null {
  return element.closest<HTMLElement>('[data-decision-key-host], .window-dialog-surface');
}

const STATUS_LABEL = {
  pending: 'decision.status.pending',
  decided: 'decision.status.decided',
  cancelled: 'decision.status.cancelled',
  dismissed: 'decision.status.dismissed',
  superseded: 'decision.status.superseded',
} satisfies Record<DecisionStatus, MessageKey>;

const STATUS_TONE = {
  pending: 'warn',
  decided: 'ok',
  cancelled: 'neutral',
  dismissed: 'neutral',
  superseded: 'neutral',
} satisfies Record<DecisionStatus, ChipTone>;

/** FR-DEC-014 AC-3: from this many items the window shows a table of contents and folds chosen cards. */
const TOC_MIN_ITEMS = 6;

const DEFAULT_RECT = { x: 160, y: 72, width: 760, height: 720 };
const MIN_SIZE = { width: 420, height: 360 };
const FLOATING: EditorWindowPlacementState = { placement: 'floating', placementBeforeStage: null, floatingRect: null };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** FR-DEC-012 AC-7: how long the arrival strip stays. */
const ARRIVAL_STRIP_MS = 8000;

// @req FR-DEC-012 AC-7
/** Whether a card is out of the visible part of the window it scrolls in. */
function isOffscreen(card: HTMLElement | undefined): boolean {
  if (card === undefined) return true;
  const rect = card.getBoundingClientRect();
  const scroller = card.closest<HTMLElement>('.decision-view');
  const view = scroller?.getBoundingClientRect() ?? { top: 0, bottom: card.ownerDocument.defaultView?.innerHeight ?? 0 };
  return rect.bottom <= view.top || rect.top >= view.bottom;
}

/** The request time in the UI language (FR-I18N-008), or as stored when it is not a date. */
function formatRequestTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(activeLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

const allowDrop = (event: DragEvent<HTMLElement>) => { event.preventDefault(); };

// @req FR-DEC-003 AC-8
/** The hint an unanswered item shows: the min of a multiple item that has fewer, else the empty hint. */
function hintFor(item: DecisionDocItem, choice: DecisionChoice): string {
  if (item.type === 'multiple' && item.min !== null && answeredCount(choice) > 0 && !choice.later) return t('decision.item.minHint', { min: item.min });
  return t('decision.item.emptyHint');
}

// @req FR-DEC-003 AC-1 AC-2 AC-7 AC-8 AC-9 AC-10 AC-11 AC-14 AC-15
// @req FR-DEC-004 AC-1
// @req FR-DEC-007 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7
// @req FR-DEC-013 AC-1 AC-2 AC-4 AC-6
// @req FR-DEC-014 AC-1 AC-3 AC-4 AC-5
// @req FR-DEC-010 AC-5
export function DecisionWindow({ id, surface, client, onClose, onGoToTerminal, batchOthers, tab }: DecisionWindowProps) {
  const [record, setRecord] = useState<DecisionRecord | null>(null);
  // @req FR-DEC-020 AC-4: as a tab, the shortcuts and the close act on this request only, and only while it is shown.
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const frameTheme = useContext(DecisionThemeContext);
  // @req SEC-DEC-004 AC-6 AC-7: Allow this time lasts while this window is open; Always allow is the browser's choice.
  const [scriptsAllowedOnce, setScriptsAllowedOnce] = useState(false);
  const [scriptsAlwaysAllowed, setScriptsAlwaysAllowed] = useDecisionStoredFlag(decisionHtmlScriptsAlways);
  // @req SEC-DEC-004 AC-1: the frame addresses this window was issued; fresh ones when the scripts choice changes, so none has expired.
  // The scripts choice is the one the addresses were issued for, so the frame changes once, to fresh addresses.
  const [htmlFrame, setHtmlFrame] = useState<{ frame: DecisionBackgroundFrame; scripts: boolean } | null>(null);
  /** Bumped when a frame drawn again asks for fresh addresses. */
  const [frameIssue, setFrameIssue] = useState(0);
  const reissueFrame = useCallback(() => setFrameIssue((issue) => issue + 1), []);
  const [choices, setChoices] = useState<DecisionChoice[] | null>(null);
  const [elsewhere, setElsewhere] = useState(false);
  const [hintItem, setHintItem] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [delivery, setDelivery] = useState<DecisionDeliveryView | null>(null);
  /** When the delivery was read, so the elapsed wait counts on between reads. */
  const [deliveryReadAt, setDeliveryReadAt] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  // @req FR-DEC-008 AC-6: opened instead of the list, the window leads to the whole list.
  const insteadOfList = useOpenedInsteadOfList(id);
  const [targets, setTargets] = useState<DecisionTargetCandidate[]>([]);
  const [correcting, setCorrecting] = useState(false);
  /** FR-DEC-007 AC-24: the user decided on this screen, so the delivery bar takes the focus as it appears. */
  const [focusDeliveryBar, setFocusDeliveryBar] = useState(false);
  /** FR-DEC-007 AC-1: the server preview of the correction being decided again; null until it comes. */
  const [correctionPreview, setCorrectionPreview] = useState<string | null>(null);
  const correctionPreviewSeqRef = useRef(0);
  /** FR-DEC-007 AC-30 AC-31: the additional request being written, read from the server on opening, on Fill with this and when Decide again starts. */
  const [overallNote, setOverallNote] = useState('');
  const overallNoteRef = useRef('');
  /** FR-DEC-014 AC-3: the item the user is on, whose card stays open; null until the user goes to one. */
  const [activeItem, setActiveItem] = useState<number | null>(null);
  /** FR-DEC-013 AC-2: the revision of the decision being decided again, sent as expectedRevision; null when not correcting. */
  const correctingRef = useRef<number | null>(null);
  const deliverySeqRef = useRef(0);

  const clientRef = useRef(client);
  useEffect(() => { clientRef.current = client; });
  const recordRef = useRef<DecisionRecord | null>(null);
  const choicesRef = useRef<DecisionChoice[] | null>(null);
  /** This screen showed the request pending, so a decision it did not make was made elsewhere. */
  const sawPendingRef = useRef(false);
  /** When this screen's own submit was decided; a decision at any other time was made elsewhere. */
  const ownDecidedAtRef = useRef<string | null>(null);
  /** A submit of this screen is on its way: the choices are locked and a decision seen meanwhile is not elsewhere. */
  const submittingRef = useRef(false);
  /** The answers of this screen's last submit that no reply confirmed; a decision with them is this screen's. */
  const lastSubmittedRef = useRef<DecisionAnswerInput[] | null>(null);
  /** Bumped by every answer that carries a record, so a read sent before it cannot overwrite it. */
  const readSeqRef = useRef(0);
  const cardRefs = useRef(new Map<number, HTMLElement>());

  // @req FR-DEC-012 AC-7 AC-8
  /** The request's explanation questions, read with the request on every change it is told of; null until first read. */
  const explainClient = client.explanation;
  const [explanations, setExplanations] = useState<readonly DecisionExplanationView[] | null>(null);
  const explanationsRef = useRef<readonly DecisionExplanationView[] | null>(null);
  const explanationSeqRef = useRef(0);
  /** FR-DEC-012 AC-7: the items out of view that just got an answer. */
  const [arrived, setArrived] = useState<number[]>([]);
  /**
   * FR-DEC-012 AC-7 AC-8: the items whose answer came out of view and that the user has not gone to yet (View, the table of
   * contents, the phone steps or scrolling). Their answers are not seen, so the request is not marked read; this outlives the strip.
   */
  const [unvisited, setUnvisited] = useState<readonly number[]>([]);
  const takeExplanations = useCallback((list: readonly DecisionExplanationView[]) => {
    explanationSeqRef.current += 1;
    const fresh = arrivedExplanationItems(explanationsRef.current, list).filter((no) => isOffscreen(cardRefs.current.get(no)));
    explanationsRef.current = list;
    setExplanations(list);
    if (fresh.length > 0) {
      setArrived(fresh);
      setUnvisited((before) => [...new Set([...before, ...fresh])]);
    }
  }, []);
  // @req FR-DEC-012 AC-8: an item scrolled into view is visited.
  const noteScrolled = useCallback(() => {
    setUnvisited((before) => {
      const still = before.filter((no) => isOffscreen(cardRefs.current.get(no)));
      return still.length === before.length ? before : still;
    });
  }, []);
  const readExplanations = useCallback(() => {
    if (explainClient === undefined) return;
    const seq = ++explanationSeqRef.current;
    explainClient.list(id).then((result) => {
      if (seq === explanationSeqRef.current && result.ok) takeExplanations(result.explanations);
    }, () => undefined);
  }, [explainClient, id, takeExplanations]);

  const doc = useMemo(() => readDecisionDocument(record?.request), [record?.request]);

  // @req FR-DEC-010 AC-5
  /** The phone view shows one step at a time: an item, or after the last item the summary. */
  const paged = surface === 'mobile';
  const [step, setStep] = useState(0);
  const summaryStep = doc.items.length;
  const currentStep = Math.min(step, summaryStep);

  // @req FR-DEC-007 AC-1 AC-3 AC-4
  /** The delivery and, while pending, the server preview of the draft. */
  const showDelivery = useCallback((next: DecisionDeliveryView) => {
    setDelivery(next);
    setDeliveryReadAt(Date.now());
  }, []);
  /** A delivery that came with an answer; a read sent before it cannot overwrite it, and a later read wins over an earlier one. */
  const takeDelivery = useCallback((next: DecisionDeliveryView) => {
    deliverySeqRef.current += 1;
    showDelivery(next);
  }, [showDelivery]);
  const readDelivery = useCallback(() => {
    const seq = ++deliverySeqRef.current;
    clientRef.current.delivery(id).then((result) => {
      if (seq === deliverySeqRef.current && result.ok) showDelivery(result.delivery);
    }, () => undefined);
  }, [id, showDelivery]);

  // @req FR-DEC-007 AC-4 AC-7
  /** The sessions the target picker can offer, read again with the request so a recovered session shows up. */
  const targetSeqRef = useRef(0);
  const readTargets = useCallback(() => {
    const seq = ++targetSeqRef.current;
    clientRef.current.targets().then((listed) => { if (seq === targetSeqRef.current) setTargets(listed); }, () => undefined);
  }, []);
  useEffect(() => () => { targetSeqRef.current += 1; }, []);

  // @req FR-DEC-007 AC-3: the elapsed wait counts on while the delivery waits.
  const waiting = delivery?.state === 'waiting';
  useEffect(() => {
    if (!waiting) return undefined;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [waiting]);

  // @req SEC-DEC-004 AC-1 AC-7: fresh frame addresses for this window, and again when the scripts choice changes.
  const backgroundHtml = record === null ? null : decisionBackgroundHtmlOf(record.request);
  const scriptsWanted = scriptsAllowedOnce || scriptsAlwaysAllowed;
  useEffect(() => {
    if (backgroundHtml === null) {
      setHtmlFrame(null);
      return undefined;
    }
    let current = true;
    Promise.resolve()
      .then(() => clientRef.current.backgroundFrame(id))
      .then((issued) => { if (current && issued.ok) setHtmlFrame(issued.frame === null ? null : { frame: issued.frame, scripts: scriptsWanted }); }, () => undefined);
    return () => { current = false; };
  }, [id, backgroundHtml, scriptsWanted, frameIssue]);

  const putChoices = useCallback((next: DecisionChoice[]) => {
    choicesRef.current = next;
    setChoices(next);
  }, []);
  const putOverallNote = useCallback((next: string) => {
    overallNoteRef.current = next;
    setOverallNote(next);
  }, []);

  // @req FR-DEC-003 AC-10
  /** The newest answer read from the server per item, to tell an answer of another device from one of this screen. */
  const knownDraftRef = useRef(new Map<number, DecisionAnswerRecord>());
  const takeNewerDraft = useCallback((read: DecisionRecord) => {
    const current = choicesRef.current;
    if (current === null || read.status !== 'pending' || recordRef.current?.status !== 'pending' || submittingRef.current) return;
    const next = choicesWithNewerDraft(readDecisionDocument(read.request), current, knownDraftRef.current, read.draft);
    if (next !== current) putChoices([...next]);
  }, [putChoices]);

  // @req FR-DEC-003 AC-7 AC-9 AC-10 AC-11
  /** Takes a server record: the choices are read from it once, then newer answers of other devices and the answers of a request no longer pending replace them. */
  const applyRecord = useCallback((read: DecisionRecord) => {
    // A reread of an unchanged request keeps the request object, so the parsed document, its
    // references and the card callbacks stay the same and no agent markdown is parsed again.
    const previous = recordRef.current;
    const next = previous !== null && JSON.stringify(previous.request) === JSON.stringify(read.request) ? { ...read, request: previous.request } : read;
    const nextDoc = readDecisionDocument(next.request);
    if (next.status === 'pending') sawPendingRef.current = true;
    const trace = {
      sawPending: sawPendingRef.current,
      submitting: submittingRef.current,
      ownDecidedAt: ownDecidedAtRef.current,
      lastSubmitted: lastSubmittedRef.current,
    };
    const decidedElsewhere = isDecidedElsewhere(next, trace);
    if (!decidedElsewhere && isDecidedElsewhere(next, { ...trace, lastSubmitted: null })) {
      // The decision of a submit whose reply was lost: it is this screen's, so its failure goes.
      ownDecidedAtRef.current = next.decidedAt;
      lastSubmittedRef.current = null;
      setError(null);
    }
    recordRef.current = next;
    setRecord(next);
    setElsewhere(decidedElsewhere);
    // @req FR-DEC-007 AC-24: only a decision of this screen moves the focus to the delivery bar.
    if (decidedElsewhere) setFocusDeliveryBar(false);
    setLoadError(null);
    // @req FR-DEC-013 AC-2: a correction ends once the decision it corrects is no longer the current one.
    if (correctingRef.current !== null && (next.status !== 'decided' || next.revision !== correctingRef.current)) {
      correctingRef.current = null;
      setCorrecting(false);
    }
    if (choicesRef.current === null) {
      knownDraftRef.current = new Map(next.draft.map((answer) => [answer.itemNo, answer]));
      putChoices(choicesFromAnswers(nextDoc, next.status === 'pending' || next.answers.length === 0 ? next.draft : next.answers));
      // @req FR-DEC-007 AC-30: the note saved before shows again when the window opens.
      putOverallNote(next.overallNote ?? '');
    } else if (next.status !== 'pending' && next.answers.length > 0 && correctingRef.current === null) {
      putChoices(choicesFromAnswers(nextDoc, next.answers));
    } else takeNewerDraft(next);
    // @req FR-DEC-026 AC-10: an option the agent removed leaves the choices on screen and the draft waiting to be saved.
    if (next.status === 'pending' && choicesRef.current !== null) {
      const pruned = pruneRemovedOptions(nextDoc, choicesRef.current);
      if (pruned.removed.length > 0) {
        putChoices(pruned.choices);
        for (const { itemNo, keys } of pruned.removed) saverRef.current?.forgetOptions(itemNo, keys);
      }
    }
  }, [putChoices, putOverallNote, takeNewerDraft]);

  // @req FR-DEC-003 AC-9 AC-11
  /** The answer to a submit, or a refused draft save: a refusal that carries the current state shows that state. */
  const takeAnswer = useCallback((result: DecisionCallResult) => {
    if (result.ok || result.decision) readSeqRef.current += 1;
    if (result.ok) {
      setError(null);
      applyRecord(result.decision);
      return;
    }
    if (result.decision) applyRecord(result.decision);
    else setError(result.message);
  }, [applyRecord]);

  // @req FR-DEC-016 AC-1 AC-3 AC-8
  /** The export of this request as one file: every mermaid source is drawn again for it, in the theme of the surface. */
  const { isTouchInput } = useResponsive();
  const exporter = useDecisionExport({
    id,
    client: () => clientRef.current,
    sources: () => collectMermaidSources(readDecisionDocument(recordRef.current?.request), explanationsRef.current ?? NO_EXPLANATIONS),
    isTouchInput,
  });

  // @req FR-DEC-018 AC-1 AC-4 AC-7
  /** The import panel while it is open: the text a dropped file brought, and whether it opens on the waiting result. */
  const [importPanel, setImportPanel] = useState<{ key: number; text: string; preview: boolean; problemCode: string | null } | null>(null);
  const openImport = useCallback((text: string, preview: boolean, problemCode: string | null = null) => {
    setImportPanel((before) => ({ key: (before?.key ?? 0) + 1, text, preview, problemCode }));
  }, []);
  const closeImport = useCallback(() => setImportPanel(null), []);
  // @req FR-MSG-039 AC-9: a result file from a room fills the import panel; the unchanged import and Decide do the rest.
  const pendingImport = usePendingDecisionImport(id);
  useEffect(() => {
    if (pendingImport === null) return;
    openImport(pendingImport.text, false);
    takeDecisionImport(id, pendingImport.n);
  }, [pendingImport, id, openImport]);
  /** Reads the request again after the server took a result, so the preview shows what the server keeps. */
  const rereadRecord = useCallback(() => {
    const seq = ++readSeqRef.current;
    clientRef.current.get(id).then((result) => {
      if (seq === readSeqRef.current && result.decision) applyRecord(result.decision);
    }, () => undefined);
  }, [id, applyRecord]);
  /** A state that came with a refused import; a read sent before it cannot overwrite it. */
  const takeImportState = useCallback((decision: DecisionRecord) => {
    readSeqRef.current += 1;
    applyRecord(decision);
  }, [applyRecord]);
  /** Fill with this: the server copies the result into the draft and the form shows it; deciding stays with Decide. */
  const fillImport = useCallback(async () => {
    const result = await clientRef.current.fillImport(id);
    takeAnswer(result);
    if (result.ok) {
      putChoices(choicesFromAnswers(readDecisionDocument(result.decision.request), result.decision.draft));
      putOverallNote(result.decision.overallNote ?? '');
    }
    return result;
  }, [id, takeAnswer, putChoices, putOverallNote]);
  const discardImport = useCallback(() => {
    clientRef.current.discardImport(id).then(takeAnswer, () => undefined);
  }, [id, takeAnswer]);
  /** A file dropped on the window opens the panel with its text; only a pending request takes a result. */
  const dropResult = useCallback((event: DragEvent<HTMLElement>) => {
    const file = event.dataTransfer?.files?.[0];
    if (!file || recordRef.current?.status !== 'pending') return;
    event.preventDefault();
    // @req FR-DEC-018 AC-2: a file above the limit is refused by its size and is not read.
    if (isResultFileTooLarge(file)) {
      openImport('', false, DECISION_RESULT_TOO_LARGE);
      return;
    }
    readFileText(file).then((text) => openImport(text, false), () => undefined);
  }, [openImport]);

  // @req FR-DEC-003 AC-9
  /** The one draft saver of this window, so one draft request goes at a time; draftSaver makes it. */
  const saverRef = useRef<DraftSaver | null>(null);

  // @req FR-DEC-003 AC-10 AC-12: read on open and again whenever the server announces a change of this request.
  const rereadToken = useDecisionRereadToken(id);
  useEffect(() => {
    const seq = ++readSeqRef.current;
    readDelivery();
    readTargets();
    clientRef.current.get(id).then((result) => {
      if (seq !== readSeqRef.current) return;
      if (result.decision) applyRecord(result.decision);
      // A draft save that failed while the server was out of reach goes once more (AC-9).
      if (recordRef.current?.status === 'pending' && !submittingRef.current) saverRef.current?.retry();
      if (!result.ok && recordRef.current === null) setLoadError(result.message);
    }, (failure: unknown) => {
      if (seq === readSeqRef.current && recordRef.current === null) setLoadError(messageOf(failure));
    });
  }, [id, rereadToken, applyRecord, readDelivery, readTargets]);

  // @req FR-DEC-012 AC-7: the answers come with every change the server tells of, without a reload.
  useEffect(() => { readExplanations(); }, [rereadToken, readExplanations]);

  // @req FR-DEC-012 AC-8: shown with its answers, the request marks them read, which clears the dots everywhere.
  /** The unread answers already marked, so answers the server still reports unread are not marked again and again. */
  const markedUnreadRef = useRef('');
  /** Whether the tab is shown; an answer that came while it was hidden is marked read once it is shown again. */
  const [tabShown, setTabShown] = useState(() => document.visibilityState !== 'hidden');
  useEffect(() => {
    const follow = () => setTabShown(document.visibilityState !== 'hidden');
    document.addEventListener('visibilitychange', follow);
    return () => document.removeEventListener('visibilitychange', follow);
  }, []);
  /** The item the phone view shows; null on the other surfaces, which show every item. */
  const shownItem = paged ? Math.min(step, doc.items.length) + 1 : null;
  /** The unread answers the user has had on screen; the server marks a request's answers together, so only once all were seen. */
  const seenAnswersRef = useRef(new Set<string>());
  useEffect(() => {
    if (explainClient === undefined || explanations === null || !tabShown) return;
    const unreadEntries = explanations.filter(isUnreadExplanation);
    const keysOf = (entry: DecisionExplanationView) => entry.answers.map((answer) => explanationAnswerKey(entry, answer.seq));
    for (const entry of unreadEntries) {
      const inView = (shownItem === null || entry.itemNo === shownItem) && !unvisited.includes(entry.itemNo);
      if (inView) for (const key of keysOf(entry)) seenAnswersRef.current.add(key);
    }
    const unreadKeys = unreadEntries.flatMap(keysOf);
    if (unreadKeys.length === 0 || unreadKeys.some((key) => !seenAnswersRef.current.has(key))) return;
    const unread = unreadKeys.join(' ');
    if (unread === markedUnreadRef.current) return;
    markedUnreadRef.current = unread;
    /** A mark that did not reach the server is tried again the next time the answers are shown. */
    const retry = () => { if (markedUnreadRef.current === unread) markedUnreadRef.current = ''; };
    /** D-095: only the answers shown are marked; one stored while the mark is on its way keeps its dot. */
    const answeredThrough = unreadEntries.flatMap((entry) => entry.answers.map((answer) => answer.answeredAt)).reduce((latest, at) => (at > latest ? at : latest), '');
    explainClient.markRead(id, answeredThrough).then((result) => { if (result.ok) takeExplanations(result.explanations); else retry(); }, retry);
  }, [explainClient, explanations, id, takeExplanations, tabShown, shownItem, unvisited]);

  // @req FR-DEC-012 AC-7
  useEffect(() => {
    if (arrived.length === 0) return undefined;
    const timer = setTimeout(() => setArrived([]), ARRIVAL_STRIP_MS);
    return () => clearTimeout(timer);
  }, [arrived]);

  // @req FR-DEC-007 AC-1
  // @req FR-DEC-013 AC-3
  /** Asks the server what Decide again would type for these choices; a later answer wins over an earlier one. */
  const readCorrectionPreview = useCallback((current: readonly DecisionChoice[]) => {
    const expectedRevision = correctingRef.current;
    const seq = ++correctionPreviewSeqRef.current;
    if (expectedRevision === null) return;
    const answers = doc.items.map((item, index) => answerOf(item, current[index] ?? EMPTY_CHOICE));
    clientRef.current.correctionPreview(id, { answers, uiLang: activeLanguage(), expectedRevision, overallNote: overallNoteRef.current }).then((result) => {
      if (seq === correctionPreviewSeqRef.current) setCorrectionPreview(result.ok ? result.previewText : null);
    }, () => {
      if (seq === correctionPreviewSeqRef.current) setCorrectionPreview(null);
    });
  }, [doc, id]);

  const readOnly = record === null || (record.status !== 'pending' && !correcting);
  const locked = readOnly || busy;

  // @req FR-DEC-003 AC-9
  // @req FR-DEC-007 AC-30
  /** Made on the first change: the item answers and the overall note go to the draft through this one saver. */
  const draftSaver = useCallback((): DraftSaver => {
    // An accepted draft echoes the pending state the screen already shows, so it neither replaces the
    // record nor cancels a reread; only a refusal carries newer state (AC-10, AC-11). A refused or
    // failed save keeps its answers for the next one, so the error clears only once they are saved.
    saverRef.current ??= createDraftSaver(async (answers, note) => {
      const result = await clientRef.current.saveDraft(id, { answers, uiLang: activeLanguage(), ...(note === undefined ? {} : { overallNote: note }) });
      if (result.ok) {
        setError(null);
        takeNewerDraft(result.decision);
        // @req FR-DEC-007 AC-1: the preview follows the saved draft, as the server formats it.
        readDelivery();
      } else takeAnswer(result);
      return result.ok;
    }, (failure) => setError(messageOf(failure)));
    return saverRef.current;
  }, [id, takeAnswer, takeNewerDraft, readDelivery]);

  // @req FR-DEC-003 AC-9
  // @req FR-DEC-013 AC-2
  // @req FR-DEC-014 AC-1
  /** Puts the new choices of some items on screen and saves each as the draft; false when the choices cannot change now. */
  const applyChanges = useCallback((updates: ReadonlyArray<readonly [DecisionDocItem, DecisionChoice]>): boolean => {
    const current = choicesRef.current;
    const correction = correctingRef.current !== null;
    if (current === null || updates.length === 0 || (recordRef.current?.status !== 'pending' && !correction) || submittingRef.current) return false;
    const next = [...current];
    for (const [item, choice] of updates) next[item.no - 1] = choice;
    putChoices(next);
    setHintItem((shown) => (updates.some(([item]) => item.no === shown) ? null : shown));
    // A correction is sent whole by its Decide; until then the draft stays the earlier decision, and only its preview is read.
    if (correction) {
      readCorrectionPreview(next);
      return true;
    }
    const saver = draftSaver();
    for (const [item, choice] of updates) void saver.save(answerOf(item, choice));
    return true;
  }, [putChoices, draftSaver, readCorrectionPreview]);

  // @req FR-DEC-007 AC-30 AC-31
  /** The additional request: saved as overallNote of the draft, or during Decide again read into its preview. */
  const changeOverallNote = useCallback((next: string) => {
    const correction = correctingRef.current !== null;
    if ((recordRef.current?.status !== 'pending' && !correction) || submittingRef.current) return;
    putOverallNote(next);
    if (correction) {
      if (choicesRef.current !== null) readCorrectionPreview(choicesRef.current);
      return;
    }
    void draftSaver().saveOverallNote(next);
  }, [putOverallNote, draftSaver, readCorrectionPreview]);

  // @req FR-DEC-014 AC-3: the item the user answers becomes the one whose card stays open.
  const change = useCallback((item: DecisionDocItem, next: DecisionChoice) => {
    if (applyChanges([[item, next]])) setActiveItem(item.no);
  }, [applyChanges]);

  /** Brings an item's card into view and gives it the focus. */
  const focusCard = useCallback((no: number) => {
    const card = cardRefs.current.get(no);
    card?.scrollIntoView?.({ block: 'nearest' });
    card?.focus({ preventScroll: true });
  }, []);

  // @req FR-DEC-014 AC-3 AC-4
  // @req FR-DEC-010 AC-5
  /** Goes to an item: its card opens, comes into view and takes the focus; the phone view turns to its step. */
  const goToItem = useCallback((no: number) => {
    setActiveItem(no);
    setUnvisited((before) => (before.includes(no) ? before.filter((other) => other !== no) : before));
    if (paged) setStep(no - 1);
    focusCard(no);
  }, [focusCard, paged]);

  // @req FR-DEC-010 AC-5
  /** Previous or Next on the phone bar: an item step goes to that item, the step after the last item is the summary. */
  const goToStep = useCallback((next: number) => {
    if (next < summaryStep) goToItem(Math.max(0, next) + 1);
    else setStep(summaryStep);
  }, [goToItem, summaryStep]);

  /** The element the window's keys are listened on: the dialog surface around the view, else the view's own surface. */
  const keyHostRef = useRef<HTMLElement | null>(null);
  /** The element this view is drawn in: its surface, or its panel as a tab of the decision window. */
  const viewRootRef = useRef<HTMLElement | null>(null);

  // @req FR-DEC-014 AC-1 AC-4
  /** Fills, then keeps the focus in the window, which the vanished Fill button would drop: on the first item still empty, else on Decide. */
  const fillRecommended = useCallback(() => {
    const current = choicesRef.current;
    if (current === null) return;
    const result = fillWithRecommendations(doc, current);
    if (!applyChanges(result.filled.map((no) => [doc.items[no - 1], result.choices[no - 1]] as const))) return;
    const empty = firstUnanswered(doc, result.choices);
    if (empty !== null) goToItem(empty);
    else if (paged) setStep(doc.items.length);
    // @req FR-DEC-020 AC-4: as a tab, the window holds every tab's Decide; this tab's own is in its panel.
    else (tabRef.current !== undefined ? viewRootRef.current : keyHostRef.current)?.querySelector<HTMLElement>('.decision-decide')?.focus();
  }, [doc, applyChanges, goToItem, paged]);

  // @req FR-DEC-003 AC-9: one onChange and cardRef per item for the request, so a memoized card that did not change is not drawn again.
  const itemCallbacks = useMemo(() => new Map(doc.items.map((item) => [item.no, {
    onChange: (next: DecisionChoice) => change(item, next),
    onExpand: () => goToItem(item.no),
    cardRef: (element: HTMLElement | null) => {
      if (element) cardRefs.current.set(item.no, element);
      else cardRefs.current.delete(item.no);
    },
  }])), [doc, change, goToItem]);

  // @req FR-DEC-003 AC-8 AC-15
  // @req FR-DEC-007 AC-2
  const decide = useCallback(async () => {
    const current = choicesRef.current;
    const expectedRevision = correctingRef.current;
    if (current === null || (recordRef.current?.status !== 'pending' && expectedRevision === null) || submittingRef.current) return;
    const first = firstUnanswered(doc, current);
    if (first !== null) {
      setHintItem(first);
      // @req FR-DEC-012 AC-8: going to the item through goToItem shows its answer, so it counts as visited.
      goToItem(first);
      return;
    }
    setHintItem(null);
    setBusy(true);
    submittingRef.current = true;
    const answers = doc.items.map((item, index) => answerOf(item, current[index] ?? EMPTY_CHOICE));
    lastSubmittedRef.current = answers;
    // @req FR-DEC-026 AC-13 AC-14: the version on screen goes with the decision, and once taken its changes count as seen.
    const shownVersion = recordRef.current?.requestVersion;
    const changesShown = (recordRef.current?.changes?.length ?? 0) > 0;
    // @req FR-DEC-007 AC-2
    // @req FR-DEC-013 AC-8
    const result = await clientRef.current.submit(id, {
      answers, uiLang: activeLanguage(), pressEnter: true, overallNote: overallNoteRef.current, ...(expectedRevision === null ? {} : { expectedRevision }),
      ...(shownVersion === undefined ? {} : { requestVersion: shownVersion }),
    })
      .catch((failure: unknown): DecisionCallResult => ({ ok: false, code: 'NETWORK', message: messageOf(failure) }));
    submittingRef.current = false;
    if (result.ok) {
      ownDecidedAtRef.current = result.decision.decidedAt;
      lastSubmittedRef.current = null;
      setFocusDeliveryBar(true);
      readDelivery();
      if (changesShown && shownVersion !== undefined) explainClient?.markRead(id, undefined, shownVersion).then(() => undefined, () => undefined);
    }
    setBusy(false);
    takeAnswer(result);
    // @req FR-DEC-010 AC-5: a refusal shows in the summary, so the phone view turns to it.
    if (!result.ok && paged) setStep(doc.items.length);
    // @req FR-DEC-013 AC-2: a correction that lost shows the decision that won, and says its own was not taken.
    if (!result.ok && result.decision && expectedRevision !== null) setError(result.message);
    // A reread that came while the submit was on its way could not tell whose decision it showed;
    // with the submit over and its reply lost, the record it read is judged again (AC-11).
    if (!result.ok && !result.decision && recordRef.current !== null) applyRecord(recordRef.current);
  }, [doc, id, takeAnswer, applyRecord, readDelivery, goToItem, paged, explainClient]);

  // @req FR-DEC-013 AC-1 AC-2
  /** Decide again: the choices open from the decision on screen until Decide or Keep. */
  const startCorrection = useCallback(() => {
    const current = recordRef.current;
    if (current === null || !offersDecideAgain(current)) return;
    correctingRef.current = current.revision;
    setCorrecting(true);
    // @req FR-DEC-007 AC-31: the note opens from the decision being corrected.
    putOverallNote(current.overallNote ?? '');
    setCorrectionPreview(null);
    setFocusDeliveryBar(false);
    setHintItem(null);
    setError(null);
    if (choicesRef.current !== null) readCorrectionPreview(choicesRef.current);
  }, [readCorrectionPreview, putOverallNote]);

  // @req FR-DEC-013 AC-1
  /** Keep the earlier decision: the correction is dropped and the decided answers come back on screen. */
  const keepEarlier = useCallback(() => {
    const current = recordRef.current;
    correctingRef.current = null;
    correctionPreviewSeqRef.current += 1;
    setCorrecting(false);
    setCorrectionPreview(null);
    setHintItem(null);
    if (current !== null) putChoices(choicesFromAnswers(readDecisionDocument(current.request), current.answers));
  }, [putChoices]);

  // @req FR-DEC-014 AC-4
  /** Closes as the close button of the window would, so the window keeps where it was; a page or phone view just closes. */
  const closeByKey = useCallback(() => {
    if (tabRef.current !== undefined) {
      tabRef.current.close();
      return;
    }
    const closeButton = keyHostRef.current?.querySelector<HTMLElement>('.window-dialog-titlebar .window-dialog-close');
    if (closeButton) closeButton.click();
    else onClose();
  }, [onClose]);

  // @req FR-DEC-007 AC-13 AC-14 AC-15
  // @req FR-DEC-010 AC-7
  // @req FR-DEC-013 AC-8
  /** A decision of this screen, a correction included, typed while the surface is open: it closes and goes to that terminal, once. */
  const movedForRef = useRef<string | null>(null);
  useEffect(() => {
    const own = ownDecidedAtRef.current;
    if (record === null || delivery === null || elsewhere || !deliveredFromThisScreen(record, delivery, own) || movedForRef.current === own) return;
    movedForRef.current = own;
    // @req FR-DEC-006 AC-15: Enter is still to be pressed, which the user must read before the window goes.
    if (delivery.enterNotPressed) return;
    const target = delivery.targetSessionKey;
    closeByKey();
    // @req FR-DEC-020 AC-2: a hidden tab delivered while the user reads another closes quietly, without moving them.
    if (target !== null && tabRef.current?.active !== false) onGoToTerminal?.(target);
  }, [record, delivery, elsewhere, closeByKey, onGoToTerminal]);

  // @req FR-DEC-014 AC-4
  /** Does what a shortcut asks, in the item that has the focus (else the item the user is on); false when it does not apply. */
  const runShortcut = useCallback((shortcut: DecisionShortcut, target: Element): boolean => {
    if (shortcut.kind === 'close') {
      // @req FR-DEC-020 AC-4: while tabs show, a tab closes only once its decision is made; Escape does nothing and
      // stops at the window, so no other part of the app reacts to it either.
      if (tabRef.current?.strip === true) return true;
      closeByKey();
      return true;
    }
    if (choices === null || record === null) return false;
    if (shortcut.kind === 'decide') {
      if (readOnly) return false;
      void decide();
      return true;
    }
    const focused = Number(target.closest('[data-decision-item]')?.getAttribute('data-decision-item'));
    const current = Number.isInteger(focused) && focused > 0 ? focused : activeItem;
    if (shortcut.kind === 'pick') {
      const item = current === null ? undefined : doc.items[current - 1];
      const option = item?.options[shortcut.index];
      if (locked || item === undefined || option === undefined) return false;
      const choice = choices[item.no - 1] ?? EMPTY_CHOICE;
      const next = pickOption(item, choice, option.key);
      if (next !== choice) change(item, next);
      return true;
    }
    const no = shortcut.kind === 'move' ? itemAfter(current, doc.items.length, shortcut.step) : nextUnansweredItem(doc, choices, current);
    if (no === null) return false;
    goToItem(no);
    return true;
  }, [closeByKey, choices, record, readOnly, locked, decide, activeItem, doc, change, goToItem]);

  // @req FR-DEC-014 AC-4 AC-5
  /** A key pressed with the focus anywhere in the window, its own frame included; keys pressed elsewhere in the app never reach it. */
  const keyHandlerRef = useRef<(event: KeyboardEvent) => void>(() => undefined);
  useEffect(() => {
    keyHandlerRef.current = (event) => {
      if (tabRef.current !== undefined && !tabRef.current.active) return;
      // A popped-out window has its own Element, so the target is checked by shape rather than instanceof.
      const target = event.target as Element | null;
      if (typeof target?.closest !== 'function') return;
      // @req FR-DEC-021 AC-6: keys typed in the docked list are the list's, not the request's behind it.
      if (target.closest('.decision-dock-list') !== null) return;
      const shortcut = decisionShortcut(event, isTextField(target as HTMLElement));
      if (shortcut === null || !runShortcut(shortcut, target)) return;
      event.preventDefault();
      event.stopPropagation();
    };
  });
  const detachKeysRef = useRef<(() => void) | null>(null);
  /** Listens on the dialog surface that holds the view, which is what takes the focus when the user clicks the window. */
  const surfaceRef = useCallback((element: HTMLElement | null) => {
    detachKeysRef.current?.();
    detachKeysRef.current = null;
    keyHostRef.current = null;
    viewRootRef.current = element;
    if (element === null) return;
    // @req FR-DEC-021 AC-1 AC-2: in the dock the keys are heard on the dock.
    const host = decisionKeyHostOf(element) ?? element;
    const listener = (event: KeyboardEvent) => keyHandlerRef.current(event);
    host.addEventListener('keydown', listener);
    keyHostRef.current = host;
    detachKeysRef.current = () => host.removeEventListener('keydown', listener);
  }, []);

  // @req FR-DEC-021 AC-1 AC-2: the tabs moved between the window and the dock: the keys are heard on the new surface.
  const keyHost = tab?.keyHost ?? null;
  useLayoutEffect(() => {
    const element = viewRootRef.current;
    if (keyHost === null || element === null || keyHostRef.current === keyHost) return;
    surfaceRef(element);
  }, [keyHost, surfaceRef]);

  // @req FR-DEC-020 AC-1 AC-4: a hidden panel is not displayed, so a browser drops its scroll offsets and the focus in
  // it. Both are noted while the tab is shown and given back when it is shown again; the focus only when it was lost
  // (to the page body, or with a closed tab), never taken from the tab strip the user is using.
  const tabActive = tab?.active === true;
  const tabMode = tab !== undefined;
  const panelMemoryRef = useRef<{ scrolls: Map<Element, { top: number; left: number }>; focus: HTMLElement | null }>({ scrolls: new Map(), focus: null });
  useEffect(() => {
    const panel = viewRootRef.current;
    if (!tabMode || panel === null) return undefined;
    const memory = panelMemoryRef.current;
    const onScroll = (event: Event) => {
      const target = event.target as Element | null;
      if (target === null || typeof target.scrollTop !== 'number' || target.closest?.('.decision-tab-panel[hidden]')) return;
      memory.scrolls.set(target, { top: target.scrollTop, left: target.scrollLeft });
    };
    const onFocusIn = (event: FocusEvent) => { memory.focus = event.target as HTMLElement; };
    panel.addEventListener('scroll', onScroll, true);
    panel.addEventListener('focusin', onFocusIn);
    return () => {
      panel.removeEventListener('scroll', onScroll, true);
      panel.removeEventListener('focusin', onFocusIn);
    };
  }, [tabMode]);
  // @req FR-DEC-020 AC-3: a request the user asked to see -- by the pointer on its tab, or from a notice, the list or
  // another tab -- takes the focus in its panel even where the focus was not lost.
  const focusRequest = useDecisionFocusRequest();
  const wasTabActiveRef = useRef(tabActive);
  useLayoutEffect(() => {
    const was = wasTabActiveRef.current;
    wasTabActiveRef.current = tabActive;
    const panel = viewRootRef.current;
    if (!tabMode || !tabActive || panel === null) return;
    const asked = focusRequest !== null && focusRequest.id === id;
    if (asked) takeDecisionFocusRequest(focusRequest.n);
    if (was && !asked) return;
    const memory = panelMemoryRef.current;
    if (!was) {
      for (const [element, position] of memory.scrolls) {
        if (!element.isConnected) {
          memory.scrolls.delete(element);
          continue;
        }
        element.scrollTop = position.top;
        element.scrollLeft = position.left;
      }
    }
    const doc = panel.ownerDocument;
    const focused = doc.activeElement as HTMLElement | null;
    const surface = decisionKeyHostOf(panel);
    // The focus was in the tab strip when a tab closed: the window gives it to the tab now shown.
    if (!asked && tab?.stripFocused === true) return;
    // Lost: on nothing, on a hidden panel, or parked on the window itself by an earlier tab change.
    const lost = asked || focused === null || focused === doc.body || focused === surface || !focused.isConnected || focused.closest('.decision-tab-panel[hidden]') !== null;
    if (!lost) return;
    const target = memory.focus !== null && memory.focus.isConnected && panel.contains(memory.focus) ? memory.focus : surface ?? panel;
    if (target === focused) return;
    target.focus({ preventScroll: true });
    // A control that can no longer take the focus (disabled, folded away) leaves it with the window.
    if (doc.activeElement !== target && surface !== null && target !== surface) surface.focus({ preventScroll: true });
  }, [tabActive, tabMode, focusRequest, id, tab?.stripFocused]);

  // @req FR-DEC-007 AC-3 AC-4 AC-5 AC-6 AC-7 AC-19
  /** An action submitted from the delivery bar: Copy text stays in the browser, the others are a server call; true once done. */
  const deliveryAction = useCallback(async (action: DecisionDeliveryAction, sessionKey?: string): Promise<boolean> => {
    // @req FR-DEC-007 AC-28: true only once the clipboard took the text.
    if (action === 'copy-text') {
      const text = delivery?.text;
      const clipboard = navigator.clipboard as Clipboard | undefined;
      if (!text || clipboard === undefined) return false;
      return clipboard.writeText(text).then(() => true, () => false);
    }
    setBusy(true);
    const failed = (failure: unknown) => ({ ok: false as const, code: 'NETWORK', message: messageOf(failure) });
    if (action === 'cancel-and-edit') {
      const result = await clientRef.current.cancelDelivery(id).catch(failed);
      setBusy(false);
      // @req FR-DEC-007 AC-24: back to pending, a later decision is not this screen's until it decides again.
      setFocusDeliveryBar(false);
      takeAnswer(result);
      readDelivery();
      return result.ok;
    }
    const result = await clientRef.current.deliveryAction(id, action, sessionKey).catch(failed);
    setBusy(false);
    if (result.ok) {
      takeDelivery(result.delivery);
      takeAnswer({ ok: true, decision: result.decision });
      return true;
    }
    takeAnswer({ ...result, message: result.message || result.code });
    readDelivery();
    return false;
  }, [delivery, id, takeAnswer, takeDelivery, readDelivery]);

  // @req FR-DEC-012 AC-2 AC-5 AC-9 AC-10 AC-12
  /** What every item thread does; its answers replace the explanations on screen and never the choices. */
  const requesterGone = record !== null && !record.requesterAlive;
  const originCwd = record === null ? null : record.cwd;
  const originAgentKind = record === null ? null : record.agentKind;
  const originWorkspaceId = record === null ? null : record.workspaceId;
  const explainActions = useMemo((): DecisionExplainActions | undefined => {
    if (explainClient === undefined) return undefined;
    // @req FR-DEC-012 AC-5 AC-7: the server may hold or type the question after it built the reply, and the reread its
    // broadcast started is dropped once the reply is taken; so the questions are read again, as Decide reads the delivery again.
    const taken = async (call: Promise<DecisionExplanationsResult>) => {
      const result = await call;
      if (result.ok) {
        takeExplanations(result.explanations);
        readExplanations();
      }
      return result;
    };
    return {
      ask: (itemNo, question, sessionKey) => taken(explainClient.ask(id, itemNo, { question, uiLang: activeLanguage(), ...(sessionKey === undefined ? {} : { sessionKey }) })),
      withdraw: (questionId) => taken(explainClient.withdraw(id, questionId)),
      act: (questionId, action, sessionKey) => taken(explainClient.act(id, questionId, action, sessionKey)),
      goToTerminal: onGoToTerminal,
      requesterGone,
      targetList: (current) => rankDecisionTargets({ cwd: originCwd, agentKind: originAgentKind, workspaceId: originWorkspaceId }, targets, current),
      readTargets,
    };
  }, [explainClient, id, takeExplanations, readExplanations, onGoToTerminal, requesterGone, originCwd, originAgentKind, originWorkspaceId, targets, readTargets]);
  /** Each item's questions, the same array while they do not change, so a memoized card is not drawn again. */
  const byItemRef = useRef(new Map<number, DecisionExplanationView[]>());
  const explanationsByItem = useMemo(() => {
    const byItem = new Map<number, DecisionExplanationView[]>();
    for (const entry of explanations ?? []) byItem.set(entry.itemNo, [...(byItem.get(entry.itemNo) ?? []), entry]);
    for (const [no, entries] of byItem) {
      const before = byItemRef.current.get(no);
      if (before !== undefined && JSON.stringify(before) === JSON.stringify(entries)) byItem.set(no, before);
    }
    byItemRef.current = byItem;
    return byItem;
  }, [explanations]);

  // @req FR-DEC-026 AC-12
  /** Each item's changes from the agent's revise, the same arrays while the changes do not, so a memoized card is not drawn again. */
  const changesKey = JSON.stringify(record?.changes ?? []);
  const changesByItem = useMemo(() => {
    const byItem = new Map<number, DecisionBodyChange[]>();
    for (const change of JSON.parse(changesKey) as DecisionBodyChange[]) {
      if (change.itemNo !== undefined) byItem.set(change.itemNo, [...(byItem.get(change.itemNo) ?? []), change]);
    }
    return byItem;
  }, [changesKey]);
  const backgroundChange = useMemo(() => (JSON.parse(changesKey) as DecisionBodyChange[]).find((change) => change.target === 'background'), [changesKey]);

  // @req FR-DEC-026 AC-13
  /** Mark changes seen: the version on screen is stored as seen, then the request is read again without the marks. */
  const confirmChanges = useCallback(() => {
    const version = recordRef.current?.requestVersion;
    if (explainClient === undefined || version === undefined) return;
    explainClient.markRead(id, undefined, version).then((result) => {
      if (!result.ok) return;
      takeExplanations(result.explanations);
      rereadRecord();
    }, () => undefined);
  }, [explainClient, id, takeExplanations, rereadRecord]);

  // @req FR-DEC-026 AC-15
  /** The stored revises, read when the change history is opened and again on each new requestVersion while it is open; null until then. */
  const [versions, setVersions] = useState<DecisionVersionEntry[] | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const trackHistoryOpen = useCallback((event: { currentTarget: HTMLDetailsElement }) => {
    setHistoryOpen(event.currentTarget.open);
  }, []);
  const shownRequestVersion = record?.requestVersion;
  useEffect(() => {
    if (!historyOpen) return;
    let current = true;
    clientRef.current.get(id, { includeVersions: true }).then((result) => {
      if (current && result.decision?.versions !== undefined) setVersions(result.decision.versions);
    }, () => undefined);
    return () => { current = false; };
  }, [historyOpen, shownRequestVersion, id]);

  // @req FR-DEC-010 AC-5
  /** Turning a step on the phone moves the focus to what it shows: the item's card, or Decide on the summary. */
  const loaded = record !== null;
  const shownStepRef = useRef<number | null>(null);
  useEffect(() => {
    if (!paged || !loaded) return;
    const previous = shownStepRef.current;
    shownStepRef.current = currentStep;
    if (previous === null || previous === currentStep) return;
    if (currentStep < summaryStep) focusCard(currentStep + 1);
    else keyHostRef.current?.querySelector<HTMLElement>('.decision-mobile-decide')?.focus();
  }, [paged, loaded, currentStep, summaryStep, focusCard]);

  const titleText = t('decision.window.titleWithId', { id });

  // @req FR-DEC-018 AC-4: the result that waits for the user, on a request that can still take it.
  const stagedImport = record?.status === 'pending' && record.stagedImport && !record.stagedImport.filled ? record.stagedImport : null;
  // @req SEC-DEC-004 AC-5 AC-6 AC-7: HTML with scripts shows blocked, under a warning, until the user allows them.
  const backgroundFrame = htmlFrame?.frame ?? null;
  const scriptsOn = backgroundFrame !== null && backgroundFrame.scripted && htmlFrame?.scripts === true;
  const askScripts = backgroundFrame !== null && backgroundFrame.scripted && !scriptsWanted;
  let body;
  let bar: ReactNode = null;
  if (record === null || choices === null) {
    body = (
      <div className="decision-view">
        <p className="decision-loading" role={loadError === null ? 'status' : 'alert'}>
          {loadError === null ? t('decision.loading') : `${t('decision.loadFailed')} ${loadError}`}
        </p>
      </div>
    );
  } else {
    const answeredItem = (index: number) => !isUnanswered(doc.items[index], choices[index] ?? EMPTY_CHOICE);
    const answered = doc.items.filter((_item, index) => answeredItem(index)).length;
    // @req FR-DEC-007 AC-1 AC-4: where the result goes, and whether that session is gone.
    const decidedDelivery = record.status === 'pending' ? null : delivery;
    const targetKey = decidedDelivery?.targetSessionKey ?? record.deliveryTargetSessionKey ?? record.requesterSessionKey;
    const targetGone = decidedDelivery !== null ? isDeliveryTargetGone(record, decidedDelivery) : !record.requesterAlive;
    const targetAlias = targetGone ? null
      : targetKey === record.requesterSessionKey ? record.requesterAlias
      : targets.find((target) => target.sessionKey === targetKey)?.alias ?? targetKey;
    // @req FR-DEC-007 AC-12 AC-16: once decided the delivery bar holds the bottom row, until Decide again brings Decide back.
    const deliveryShown = decidedDelivery !== null && !correcting && showsDeliveryBar(decidedDelivery);
    const targetList = deliveryShown && decidedDelivery.actions.includes('choose-session')
      ? rankDecisionTargets({ cwd: record.cwd, agentKind: record.agentKind, workspaceId: record.workspaceId }, targets, decidedDelivery.targetSessionKey)
      : null;
    const elapsedMs = decidedDelivery?.elapsedMs == null ? null : decidedDelivery.elapsedMs + Math.max(0, now - deliveryReadAt);
    // @req FR-DEC-014 AC-3: a long request shows its contents and folds the chosen cards other than the one the user is on.
    const long = doc.items.length >= TOC_MIN_ITEMS;
    const chosen = chosenAnswers(doc, choices);
    // @req FR-DEC-012 AC-8 AC-11
    const unreadItems = unreadExplanationItems(explanations ?? NO_EXPLANATIONS);
    const waitingItems = waitingExplanationItems(explanations ?? NO_EXPLANATIONS);
    const tocEntries: DecisionTocEntry[] = doc.items.map((item, index) => ({
      no: item.no,
      title: item.title,
      state: item.no === activeItem ? 'current' : answeredItem(index) ? 'done' : 'open',
      unread: unreadItems.includes(item.no),
      waiting: waitingItems.includes(item.no),
    }));
    const fillable = readOnly ? 0 : fillWithRecommendations(doc, choices).filled.length;
    // @req FR-DEC-020 AC-4: a tab has no close button; one whose request can no longer be decided closes with Close.
    const closeUndecidable = tab !== undefined && readOnly ? () => tabRef.current?.close() : undefined;
    // @req FR-DEC-007 AC-12: on the phone the pager carries Decide, so the line there only reports.
    const decideBar = (
      <DecisionDecideBar
        answered={answered}
        total={doc.items.length}
        busy={busy}
        error={error}
        onDecide={readOnly || paged ? undefined : () => { void decide(); }}
        onClose={closeUndecidable}
      />
    );
    const deliveryBar = deliveryShown ? (
      <DecisionDeliveryBanner
        delivery={decidedDelivery}
        elapsedMs={elapsedMs}
        deliveredAtLabel={decidedDelivery.deliveredAt === null ? null : formatRequestTime(decidedDelivery.deliveredAt)}
        busy={busy}
        error={error}
        targetGone={targetGone}
        targetAlias={targetAlias}
        targets={targetList}
        focusTitle={focusDeliveryBar}
        onAction={deliveryAction}
        onReadTargets={readTargets}
        onGoToTerminal={onGoToTerminal === undefined || targetKey === null ? undefined : () => onGoToTerminal(targetKey)}
        sendWithOthers={batchOthers === undefined ? undefined : { count: batchOthers, onOpen: () => openDecisionBatch(id) }}
        onClose={closeUndecidable}
      />
    ) : null;
    const summary = (
      <DecisionSummary
        readOnly={readOnly}
        busy={busy}
        answers={chosen}
        targetAlias={targetAlias}
        preview={correcting ? correctionPreview : delivery?.text ?? null}
        recorded={!correcting && decidedDelivery?.state === 'recorded'}
        correction={correcting ? 'correcting' : offersDecideAgain(record) ? 'offered' : null}
        onDecideAgain={startCorrection}
        onKeepEarlier={keepEarlier}
        fillable={fillable}
        onFillRecommended={fillRecommended}
        waitingQuestions={record.status === 'pending' ? waitingItems : undefined}
        overallNote={readOnly ? record.overallNote : overallNote}
        onOverallNoteChange={changeOverallNote}
      />
    );
    body = (
      <div
        className="decision-view"
        onScroll={unvisited.length > 0 ? noteScrolled : undefined}
        onDragOver={record.status === 'pending' ? allowDrop : undefined}
        onDrop={dropResult}
      >
        {askScripts && (
          <div className="decision-html-warning" role="status">
            <Icon name="alert" />
            <span className="decision-html-warning-text">{t('decision.htmlScripts.warning')}</span>
            <Button size="md" className="decision-html-allow-once" onClick={() => setScriptsAllowedOnce(true)}>{t('decision.htmlScripts.allowOnce')}</Button>
            <Button size="md" className="decision-html-allow-always" onClick={() => { setScriptsAllowedOnce(true); setScriptsAlwaysAllowed(true); }}>{t('decision.htmlScripts.allowAlways')}</Button>
          </div>
        )}
        <header className="decision-header">
          <div className="decision-title">
            {record.title || doc.title}
            {(record.changes?.length ?? 0) > 0 && <span className="decision-change-mark" data-kind="edited">{t('decision.revise.changed')}</span>}
          </div>
          <div className="decision-meta">
            <span className="decision-requester">
              <span className="decision-meta-label">{t('decision.header.requestedBy')}</span>
              <span className="decision-requester-alias">{record.requesterAlias}</span>
            </span>
            <time className="decision-time" dateTime={record.createdAt}>{formatRequestTime(record.createdAt)}</time>
            <Chip tone={STATUS_TONE[record.status] ?? 'neutral'} className="decision-status">{t(STATUS_LABEL[record.status] ?? 'decision.status.pending')}</Chip>
            <span className="decision-agent-mark">{t('decision.header.agentMark')}</span>
            {insteadOfList && (
              <Button size="md" className="decision-all-requests" onClick={() => showAllDecisions(id)}>{t('decision.window.allRequests')}</Button>
            )}
          </div>
        </header>
        {elsewhere && <p className="decision-elsewhere" role="status">{t('decision.readOnly.decidedElsewhere')}</p>}
        {stagedImport !== null && (
          <p className="decision-import-banner" role="status">
            <Icon name="alert" />
            <span className="decision-import-banner-text">
              {stagedImport.stagedBy === DECISION_IMPORT_BY_USER
                ? t('decision.import.waiting')
                : t('decision.import.waitingFromAgent', { alias: stagedImport.stagedByAlias ?? stagedImport.stagedBy })}
            </span>
            <Button size="md" className="decision-import-banner-review" onClick={() => openImport('', true)}>{t('decision.import.review')}</Button>
            <Button size="md" className="decision-import-banner-discard" onClick={discardImport}>{t('decision.import.discard')}</Button>
          </p>
        )}
        {importPanel !== null && (
          <DecisionImportPanel
            key={importPanel.key}
            id={id}
            client={client}
            doc={doc}
            choices={choices}
            staged={stagedImport}
            initialText={importPanel.text}
            initialProblemCode={importPanel.problemCode}
            startInPreview={importPanel.preview}
            formatTime={formatRequestTime}
            onImported={rereadRecord}
            onState={takeImportState}
            onOpenReplacement={openDecision}
            onFill={fillImport}
            onClose={closeImport}
          />
        )}
        {record.status === 'superseded' && record.replacedBy ? (
          <p className="decision-replaced" role="status">
            {t('decision.replaced.notice')}
            {' '}
            <Button size="md" className="decision-replaced-open" onClick={() => openDecision(record.replacedBy!)}>
              {t('decision.replaced.open', { id: record.replacedBy })}
            </Button>
          </p>
        ) : null}
        {/* @req FR-DEC-026 AC-12 AC-13: the agent changed the request; the marks stay until the user confirms them. */}
        {(record.changes?.length ?? 0) > 0 && (
          <p className="decision-revised" role="status">
            <span className="decision-revised-text">
              <span className="decision-revised-dot" aria-hidden="true" />
              <b>{t('decision.revise.banner', { version: String(record.requestVersion ?? 1) })}</b>
              {typeof record.reviseReason === 'string' && record.reviseReason !== '' && (
                <>
                  {' '}
                  <span className="decision-revised-reason">{t('decision.revise.reason', { reason: record.reviseReason })}</span>
                </>
              )}
            </span>
            <Button size="md" className="decision-revised-confirm" onClick={confirmChanges}>{t('decision.revise.confirm')}</Button>
          </p>
        )}
        {/* @req FR-DEC-026 AC-15 */}
        {(record.requestVersion ?? 1) > 1 && (
          <details className="decision-history" onToggle={trackHistoryOpen}>
            <summary>{t('decision.revise.history')}</summary>
            {versions !== null && (
              <ol className="decision-history-list">
                {versions.map((entry) => (
                  <li key={entry.version} className="decision-history-entry">
                    <span className="decision-history-version">{t('decision.revise.version', { version: String(entry.version) })}</span>
                    <time className="decision-history-time" dateTime={entry.createdAt}>{formatRequestTime(entry.createdAt)}</time>
                    <span className="decision-history-reason">{entry.reason}</span>
                  </li>
                ))}
              </ol>
            )}
          </details>
        )}
        {(doc.background !== null || backgroundFrame !== null || backgroundChange !== undefined) && (
          <section className="decision-background" hidden={paged && currentStep !== 0} data-changed={backgroundChange === undefined ? undefined : 'true'}>
            <h3 className="decision-section-title">
              {t('decision.background.title')}
              {backgroundChange !== undefined && <DecisionChangeMark change={backgroundChange} />}
            </h3>
            {backgroundChange !== undefined && <DecisionChangeLines change={backgroundChange} />}
            {doc.background !== null && <div className="decision-background-text"><DecisionMarkdown text={doc.background} references={doc.references} /></div>}
            {backgroundFrame !== null && <DecisionHtmlBackground frame={backgroundFrame} scriptsOn={scriptsOn} onReissue={reissueFrame} />}
          </section>
        )}
        {arrived.length > 0 && (
          <div className="decision-explain-arrived">
            {arrived.map((no) => (
              <p key={no} className="decision-explain-arrived-item">
                {t('decision.explain.arrived', { item: no })}
                {' '}
                <Button size="sm" className="decision-explain-arrived-view" onClick={() => { setArrived([]); goToItem(no); }}>{t('decision.explain.view')}</Button>
              </p>
            ))}
          </div>
        )}
        {long && <DecisionToc entries={tocEntries} answered={answered} onGo={goToItem} />}
        <div className="decision-items">
          {doc.items.map((item, index) => {
            const choice = choices[index] ?? EMPTY_CHOICE;
            const callbacks = itemCallbacks.get(item.no)!;
            const answer = chosen[index];
            // @req FR-DEC-012 AC-7 AC-9: a card with an unread answer or a waiting question stays open, so they can be seen.
            const collapsed = long && answeredItem(index) && item.no !== activeItem && item.no !== hintItem
              && !unreadItems.includes(item.no) && !waitingItems.includes(item.no);
            const itemCard = (
              <DecisionItemCard
                key={item.no}
                item={item}
                references={doc.references}
                choice={choice}
                readOnly={locked}
                hint={hintItem === item.no ? hintFor(item, choice) : null}
                onChange={callbacks.onChange}
                cardRef={callbacks.cardRef}
                collapsed={collapsed}
                answerLine={!collapsed ? '' : answer.later ? t('decision.option.decideLater') : answer.parts.join(', ')}
                onExpand={callbacks.onExpand}
                explain={explainActions}
                explanations={explanationsByItem.get(item.no)}
                canExplain={offersExplainMore(record.status)}
                changes={changesByItem.get(item.no)}
              />
            );
            // @req FR-DEC-010 AC-5: the phone view hides every item but the current one.
            if (paged) return <div key={item.no} className="decision-step" hidden={currentStep !== index}>{itemCard}</div>;
            // @req FR-DEC-026 AC-16: one 1px line between two cards.
            return index === 0 ? itemCard : [<hr key={'divider-' + item.no} className="decision-item-divider" />, itemCard];
          })}
        </div>
        {paged
          ? <div className="decision-step" hidden={currentStep !== summaryStep}>{summary}{deliveryBar === null && decideBar}</div>
          : <>{summary}{deliveryBar ?? decideBar}</>}
      </div>
    );
    // @req FR-DEC-010 AC-5: the delivery bar sits outside the scrolling area, directly above the pager.
    bar = paged ? (
      <>
      {deliveryBar}
      <nav className="decision-mobile-bar" aria-label={t('decision.mobile.pager')}>
        <Button size="md" className="decision-mobile-previous" disabled={currentStep === 0} onClick={() => goToStep(currentStep - 1)}>
          {t('decision.mobile.previous')}
        </Button>
        {currentStep < summaryStep ? (
          <Button variant="primary" size="md" className="decision-mobile-next" onClick={() => goToStep(currentStep + 1)}>
            {t(currentStep === summaryStep - 1 ? 'decision.mobile.viewSummary' : 'decision.mobile.next')}
          </Button>
        ) : !readOnly && (
          <Button variant="primary" size="md" className="decision-mobile-decide" aria-busy={busy} onClick={() => { void decide(); }}>
            {t('decision.summary.decide')}
          </Button>
        )}
      </nav>
      </>
    ) : null;
  }

  // @req FR-DEC-016 AC-1: no export before the request is on screen.
  const exportActions = record === null || choices === null ? undefined : (theme: DecisionTheme) => (
    <DecisionExportButton state={exporter.state} pending={record.status === 'pending'} onDownload={() => exporter.start(theme)} onImport={() => openImport('', false)} />
  );

  if (tab !== undefined) {
    // @req FR-DEC-020 AC-1 AC-4 AC-8: one panel of the decision window, kept mounted while hidden; the shown one draws
    // its export action into the window's title bar.
    return (
      <div
        id={tab.panelId}
        className="decision-tab-panel"
        role={tab.strip ? 'tabpanel' : undefined}
        aria-labelledby={tab.strip ? tab.tabId : undefined}
        hidden={!tab.active}
        ref={surfaceRef}
      >
        <DecisionExportLine exporter={exporter} />
        {body}
        {bar}
        {tab.active && tab.actionsHost !== null && exportActions !== undefined && createPortal(exportActions(frameTheme ?? 'dark'), tab.actionsHost)}
      </div>
    );
  }

  return (
    <DecisionFrame surface={surface} frameId={decisionWindowDialogId(id)} popoutId={`decision-${id}`} popoutTitleKey="decision.window.title" title={titleText} onClose={onClose} surfaceRef={surfaceRef} actions={exportActions}>
      <DecisionExportLine exporter={exporter} />
      {body}
      {bar}
    </DecisionFrame>
  );
}

export interface DecisionTabsWindowProps {
  /** The feed rows, for the tab titles and requesters, and for the docked list. */
  rows: readonly DecisionListSource[];
  client: DecisionClient;
  onGoToTerminal?: (sessionKey: string) => void;
  /** FR-DEC-019 AC-7: the other results Send all would send, for a request. */
  batchOthers?: (id: string) => number;
  /** FR-DEC-021 AC-6: the list the dock holds while the decision requests are docked. */
  list?: { workspaceId: string | null; client: DecisionListClient; batch?: DecisionListBatch };
}

const decisionTabId = (id: string) => `decision-tab-${id}`;
const decisionPanelId = (id: string) => `decision-tabpanel-${id}`;

/** FR-DEC-021: the scroll offsets under root, given back by the returned function once root is displayed again. */
function noteScrolls(root: HTMLElement): () => void {
  const scrolled = Array.from(root.querySelectorAll('*'))
    .filter((node) => node.scrollTop !== 0 || node.scrollLeft !== 0)
    .map((node) => ({ node, top: node.scrollTop, left: node.scrollLeft }));
  return () => {
    for (const { node, top, left } of scrolled) {
      if (!node.isConnected) continue;
      node.scrollTop = top;
      node.scrollLeft = left;
    }
  };
}

// @req FR-DEC-020 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7 AC-8
// @req FR-DEC-021 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7
/**
 * The decision requests of the desktop. Every open request is one of the tabs of one decision window, in the order
 * they were added; a tab added by an arrival waits unread until the user selects it, and the window closes with its
 * last tab. It opens in the page, out in a separate window, or docked: then the dock on the right holds the request
 * list, and the requests open inside the dock, behind Back to list, or in the floating window, as the setting says.
 * The tab strip and the views are drawn once into a container of their own that moves whole between the window and
 * the dock, so nothing under it is drawn again: drafts, scroll and the tabs stay as they were.
 */
export function DecisionTabsWindow({ rows, client, onGoToTerminal, batchOthers, list }: DecisionTabsWindowProps) {
  const ids = useOpenDecisions();
  const activeId = useActiveDecision();
  const unseen = useUnseenDecisions();
  const { isMobile } = useResponsive();
  const dockState = useDecisionDockState();
  const listOpen = useDecisionListOpen();
  // @req FR-DEC-021 AC-5: a phone never docks; the remembered choice stays for the desktop.
  const docked = decisionDocked({ remembered: dockState.docked ? 'docked' : null, mobile: isMobile });
  // @req FR-DEC-021 AC-6 AC-7: while docked, the requests are in the dock or in the floating window.
  const tabsInDock = docked && dockState.tabsPlace === 'dock';
  const view: DecisionDockView = tabsInDock && ids.length > 0 ? dockState.view : 'list';
  const viewRef = useRef(view);
  viewRef.current = view;
  // Read when the window opens: a later change of the stored surface does not move an open window. Floated back from
  // the dock, the window stays in the page.
  const [openOut, setOpenOut] = useState(() => !isMobile && readDecisionLastSurface() === 'popout');
  const popoutOptions = useMemo<WindowPopoutOptions>(() => ({
    openOut,
    openBlockedKey: 'decision.popout.blocked',
    onPlaced: rememberDecisionSurface,
  }), [openOut]);
  const popped = usePoppedWindow(DECISION_WINDOW_DIALOG_ID);
  const [actionsHost, setActionsHost] = useState<HTMLElement | null>(null);
  const frameRef = useRef<HTMLElement | null>(null);
  const tabButtons = useRef(new Map<string, HTMLButtonElement>());
  const shown = activeId !== null && ids.includes(activeId) ? activeId : ids[0] ?? null;
  const shownRef = useRef(shown);
  shownRef.current = shown;

  // @req FR-DEC-021 AC-1 AC-2: the tab strip and the views, created once and moved whole into the surface drawn now.
  const [content] = useState(() => {
    const element = document.createElement('div');
    element.className = 'decision-tabs-content';
    return element;
  });
  const [keyHost, setKeyHost] = useState<HTMLElement | null>(null);
  /** The scroll offsets noted before the tabs move, fold or make way for the list, given back where they show again. */
  const pendingScrollsRef = useRef<(() => void) | null>(null);
  const focusAfterMoveRef = useRef(false);
  const noteContentScrolls = useCallback(() => { pendingScrollsRef.current ??= noteScrolls(content); }, [content]);
  const giveBackScrolls = useCallback(() => {
    const restore = pendingScrollsRef.current;
    pendingScrollsRef.current = null;
    if (restore === null) return;
    restore();
    content.ownerDocument.defaultView?.requestAnimationFrame?.(restore);
  }, [content]);
  const placeContent = useCallback((slot: HTMLElement | null) => {
    frameRef.current = slot;
    if (slot === null) return;
    if (content.parentElement !== slot) slot.append(content);
    setKeyHost(slot.closest<HTMLElement>('[data-decision-key-host], .window-dialog-surface'));
    // @req FR-DEC-021 AC-1 AC-2: the shown request takes the focus once it has arrived on its new surface.
    if (focusAfterMoveRef.current && shownRef.current !== null) {
      focusAfterMoveRef.current = false;
      requestDecisionFocus(shownRef.current);
    }
  }, [content]);

  // @req FR-DEC-020 AC-4: the last tab, however it closes, closes the window as its close button does, so its place is saved.
  useEffect(() => setDecisionWindowCloser(() => {
    const closeButton = frameRef.current?.closest('.window-dialog-surface')?.querySelector<HTMLElement>('.window-dialog-titlebar .window-dialog-close');
    if (!closeButton) return false;
    closeButton.click();
    return true;
  }), []);
  const closeTab = useCallback((id: string) => { closeDecision(id); }, []);
  // @req FR-DEC-020 AC-4: whether the focus is in the tab strip as a tab closes, read before the closed tab leaves the
  // page, so a focus the user took elsewhere is never pulled back.
  const tabCountRef = useRef(ids.length);
  let stripFocused = false;
  // With one tab left the strip goes away, and that request takes the focus back itself.
  if (ids.length < tabCountRef.current && ids.length > 1) {
    const focused = content.ownerDocument.activeElement ?? null;
    stripFocused = focused !== null && typeof focused.closest === 'function' && focused.closest('.decision-tabs') !== null;
  }
  // @req FR-DEC-020 AC-3 AC-4: the shown tab is kept in view in the strip, and takes the focus a closed tab left in it.
  useLayoutEffect(() => {
    tabCountRef.current = ids.length;
    const button = shown === null ? undefined : tabButtons.current.get(shown);
    if (button === undefined) return;
    button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    if (stripFocused) button.focus({ preventScroll: true });
  }, [shown, ids.length, stripFocused]);

  const moveFocus = useCallback((event: ReactKeyboardEvent, index: number) => {
    const target = decisionTabKeyTarget(event.key, index, ids.length);
    if (target === null) return;
    event.preventDefault();
    tabButtons.current.get(ids[target])?.focus();
  }, [ids]);

  // @req FR-DEC-021 AC-1 AC-6: a request window docks into the dock, which shows its requests with the list behind them.
  const dockRequests = useCallback(() => {
    noteContentScrolls();
    focusAfterMoveRef.current = true;
    decisionDockStore.dockRequest();
  }, [noteContentScrolls]);
  // @req FR-DEC-021 AC-2 AC-6: floating again: the requests go to the window, and a dock that showed the list opens the
  // list window.
  const floatDock = useCallback(() => {
    noteContentScrolls();
    const showedList = viewRef.current === 'list';
    setOpenOut(false);
    decisionDockStore.float();
    if (showedList) showDecisionList();
    else focusAfterMoveRef.current = true;
  }, [noteContentScrolls]);
  // @req FR-DEC-021 AC-6 AC-7: a request chosen in the docked list opens where the setting says, or the other place.
  const openFromList = useCallback((id: string, which: 'default' | 'other') => {
    const place = decisionDockOpenPlace(decisionDockStore.getState().openIn, which);
    if (place !== decisionDockStore.getState().tabsPlace) noteContentScrolls();
    decisionDockStore.setTabsPlace(place);
    if (place === 'dock') decisionDockStore.setView('request');
    openDecision(id);
  }, [noteContentScrolls]);
  // @req FR-DEC-021 AC-6: Back to list; the requests stay open behind it.
  const backByUserRef = useRef(false);
  const backToList = useCallback(() => {
    noteContentScrolls();
    backByUserRef.current = true;
    decisionDockStore.setView('list');
  }, [noteContentScrolls]);

  // @req FR-DEC-021 AC-1 AC-3 AC-4 AC-6 FR-UIDS-034 AC-1 AC-4: while docked, the list and the requests are the decision
  // panel of the side panel dock, which folds and sizes it.
  const dockTitle = view === 'request' && shown !== null ? decisionTabLabel(shown, rows).title : t('decision.list.title');
  const dockBadge = decisionDockBadge(tabsInDock ? ids : [], rows);
  const dockPanel = useSideDockPanel('decision', docked ? { title: dockTitle, icon: 'check-circle', count: dockBadge.waiting } : null);
  const collapsed = docked && !dockPanel.shown;
  const revealDock = useCallback(() => sideDockStore.update((layout) => revealSideDockPanel(layout, 'decision')), []);
  const dockRef = useRef<HTMLElement | null>(null);
  const requestShown = !docked || (tabsInDock ? !collapsed && view === 'request' : true);
  useLayoutEffect(() => {
    if (requestShown) giveBackScrolls();
  }, [requestShown, giveBackScrolls]);
  useLayoutEffect(() => {
    if (view !== 'list' || !backByUserRef.current) return;
    backByUserRef.current = false;
    const first = dockRef.current?.querySelector<HTMLElement>('.decision-dock-list .decision-list-open') ?? dockRef.current;
    first?.focus({ preventScroll: true });
  }, [view]);
  // @req FR-DEC-021 AC-3 AC-6: a request the user asks to see (a notice, the list, the header) shows in the dock, unfolded.
  const focusRequest = useDecisionFocusRequest();
  useEffect(() => {
    if (focusRequest === null || !tabsInDock || (!collapsed && view === 'request')) return;
    revealDock();
    decisionDockStore.setView('request');
    requestDecisionFocus(focusRequest.id);
  }, [focusRequest, tabsInDock, collapsed, view, revealDock]);
  // @req FR-DEC-021 AC-6: the list asked for while docked (the header button) is the docked list, unfolded.
  useEffect(() => {
    if (!docked || !listOpen) return;
    decisionDockStore.setView('list');
    revealDock();
    closeDecisionList();
  }, [docked, listOpen, revealDock]);

  const [theme] = useDecisionTheme();
  const owner = !tabsInDock && popped !== null ? popped.owner : mainOwnerDocument();
  const canDock = !isMobile && popped === null;
  const actions = useCallback(() => (
    <>
      <span className="decision-tab-actions" ref={setActionsHost} />
      {canDock && <IconButton icon="sidebar" label={t('decision.dock.attach')} onClick={dockRequests} />}
    </>
  ), [canDock, dockRequests]);
  if (ids.length === 0 && !docked) return null;
  const strip = ids.length > 1;
  const title = shown === null ? t('decision.window.title') : decisionTabLabel(shown, rows).title;

  const tabsContent = (
    <OwnerDocumentContext.Provider value={owner}>
      <MovableWindowContext.Provider value>
        <DecisionThemeContext.Provider value={theme}>
          {strip && (
            <div role="tablist" aria-label={t('decision.tabs.label')} className="decision-tabs">
              {ids.map((id, index) => {
                const label = decisionTabLabel(id, rows);
                const selected = id === shown;
                return (
                  <div key={id} className={selected ? 'decision-tab decision-tab-selected' : 'decision-tab'}>
                    <button
                      type="button"
                      role="tab"
                      id={decisionTabId(id)}
                      aria-selected={selected}
                      aria-controls={decisionPanelId(id)}
                      tabIndex={selected ? 0 : -1}
                      className="decision-tab-button"
                      title={label.requester === '' ? label.title : `${label.title} · ${label.requester}`}
                      ref={(element) => {
                        if (element === null) tabButtons.current.delete(id);
                        else tabButtons.current.set(id, element);
                      }}
                      onClick={(event) => {
                        activateDecisionTab(id);
                        // @req FR-DEC-020 AC-3: chosen with the pointer, the request takes back the focus it had; chosen
                        // with Enter or Space (detail 0), the focus stays on the tab.
                        if (event.detail > 0) requestDecisionFocus(id);
                      }}
                      onKeyDown={(event) => moveFocus(event, index)}
                    >
                      {unseen.has(id) && <span className="decision-tab-unread" role="img" aria-label={t('decision.tabs.unread')} />}
                      <span className="decision-tab-title">{label.title}</span>
                      {label.requester !== '' && <span className="decision-tab-requester">{label.requester}</span>}
                    </button>
                  </div>
                );
              })}
            </div>
          )}
          {ids.map((id) => (
            <DecisionWindow
              key={id}
              id={id}
              surface="window"
              client={client}
              onClose={() => closeDecision(id)}
              onGoToTerminal={onGoToTerminal}
              batchOthers={batchOthers?.(id)}
              tab={{ active: id === shown, strip, actionsHost, close: () => closeTab(id), panelId: decisionPanelId(id), tabId: decisionTabId(id), stripFocused, keyHost }}
            />
          ))}
        </DecisionThemeContext.Provider>
      </MovableWindowContext.Provider>
    </OwnerDocumentContext.Provider>
  );

  // @req FR-DEC-021 AC-1 AC-6 FR-UIDS-034 AC-1: the dock is drawn into the decision panel of the side panel dock.
  const dockFrame = docked && dockPanel.body !== null ? createPortal(
    <DecisionDock
      dockRef={dockRef}
      showsRequest={view === 'request'}
      actionsHost={dockPanel.actions}
      exportHost={tabsInDock && view === 'request' ? <span className="decision-tab-actions" ref={setActionsHost} /> : null}
      list={list === undefined ? null : (
        <DecisionList
          rows={rows}
          workspaceId={list.workspaceId}
          client={list.client}
          batch={list.batch}
          docked={{
            open: (id) => openFromList(id, 'default'),
            openOther: (id) => openFromList(id, 'other'),
            otherLabel: t(dockState.openIn === 'dock' ? 'decision.list.row.openInWindow' : 'decision.list.row.openInSidebar'),
          }}
        />
      )}
      onBack={backToList}
      onFloat={floatDock}
      contentRef={tabsInDock ? placeContent : undefined}
    />,
    dockPanel.body,
  ) : null;
  const windowFrame = ids.length > 0 && !tabsInDock ? (
    <DecisionFrame
      surface="window"
      frameId={DECISION_WINDOW_DIALOG_ID}
      popoutId={DECISION_WINDOW_DIALOG_ID}
      popoutTitleKey="decision.window.title"
      title={title}
      onClose={closeAllDecisions}
      surfaceRef={placeContent}
      actions={actions}
      popoutOptions={popoutOptions}
    >
      {null}
    </DecisionFrame>
  ) : null;

  return (
    <>
      {dockFrame}
      {windowFrame}
      {createPortal(tabsContent, content)}
    </>
  );
}

interface DecisionDockProps {
  dockRef: { current: HTMLElement | null };
  /** FR-DEC-021 AC-6: the dock shows a request, so Back to list leads to the list. */
  showsRequest: boolean;
  /** The decision panel's header, which takes Back to list, the export, the theme and Float as window. */
  actionsHost: HTMLElement | null;
  exportHost: ReactNode;
  list: ReactNode;
  onBack: () => void;
  onFloat: () => void;
  contentRef?: (element: HTMLElement | null) => void;
}

// @req FR-DEC-021 AC-1 AC-2 AC-6
// @req FR-UIDS-034 AC-1
/**
 * The decision requests docked as a side panel: the list, or the requests opened in the dock behind Back to list. The
 * side panel dock draws the header, folds and sizes it; this draws its buttons into that header.
 */
function DecisionDock({ dockRef, showsRequest, actionsHost, exportHost, list, onBack, onFloat, contentRef }: DecisionDockProps) {
  const [theme, toggleTheme] = useDecisionTheme();
  return (
    <>
      {actionsHost !== null && createPortal(
        <>
          {showsRequest && <IconButton icon="chevron-left" label={t('decision.dock.back')} onClick={onBack} />}
          {exportHost}
          <DecisionThemeToggle theme={theme} onToggle={toggleTheme} />
          <IconButton icon="restore" label={t('decision.dock.float')} onClick={onFloat} />
        </>,
        actionsHost,
      )}
      <div
        ref={(element) => { dockRef.current = element; }}
        className="decision-dock"
        aria-label={t('decision.dock.label')}
        data-decision-theme={theme}
        data-decision-key-host=""
        tabIndex={-1}
      >
        <div className="decision-dock-list" hidden={showsRequest}>
          <div className="decision-view">{list}</div>
        </div>
        <div className="decision-surface decision-surface-dock" hidden={!showsRequest} ref={contentRef} />
      </div>
    </>
  );
}

interface DecisionFrameProps {
  surface: DecisionSurface;
  frameId: string;
  popoutId: string;
  popoutTitleKey: MessageKey;
  title: string;
  onClose: () => void;
  surfaceRef?: (element: HTMLElement | null) => void;
  /** The header actions of this surface, drawn directly left of the theme toggle in the theme they are given. */
  actions?: (theme: DecisionTheme) => ReactNode;
  /** FR-DEC-019 AC-7: a page or phone surface drawn over the others (a modeless window is raised instead). */
  front?: boolean;
  /** FR-DEC-020 AC-5 AC-6 AC-7: how the window goes out on its own and reports where the user put it. */
  popoutOptions?: WindowPopoutOptions;
  children: ReactNode;
}

// @req FR-DEC-011 AC-9
/** The header toggle: a sun that switches to light while dark, a moon that switches to dark while light. */
function DecisionThemeToggle({ theme, onToggle }: { theme: DecisionTheme; onToggle: () => void }) {
  return (
    <IconButton
      icon={theme === 'dark' ? 'sun' : 'moon'}
      label={t(theme === 'dark' ? 'decision.theme.toLight' : 'decision.theme.toDark')}
      className="decision-theme-toggle"
      onClick={onToggle}
    />
  );
}

// @req FR-DEC-003 AC-14
// @req FR-DEC-008 AC-1
// @req FR-DEC-011 AC-1 AC-5 AC-9 AC-10
/**
 * The surface a decision view is drawn in: a modeless WindowDialog that can pop out, or a page or phone
 * screen. Its outermost element carries the decision theme, so only the surface changes and a window
 * keeps the theme when it goes out; the mermaid blocks inside read it from the context.
 */
function DecisionFrame({ surface, frameId, popoutId, popoutTitleKey, title, onClose, surfaceRef, actions, front = false, popoutOptions, children }: DecisionFrameProps) {
  const [theme, toggleTheme] = useDecisionTheme();
  // @req FR-DEC-003 AC-17 AC-18 AC-19 AC-20: each window holds its own maximize, the editor's placement rule, and
  // never stores it; while it is out the control is hidden and the state waits for its return.
  const [placement, setPlacement] = useState<EditorWindowPlacementState>(FLOATING);
  const popped = usePoppedWindow(popoutId) !== null;
  // @req FR-UIDS-033 AC-3: in the mobile layout, as for the file explorer, a window has no maximize.
  const { isMobile } = useResponsive();
  const canPlace = surface === 'window' && !isMobile;
  const maximized = canPlace && placement.placement === 'stage';
  const stageRect = useStageRect(maximized && !popped);
  // A hidden or missing stage (the Settings screen) has nothing to fill, so maximize waits for it.
  const toggleMaximized = useCallback(() => {
    const stageShown = measureStage() !== null;
    setPlacement((current) => (current.placement !== 'stage' && !stageShown ? current : toggleMaximize(current)));
  }, []);
  const themed = <DecisionThemeContext.Provider value={theme}>{children}</DecisionThemeContext.Provider>;
  const toggle = <>{actions?.(theme)}<DecisionThemeToggle theme={theme} onToggle={toggleTheme} /></>;
  if (surface === 'window') {
    const windowActions = (
      <>
        {toggle}
        {canPlace && !popped && (
          <IconToggleButton
            pressed={maximized}
            icons={{ on: 'restore', off: 'maximize' }}
            label={t('decision.window.maximize')}
            onToggle={toggleMaximized}
          />
        )}
      </>
    );
    return (
      <WindowDialog
        dialogId={frameId}
        title={title}
        mode="modeless"
        defaultRect={DEFAULT_RECT}
        minSize={MIN_SIZE}
        onClose={onClose}
        showCloseButton
        surfaceClassName="decision-window"
        surfaceAttributes={{ 'data-decision-theme': theme }}
        titlebarActions={windowActions}
        popout={{ id: popoutId, titleKey: popoutTitleKey, ...popoutOptions }}
        rect={maximized ? stageRect ?? undefined : undefined}
        movable={!maximized}
        resizable={!maximized}
        onTitlebarDoubleClick={canPlace ? toggleMaximized : undefined}
      >
        <div className="decision-surface decision-surface-window" data-decision-surface="window" ref={surfaceRef}>{themed}</div>
      </WindowDialog>
    );
  }

  return (
    <section className={`decision-surface decision-surface-${surface}${front ? ' decision-surface-front' : ''}`} data-decision-surface={surface} data-decision-theme={theme} role="dialog" aria-modal="false" aria-label={title} ref={surfaceRef}>
      <div className="decision-surface-bar">
        <span className="decision-surface-title">{title}</span>
        {toggle}
        <IconButton icon="close" label={t('common.close')} onClick={onClose} />
      </div>
      {themed}
    </section>
  );
}

export interface DecisionListWindowProps {
  surface: DecisionSurface;
  /** The rows of the decisions:changed feed (useDecisions). */
  rows: readonly DecisionListRow[];
  workspaceId: string | null;
  client: DecisionListClient;
  onClose: () => void;
  /** FR-DEC-019: Send all of the waiting results. */
  batch?: DecisionListBatch;
}

// @req FR-DEC-008 AC-1 AC-7
// @req FR-DEC-021 AC-6
/** The list of decision requests, a surface mode of the decision window; on a desktop it can dock to the sidebar. */
export function DecisionListWindow({ surface, rows, workspaceId, client, onClose, batch }: DecisionListWindowProps) {
  const front = useDecisionListInFront();
  const { isMobile } = useResponsive();
  const popped = usePoppedWindow('decision-list') !== null;
  const canDock = surface === 'window' && !isMobile && !popped;
  const dockList = useCallback(() => {
    decisionDockStore.dockList();
    closeDecisionList();
  }, []);
  const actions = useCallback(() => (canDock ? <IconButton icon="sidebar" label={t('decision.dock.attach')} onClick={dockList} /> : null), [canDock, dockList]);
  return (
    <DecisionFrame surface={surface} front={front} frameId={DECISION_LIST_DIALOG_ID} popoutId="decision-list" popoutTitleKey="decision.list.title" title={t('decision.list.title')} onClose={onClose} actions={actions}>
      <div className="decision-view">
        <DecisionList rows={rows} workspaceId={workspaceId} client={client} batch={batch} phone={surface === 'mobile'} />
      </div>
    </DecisionFrame>
  );
}
