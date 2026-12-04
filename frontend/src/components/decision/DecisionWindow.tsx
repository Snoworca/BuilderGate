// FR-DEC-003: the decision window. One component tree for every surface (AC-14): in a modeless
// WindowDialog that can go out into a separate browser window, or filling a page or a phone screen.
// The request is data drawn by BuilderGate, never HTML of the agent (AC-1). The user's in-progress
// choices live here and are saved as the server draft on each change (AC-9); a reread replaces only
// the server record (AC-10).
// FR-DEC-007: the summary shows what will be typed and where, a banner shows the delivery once decided, and a
// target picker lets the user type the result into another session or only record it.
// FR-DEC-013: a decision whose delivery ended can be decided again as a correction, and a request replaced by a
// new one says so with a link to it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { activeLanguage, t, type MessageKey } from '../../i18n/i18n.ts';
import { IconButton } from '../common/IconButton';
import { WindowDialog } from '../dialog/WindowDialog';
import { Button, Chip } from '../ui';
import type { ChipTone } from '../ui';
import { DecisionDeliveryBanner } from './DecisionDeliveryBanner.tsx';
import { DecisionItemCard } from './DecisionItemCard.tsx';
import { DecisionMarkdown } from './DecisionMarkdown.tsx';
import { DecisionSummary } from './DecisionSummary.tsx';
import { DecisionTargetPicker } from './DecisionTargetPicker.tsx';
import {
  answerOf,
  answeredCount,
  chosenAnswers,
  choicesFromAnswers,
  createDraftSaver,
  enterWarningDue,
  rememberEnterWarning,
  EMPTY_CHOICE,
  firstUnanswered,
  isDecidedElsewhere,
  isUnanswered,
  offersDecideAgain,
  readDecisionDocument,
  type DecisionAnswerInput,
  type DecisionCallResult,
  type DecisionChoice,
  type DecisionClient,
  type DecisionDeliveryAction,
  type DecisionDeliveryView,
  type DecisionDocItem,
  type DecisionRecord,
  type DecisionStatus,
  type DecisionTargetCandidate,
  type DecisionWarningStorage,
  type DraftSaver,
} from './decisionModel.ts';
import { isDeliveryTargetGone, rankDecisionTargets, showsTargetPicker } from './decisionTargetModel.ts';
import { openDecision, useDecisionRereadToken } from './decisionWindowStore.ts';
import './DecisionWindow.css';

/** Where the decision window is drawn; every surface renders the same view. */
export type DecisionSurface = 'window' | 'page' | 'mobile';

export interface DecisionWindowProps {
  id: string;
  surface: DecisionSurface;
  client: DecisionClient;
  onClose: () => void;
  /** Brings the terminal of a session forward (FR-DEC-007 AC-3); without it Go to terminal is disabled. */
  onGoToTerminal?: (sessionKey: string) => void;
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

const DEFAULT_RECT = { x: 160, y: 72, width: 760, height: 720 };
const MIN_SIZE = { width: 420, height: 360 };

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The request time in the UI language (FR-I18N-008), or as stored when it is not a date. */
function formatRequestTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(activeLanguage(), { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

/** The browser storage that remembers the one-time Press Enter too warning; null where there is none. */
const warningStorage = (): DecisionWarningStorage | null => (typeof localStorage === 'undefined' ? null : localStorage);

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
export function DecisionWindow({ id, surface, client, onClose, onGoToTerminal }: DecisionWindowProps) {
  const [record, setRecord] = useState<DecisionRecord | null>(null);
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
  const [pressEnter, setPressEnter] = useState(false);
  const [enterWarning, setEnterWarning] = useState(false);
  const [pickerAsked, setPickerAsked] = useState(false);
  const [targets, setTargets] = useState<DecisionTargetCandidate[]>([]);
  const [correcting, setCorrecting] = useState(false);
  /** FR-DEC-013 AC-2: the revision of the decision being decided again, sent as expectedRevision; null when not correcting. */
  const correctingRef = useRef<number | null>(null);
  const pressEnterRef = useRef(false);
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

  const doc = useMemo(() => readDecisionDocument(record?.request), [record?.request]);

  // @req FR-DEC-007 AC-1 AC-3
  /** The delivery and, while pending, the server preview of the draft; a later read wins over an earlier one. */
  const takeDelivery = useCallback((next: DecisionDeliveryView) => {
    deliverySeqRef.current += 1;
    setDelivery(next);
    setDeliveryReadAt(Date.now());
  }, []);
  const readDelivery = useCallback(() => {
    const seq = ++deliverySeqRef.current;
    clientRef.current.delivery(id).then((result) => {
      if (seq !== deliverySeqRef.current || !result.ok) return;
      setDelivery(result.delivery);
      setDeliveryReadAt(Date.now());
    }, () => undefined);
  }, [id]);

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

  const putChoices = useCallback((next: DecisionChoice[]) => {
    choicesRef.current = next;
    setChoices(next);
  }, []);

  // @req FR-DEC-003 AC-7 AC-9 AC-10 AC-11
  /** Takes a server record: the choices are read from it once, then only the answers of a request no longer pending replace them. */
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
    setLoadError(null);
    // @req FR-DEC-013 AC-2: a correction ends once the decision it corrects is no longer the current one.
    if (correctingRef.current !== null && (next.status !== 'decided' || next.revision !== correctingRef.current)) {
      correctingRef.current = null;
      setCorrecting(false);
    }
    if (choicesRef.current === null) {
      putChoices(choicesFromAnswers(nextDoc, next.status === 'pending' || next.answers.length === 0 ? next.draft : next.answers));
    } else if (next.status !== 'pending' && next.answers.length > 0 && correctingRef.current === null) {
      putChoices(choicesFromAnswers(nextDoc, next.answers));
    }
  }, [putChoices]);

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

  // @req FR-DEC-003 AC-9
  /** Made on the first change: one draft request at a time for this window. */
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

  const readOnly = record === null || (record.status !== 'pending' && !correcting);
  const locked = readOnly || busy;

  // @req FR-DEC-003 AC-9
  // @req FR-DEC-013 AC-2
  const change = useCallback((item: DecisionDocItem, next: DecisionChoice) => {
    const current = choicesRef.current;
    const correction = correctingRef.current !== null;
    if (current === null || (recordRef.current?.status !== 'pending' && !correction) || submittingRef.current) return;
    putChoices(current.map((choice, index) => (index === item.no - 1 ? next : choice)));
    setHintItem((shown) => (shown === item.no ? null : shown));
    // A correction is sent whole by its Decide; until then the draft stays the earlier decision.
    if (correction) return;
    // An accepted draft echoes the pending state the screen already shows, so it neither replaces the
    // record nor cancels a reread; only a refusal carries newer state (AC-10, AC-11). A refused or
    // failed save keeps its answers for the next one, so the error clears only once they are saved.
    saverRef.current ??= createDraftSaver(async (answers) => {
      const result = await clientRef.current.saveDraft(id, { answers, uiLang: activeLanguage() });
      if (result.ok) {
        setError(null);
        // @req FR-DEC-007 AC-1: the preview follows the saved draft, as the server formats it.
        readDelivery();
      } else takeAnswer(result);
      return result.ok;
    }, (failure) => setError(messageOf(failure)));
    void saverRef.current.save(answerOf(item, next));
  }, [id, putChoices, takeAnswer, readDelivery]);

  // @req FR-DEC-003 AC-9: one onChange and cardRef per item for the request, so a memoized card that did not change is not drawn again.
  const itemCallbacks = useMemo(() => new Map(doc.items.map((item) => [item.no, {
    onChange: (next: DecisionChoice) => change(item, next),
    cardRef: (element: HTMLElement | null) => {
      if (element) cardRefs.current.set(item.no, element);
      else cardRefs.current.delete(item.no);
    },
  }])), [doc, change]);

  // @req FR-DEC-003 AC-8 AC-15
  // @req FR-DEC-007 AC-2
  /** enterConfirmed: the user went past the one-time Press Enter too warning. */
  const decide = useCallback(async (enterConfirmed = false) => {
    const current = choicesRef.current;
    const expectedRevision = correctingRef.current;
    if (current === null || (recordRef.current?.status !== 'pending' && expectedRevision === null) || submittingRef.current) return;
    const first = firstUnanswered(doc, current);
    if (first !== null) {
      setHintItem(first);
      const card = cardRefs.current.get(first);
      card?.scrollIntoView?.({ block: 'nearest' });
      card?.focus({ preventScroll: true });
      return;
    }
    setHintItem(null);
    if (!enterConfirmed && enterWarningDue(pressEnterRef.current, warningStorage())) {
      setEnterWarning(true);
      return;
    }
    setEnterWarning(false);
    setBusy(true);
    submittingRef.current = true;
    const answers = doc.items.map((item, index) => answerOf(item, current[index] ?? EMPTY_CHOICE));
    lastSubmittedRef.current = answers;
    const result = await clientRef.current.submit(id, {
      answers, uiLang: activeLanguage(), pressEnter: pressEnterRef.current, ...(expectedRevision === null ? {} : { expectedRevision }),
    })
      .catch((failure: unknown): DecisionCallResult => ({ ok: false, code: 'NETWORK', message: messageOf(failure) }));
    submittingRef.current = false;
    if (result.ok) {
      ownDecidedAtRef.current = result.decision.decidedAt;
      lastSubmittedRef.current = null;
      readDelivery();
    }
    setBusy(false);
    takeAnswer(result);
    // @req FR-DEC-013 AC-2: a correction that lost shows the decision that won, and says its own was not taken.
    if (!result.ok && result.decision && expectedRevision !== null) setError(result.message);
    // A reread that came while the submit was on its way could not tell whose decision it showed;
    // with the submit over and its reply lost, the record it read is judged again (AC-11).
    if (!result.ok && !result.decision && recordRef.current !== null) applyRecord(recordRef.current);
  }, [doc, id, takeAnswer, applyRecord, readDelivery]);

  // @req FR-DEC-007 AC-2
  const confirmEnter = useCallback(() => {
    rememberEnterWarning(warningStorage());
    void decide(true);
  }, [decide]);

  const changePressEnter = useCallback((on: boolean) => {
    pressEnterRef.current = on;
    setPressEnter(on);
    setEnterWarning(false);
  }, []);

  // @req FR-DEC-013 AC-1 AC-2
  /** Decide again: the choices open from the decision on screen, and its Press Enter too, until Decide or Keep. */
  const startCorrection = useCallback(() => {
    const current = recordRef.current;
    if (current === null || !offersDecideAgain(current)) return;
    correctingRef.current = current.revision;
    setCorrecting(true);
    setHintItem(null);
    setError(null);
    changePressEnter(current.deliveryEnter === true);
  }, [changePressEnter]);

  // @req FR-DEC-013 AC-1
  /** Keep the earlier decision: the correction is dropped and the decided answers come back on screen. */
  const keepEarlier = useCallback(() => {
    const current = recordRef.current;
    correctingRef.current = null;
    setCorrecting(false);
    setHintItem(null);
    setEnterWarning(false);
    if (current !== null) putChoices(choicesFromAnswers(readDecisionDocument(current.request), current.answers));
  }, [putChoices]);

  // @req FR-DEC-007 AC-3 AC-4 AC-5 AC-6 AC-7
  /** A banner or picker action: Copy text stays in the browser, Choose another session without a session opens the picker. */
  const deliveryAction = useCallback(async (action: DecisionDeliveryAction, sessionKey?: string) => {
    if (action === 'copy-text') {
      const text = delivery?.text;
      if (text) void navigator.clipboard?.writeText(text).catch(() => undefined);
      return;
    }
    if (action === 'choose-session' && sessionKey === undefined) {
      setPickerAsked(true);
      readTargets();
      return;
    }
    setBusy(true);
    const failed = (failure: unknown) => ({ ok: false as const, code: 'NETWORK', message: messageOf(failure) });
    if (action === 'cancel-and-edit') {
      const result = await clientRef.current.cancelDelivery(id).catch(failed);
      setBusy(false);
      takeAnswer(result);
      setPickerAsked(false);
      readDelivery();
      return;
    }
    const result = await clientRef.current.deliveryAction(id, action, sessionKey).catch(failed);
    setBusy(false);
    if (result.ok) {
      takeDelivery(result.delivery);
      takeAnswer({ ok: true, decision: result.decision });
      setPickerAsked(false);
      return;
    }
    takeAnswer({ ...result, message: result.message || result.code });
    readDelivery();
  }, [delivery, id, takeAnswer, takeDelivery, readDelivery, readTargets]);

  const titleText = t('decision.window.titleWithId', { id });

  let body;
  if (record === null || choices === null) {
    body = (
      <div className="decision-view">
        <p className="decision-loading" role={loadError === null ? 'status' : 'alert'}>
          {loadError === null ? t('decision.loading') : `${t('decision.loadFailed')} ${loadError}`}
        </p>
      </div>
    );
  } else {
    const answered = doc.items.filter((item, index) => !isUnanswered(item, choices[index] ?? EMPTY_CHOICE)).length;
    // @req FR-DEC-007 AC-1 AC-4: where the result goes, and whether that session is gone.
    const decidedDelivery = record.status === 'pending' ? null : delivery;
    const targetKey = decidedDelivery?.targetSessionKey ?? record.deliveryTargetSessionKey ?? record.requesterSessionKey;
    const targetGone = decidedDelivery !== null ? isDeliveryTargetGone(record, decidedDelivery) : !record.requesterAlive;
    const targetAlias = targetGone ? null
      : targetKey === record.requesterSessionKey ? record.requesterAlias
      : targets.find((target) => target.sessionKey === targetKey)?.alias ?? targetKey;
    const pickerShown = showsTargetPicker(record, decidedDelivery, pickerAsked);
    const targetList = pickerShown && decidedDelivery !== null
      ? rankDecisionTargets({ cwd: record.cwd, agentKind: record.agentKind, workspaceId: record.workspaceId }, targets, decidedDelivery.targetSessionKey)
      : null;
    const elapsedMs = decidedDelivery?.elapsedMs == null ? null : decidedDelivery.elapsedMs + Math.max(0, now - deliveryReadAt);
    body = (
      <div className="decision-view">
        <header className="decision-header">
          <div className="decision-title">{record.title || doc.title}</div>
          <div className="decision-meta">
            <span className="decision-requester">
              <span className="decision-meta-label">{t('decision.header.requestedBy')}</span>
              <span className="decision-requester-alias">{record.requesterAlias}</span>
            </span>
            <time className="decision-time" dateTime={record.createdAt}>{formatRequestTime(record.createdAt)}</time>
            <Chip tone={STATUS_TONE[record.status] ?? 'neutral'} className="decision-status">{t(STATUS_LABEL[record.status] ?? 'decision.status.pending')}</Chip>
            <span className="decision-agent-mark">{t('decision.header.agentMark')}</span>
          </div>
        </header>
        {elsewhere && <p className="decision-elsewhere" role="status">{t('decision.readOnly.decidedElsewhere')}</p>}
        {record.status === 'superseded' && record.replacedBy ? (
          <p className="decision-replaced" role="status">
            {t('decision.replaced.notice')}
            {' '}
            <Button size="md" className="decision-replaced-open" onClick={() => openDecision(record.replacedBy!)}>
              {t('decision.replaced.open', { id: record.replacedBy })}
            </Button>
          </p>
        ) : null}
        {decidedDelivery !== null && (
          <DecisionDeliveryBanner
            delivery={decidedDelivery}
            elapsedMs={elapsedMs}
            deliveredAtLabel={decidedDelivery.deliveredAt === null ? null : formatRequestTime(decidedDelivery.deliveredAt)}
            busy={busy}
            onAction={(action) => { void deliveryAction(action); }}
            onGoToTerminal={onGoToTerminal === undefined || targetKey === null ? undefined : () => onGoToTerminal(targetKey)}
          />
        )}
        {targetList !== null && (
          <DecisionTargetPicker
            key={targetList.preselected ?? ''}
            list={targetList}
            busy={busy}
            allowRecordOnly
            onChoose={(sessionKey) => { void deliveryAction('choose-session', sessionKey); }}
            onRecordOnly={() => { void deliveryAction('record-only'); }}
            onClose={pickerAsked ? () => setPickerAsked(false) : undefined}
          />
        )}
        {doc.background !== null && (
          <section className="decision-background">
            <h3 className="decision-section-title">{t('decision.background.title')}</h3>
            <div className="decision-background-text"><DecisionMarkdown text={doc.background} references={doc.references} /></div>
          </section>
        )}
        <div className="decision-items">
          {doc.items.map((item, index) => {
            const choice = choices[index] ?? EMPTY_CHOICE;
            const callbacks = itemCallbacks.get(item.no)!;
            return (
              <DecisionItemCard
                key={item.no}
                item={item}
                references={doc.references}
                choice={choice}
                readOnly={locked}
                hint={hintItem === item.no ? hintFor(item, choice) : null}
                onChange={callbacks.onChange}
                cardRef={callbacks.cardRef}
              />
            );
          })}
        </div>
        <DecisionSummary
          answered={answered}
          total={doc.items.length}
          readOnly={readOnly}
          busy={busy}
          error={error}
          onDecide={() => { void decide(); }}
          answers={chosenAnswers(doc, choices)}
          targetAlias={targetAlias}
          pressEnter={record.status === 'pending' || correcting ? pressEnter : record.deliveryEnter === true}
          onPressEnterChange={changePressEnter}
          preview={correcting ? null : delivery?.text ?? null}
          recorded={!correcting && decidedDelivery?.state === 'recorded'}
          enterWarning={enterWarning && !readOnly}
          onEnterConfirm={confirmEnter}
          onEnterBack={() => setEnterWarning(false)}
          correction={correcting ? 'correcting' : offersDecideAgain(record) ? 'offered' : null}
          onDecideAgain={startCorrection}
          onKeepEarlier={keepEarlier}
        />
      </div>
    );
  }

  if (surface === 'window') {
    return (
      <WindowDialog
        dialogId={`decision-window-${id}`}
        title={titleText}
        mode="modeless"
        defaultRect={DEFAULT_RECT}
        minSize={MIN_SIZE}
        onClose={onClose}
        showCloseButton
        surfaceClassName="decision-window"
        popout={{ id: `decision-${id}`, titleKey: 'decision.window.title' }}
      >
        <div className="decision-surface decision-surface-window" data-decision-surface="window">{body}</div>
      </WindowDialog>
    );
  }

  return (
    <section className={`decision-surface decision-surface-${surface}`} data-decision-surface={surface} role="dialog" aria-modal="false" aria-label={titleText}>
      <div className="decision-surface-bar">
        <span className="decision-surface-title">{titleText}</span>
        <IconButton icon="close" label={t('common.close')} onClick={onClose} />
      </div>
      {body}
    </section>
  );
}
