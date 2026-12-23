// The conversation pane (mockups ①, ⑥, ⑨, ⑩): header with members, the hold
// and host-offline banners, the log with day separators and folds, the composer.
// A hidden room says so in its header; a room joined from the public-room list
// offers to add my sessions (public-room mockup ②, ④). After adding the participants as contacts, a notice tells how
// many are still not contacts; a newcomer's acceptance card shows here, to me only (join contacts mockup ③, ⑤).
// A sent message shows at once as a pending row; the rows of a room go out in order and a failed one offers retry and remove.
// The filter in the header leaves the messages on screen that this PC sent or got.
// @req FR-MSG-002 FR-MSG-005 FR-MSG-009 FR-MSG-011 FR-MSG-013 FR-MSG-020 FR-MSG-018 FR-MSG-019 FR-MSG-025 FR-MSG-042 FR-MSG-043
import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from '../ui';
import { ContextMenu } from '../ContextMenu';
import type { ContextMenuItem } from '../ContextMenu';
import { t, tn } from '../../i18n/i18n.ts';
import { messengerApi, roomFileUploadPort } from '../../services/api.ts';
import type { McpSessionRecord } from '../../types';
import { Composer } from './Composer.tsx';
import { PersonAvatar } from './JoinContactsDialog.tsx';
import { MessageItem, SystemLine, systemLineText } from './MessageItem.tsx';
import { copyReportingFailure, messengerActions } from './messengerActions.ts';
import { buildMessageMenu, buildSystemLineMenu, nextMessageIndex, useMessengerMenu, type MenuBuilder } from './messengerContextMenu.ts';
import type { MentionRoom } from './mentions.ts';
import type { PickerSource } from './mentionPicker.ts';
import { agentChip, foldAgentRuns, joinContactsNoticeCount, mergeRoomMessages, moveSuggestion, pendingMessage, senderView, sessionAgentNote, composerNotice } from './messengerModel.ts';
import { itemId, useLogAnchor, type Place } from './logAnchor.ts';
import { onlyMine } from './messengerMine.ts';
import { dayKey, errorText, formatDay, formatTime } from './messengerFormat.ts';
import { joinNoticeVisible, roomVisibility } from './messengerWindowModel.ts';
import type { MessengerState, PendingFile, RoomMessage, RoomSummary, SendResult } from './messengerTypes.ts';
import { createRoomSendQueue, newClientMsgId } from './roomSendQueue.ts';
import type { UseRoomDetailResult } from './useMessenger.ts';
import { personDisplayText, personLabel } from './messengerNames.ts';
import { useMessengerNames } from './messengerNamesContext.ts';

interface RoomViewProps {
  summary: RoomSummary | undefined;
  state: MessengerState;
  room: UseRoomDetailResult;
  localSessions: McpSessionRecord[];
  showBack: boolean;
  onBack: () => void;
  onOpenMembers: () => void;
  /** FR-MSG-012 AC-1: open the members panel with focus on the move control. */
  onOpenMove: () => void;
  onInvite: () => void;
  /** FR-MSG-020 AC-14: the person-only notice was closed; the room list refetches. */
  onJoinNoticeClosed: () => void;
  /** FR-MSG-018 AC-3: an acceptance card was answered; the messenger state refetches. */
  onJoinCardAnswered: () => void;
  /** FR-MSG-019: a mention to put in front of the composer's text. */
  composerInsert: { text: string; id: number } | null;
  /** FR-MSG-019: 「지정해서 답하기」 asks for a mention in the composer. */
  onMention: (text: string) => void;
}

// @req FR-MSG-025 AC-3: one queue for the page, so a room's pending rows outlive switching rooms.
const sendListeners = new Set<() => void>();
const roomSends = createRoomSendQueue<SendResult>({
  send: (roomId, text, clientMsgId, attachments) => messengerApi.send(roomId, text, clientMsgId, attachments),
  // @req FR-MSG-033 AC-13
  reupload: (roomId, body) => roomFileUploadPort.put(roomId, body, new AbortController().signal, () => undefined),
  makeId: newClientMsgId,
  onChange: () => { for (const listener of sendListeners) listener(); },
});
const subscribeSends = (listener: () => void) => {
  sendListeners.add(listener);
  return () => { sendListeners.delete(listener); };
};

/** The text selected inside `element`, or '' when the selection is elsewhere or empty. */
function selectionInside(element: HTMLElement): string {
  // @req FR-MSG-022 AC-7: the selection of the window the log is in.
  const selection = (element.ownerDocument.defaultView ?? window).getSelection();
  if (!selection || selection.isCollapsed || !element.contains(selection.anchorNode) || !element.contains(selection.focusNode)) return '';
  return selection.toString();
}

export function RoomView({
  summary, state, room, localSessions, showBack, onBack, onOpenMembers, onOpenMove, onInvite, onJoinNoticeClosed, onJoinCardAnswered, composerInsert, onMention,
}: RoomViewProps) {
  const me = state.me.name;
  const names = useMessengerNames();
  const detail = room.detail;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  // @req FR-MSG-042 AC-1
  const [mineOnly, setMineOnly] = useState(false);
  /** Where the filter was turned on (null: at the end), and the filtered log's scroll position right after. */
  const placeRef = useRef<{ place: Place | null; filteredTop: number | null } | null>(null);
  const [notice, setNotice] = useState<'waiting-host' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [noticeClosed, setNoticeClosed] = useState(false);
  const [contactsNoticeClosed, setContactsNoticeClosed] = useState(false);
  // @req FR-MSG-027 AC-4 AC-5 AC-7: 'saving' hides the banner while the choice is sent and the room reloads; once saved the
  // server's moveSuggested drives the banner, so turning the suggestion back on in Settings shows it again here.
  const [moveHide, setMoveHide] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [cardBusy, setCardBusy] = useState(false);
  // @req FR-MSG-033 AC-2: the drop cover while files are dragged over the room, and the files dropped last.
  const [dragging, setDragging] = useState(false);
  const [dropped, setDropped] = useState<{ files: readonly File[]; id: number } | null>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const atBottomRef = useRef(true);
  const readSeqRef = useRef(0);
  // FR-MSG-019 AC-7: one message of the log holds the focus; Up and Down move it.
  // Kept by message, not by position, so loading older messages does not move it.
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const menu = useMessengerMenu();

  const roomData = detail?.room;
  const sessions = roomData?.sessions ?? [];
  const joinedPeople = roomData?.people.filter((person) => person.state === 'joined') ?? [];
  const hostOnline = detail?.host.online ?? summary?.hostOnline ?? true;
  const hostNode = roomData?.hostNode ?? summary?.hostNode ?? '';
  const roomId = roomData?.id ?? summary?.id ?? '';
  const pendingRows = useSyncExternalStore(subscribeSends, () => roomSends.rows(roomId));
  // @req FR-MSG-025 AC-4: a pending row gives way to the room's own copy of the message.
  const messages = useMemo(
    () => (pendingRows.length === 0 ? room.messages : mergeRoomMessages(room.messages, [], [], pendingRows.map((row) => pendingMessage(row, roomId, me)))),
    [room.messages, pendingRows, roomId, me],
  );

  const mentionRoom = useMemo<MentionRoom>(() => ({
    me,
    people: joinedPeople.map((person) => person.node),
    sessions: sessions.map((session) => ({ id: session.id, node: session.node, name: session.name })),
  }), [me, joinedPeople, sessions]);

  const pickerSource = useMemo<PickerSource>(() => {
    const connected = new Set(state.contacts.filter((contact) => contact.state === 'connected').map((contact) => contact.name.toLowerCase()));
    const statusOf = (sessionKey: string) => {
      const record = localSessions.find((candidate) => candidate.sessionKey === sessionKey);
      if (!record) return undefined;
      const chip = agentChip(record);
      return t(chip.key, chip.params);
    };
    return {
      people: joinedPeople
        .filter((person) => person.node !== me)
        .map((person) => ({
          node: person.node,
          // @req FR-MSG-021 AC-2
          label: personLabel(names.labels, person.node) ?? undefined,
          connected: connected.has(person.node.toLowerCase()) || person.node === hostNode,
          sessions: sessions.filter((session) => session.node === person.node).map((session) => ({ name: session.name })),
        })),
      mine: sessions.filter((session) => session.node === me).map((session) => ({ name: session.name, status: statusOf(session.sessionKey) })),
    };
  }, [state.contacts, localSessions, joinedPeople, sessions, me, hostNode, names.labels]);

  const allItems = useMemo(() => foldAgentRuns(messages, expanded), [messages, expanded]);
  const items = useMemo(() => (mineOnly ? onlyMine(allItems, me, sessions) : allItems), [allItems, mineOnly, me, sessions]);
  const navIds = items.flatMap((item) => (item.kind === 'fold' ? [] : [item.message.clientMsgId]));
  // @req FR-MSG-043 AC-1 AC-2: the log no longer follows its end once messages were shown above the reader's place.
  const anchor = useLogAnchor(logRef, items, () => { atBottomRef.current = false; });
  const lastSeq = room.messages.reduce((max, message) => Math.max(max, message.seq ?? 0), 0);

  // Read when the bottom of the log is visible (mockup ① 읽음 처리).
  const markReadIfAtBottom = () => {
    const log = logRef.current;
    if (!log || !roomData) return;
    atBottomRef.current = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    // @req FR-MSG-042 AC-7: messages the filter hides were not read.
    if (!mineOnly && atBottomRef.current && lastSeq > readSeqRef.current) {
      readSeqRef.current = lastSeq;
      void messengerApi.markRead(roomData.id, lastSeq).catch(() => undefined);
    }
  };

  useEffect(() => {
    readSeqRef.current = 0;
    atBottomRef.current = true;
    setExpanded(new Set());
    setMineOnly(false);
    anchor.release();
    setNotice(null);
  }, [roomData?.id]);

  useEffect(() => {
    if (roomId !== '') roomSends.forget(roomId, new Set(room.messages.map((message) => message.clientMsgId)));
  }, [roomId, room.messages]);

  useEffect(() => {
    const log = logRef.current;
    if (log && atBottomRef.current) log.scrollTop = log.scrollHeight;
    if (log && mineOnly && placeRef.current?.filteredTop === null) placeRef.current.filteredTop = log.scrollTop;
    markReadIfAtBottom();
  });

  // @req FR-MSG-033 AC-10: a photo that loads, or fails and shows its fallback, after the render changes the log's height; a
  // log that was at the bottom stays there.
  const logMounted = Boolean(detail && roomData);
  useEffect(() => {
    const log = logRef.current;
    if (!log) return undefined;
    const followNewest = () => { if (atBottomRef.current) log.scrollTop = log.scrollHeight; };
    log.addEventListener('load', followNewest, true);
    log.addEventListener('error', followNewest, true);
    return () => {
      log.removeEventListener('load', followNewest, true);
      log.removeEventListener('error', followNewest, true);
    };
  }, [logMounted]);

  if (!detail || !roomData) {
    return (
      <div className="msgr-chat">
        <div className="msgr-chat-h">
          {showBack && <BackButton onClick={onBack} />}
          <div className="msgr-ttl"><b>{summary?.name ?? ''}</b></div>
        </div>
        <div className="msgr-empty">{room.error ?? ''}</div>
      </div>
    );
  }

  const isCreator = roomData.createdBy === me;
  const move = moveSuggestion(roomData, me);
  const joinContacts = detail.joinContacts;
  const notContacts = joinContacts && !joinContacts.noticeClosed && !contactsNoticeClosed ? joinContactsNoticeCount(joinContacts.people, state.contacts, joinedPeople.map((person) => person.node)) : 0;
  const joinCards = (state.joinCards ?? []).filter((card) => card.roomId === roomData.id);
  const heldCount = room.messages.filter((message) => message.held).length;

  const run = async (action: () => Promise<unknown>) => {
    setActionError(null);
    try {
      await action();
      await room.reload();
    } catch (reason) {
      setActionError(errorText(reason));
    }
  };
  // @req FR-MSG-027 AC-4 AC-7: hidden at once, shown again if the save fails; after the save the server's answer decides.
  const hideMoveSuggestion = () => {
    setMoveHide('saving');
    void run(async () => {
      try {
        await messengerApi.patchSettings({ hideMoveSuggestion: true });
      } catch (reason) {
        setMoveHide('idle');
        throw reason;
      }
    }).then(() => setMoveHide((current) => (current === 'saving' ? 'saved' : current)));
  };
  // One answer at a time: the server drops the card with the first, so a second press would only report it gone.
  const answerCard = (newcomer: string, accept: boolean) => {
    setCardBusy(true);
    void run(async () => {
      await messengerApi.answerJoinCard(newcomer, accept);
      onJoinCardAnswered();
    }).finally(() => setCardBusy(false));
  };

  // @req FR-MSG-025 AC-1 AC-2: the row shows now; the answer only updates the notice and reloads the room.
  // A refusal (AMBIGUOUS_TARGET, TARGET_NOT_FOUND, …) arrives worded on the failed row.
  const afterSend = (result: SendResult | null) => {
    if (result === null) return;
    setNotice(result.status === 'waiting-host' ? 'waiting-host' : null);
    void room.reload();
  };
  const send = (text: string, files: PendingFile[]) => {
    atBottomRef.current = true;
    void roomSends.submit(roomData.id, text, files).then(afterSend);
  };
  // @req FR-MSG-031 AC-8: a row the keeping PC refused leaves the outbox and the log.
  const discardRefused = (clientMsgId: string) => { void run(() => messengerApi.discardFailed(roomData.id, clientMsgId)); };
  const failedRow = {
    onRetry: (clientMsgId: string) => { void roomSends.retry(roomData.id, clientMsgId).then(afterSend); },
    onRemove: (clientMsgId: string) => roomSends.remove(roomData.id, clientMsgId),
  };

  const avatars = [
    ...joinedPeople.map((person) => {
      const shown = names.person(person.node);
      return { key: person.node, tone: 'human' as const, title: personDisplayText(names.labels, person.node), initial: Array.from(shown)[0] ?? '?', dim: false };
    }),
    ...sessions.map((session) => {
      const view = senderView({ node: session.node, kind: 'agent', sessionKey: session.sessionKey }, me, sessions, names.labels);
      const note = sessionAgentNote(session);
      return { key: session.id, tone: view.tone, title: note === null ? view.name : `${view.name} · ${t(note)}`, initial: view.initial, dim: note !== null };
    }),
  ];

  const copy = copyReportingFailure(setActionError);
  const messageMenu = (message: RoomMessage): MenuBuilder => (element) => buildMessageMenu({
    message, me, room: mentionRoom, sessions, selection: selectionInside(element), actions: { copy, mention: onMention },
  });
  const systemMenu = (message: RoomMessage): MenuBuilder => (): ContextMenuItem[] => buildSystemLineMenu(systemLineText(message, me, sessions), copy);
  const messageLabel = (message: RoomMessage) => (message.from.node === me
    ? t('messenger.room.lastFromMe', { text: message.text })
    : t('messenger.room.lastFrom', { from: names.person(message.from.node), text: message.text }));
  const navCount = navIds.length;
  const focused = focusedId !== null && navIds.includes(focusedId) ? navIds.indexOf(focusedId) : navCount - 1;
  const navProps = (index: number, build: MenuBuilder, label: string) => ({
    tabIndex: index === focused ? 0 : -1,
    'data-msgr-nav': index,
    role: 'button',
    'aria-label': label,
    'aria-haspopup': 'menu' as const,
    onFocus: () => setFocusedId(navIds[index] ?? null),
    ...menu.trigger(build),
  });
  const moveFocus = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    const row = event.target as HTMLElement;
    if (row.dataset.msgrNav === undefined) return;
    event.preventDefault();
    const next = nextMessageIndex(Number(row.dataset.msgrNav), navCount, event.key);
    if (next === null) return;
    logRef.current?.querySelector<HTMLElement>(`[data-msgr-nav="${next}"]`)?.focus();
    // The focus scrolled the log; record that before the re-render would pin it to the bottom.
    markReadIfAtBottom();
  };

  // @req FR-MSG-043 AC-1
  const expandFold = (key: string, itemIndex: number) => {
    const below = items.slice(itemIndex + 1).find((item) => item.kind === 'message');
    anchor.reveal(below?.kind === 'message' ? below.message.clientMsgId : null, 'expand');
    atBottomRef.current = false;
    setExpanded((current) => new Set(current).add(key));
  };
  // @req FR-MSG-043 AC-2 AC-3: a run open at the top of the log stays open when earlier messages join it.
  const loadOlder = () => {
    const first = allItems[0];
    if (first?.kind === 'message') setExpanded((current) => new Set(current).add(first.message.clientMsgId));
    anchor.reveal(navIds[0] ?? null, 'older');
    atBottomRef.current = false;
    void room.loadOlder();
  };
  // @req FR-MSG-042 AC-1: the first message in view stays, or the nearest one after it that the other list has; else the newest shows.
  const toggleMine = () => {
    anchor.release();
    const here = atBottomRef.current ? null : anchor.firstVisible();
    if (mineOnly) {
      const back = placeRef.current;
      // The filter may fit in the view, which counts as its end: go back to the place it was turned on at.
      const place = back !== null && logRef.current?.scrollTop === back.filteredTop ? back.place : here;
      atBottomRef.current = place === null;
      if (place !== null) anchor.keep(place);
    } else {
      placeRef.current = { place: here, filteredTop: null };
      const staying = new Set(onlyMine(allItems, me, sessions).map(itemId));
      const kept = here === null ? undefined : items.slice(items.findIndex((item) => itemId(item) === here.id)).map(itemId).find((id) => staying.has(id));
      atBottomRef.current = kept === undefined;
      if (kept !== undefined) anchor.keep(anchor.placeOf(kept));
    }
    setMineOnly(!mineOnly);
  };

  const draggingFiles = (event: React.DragEvent<HTMLDivElement>) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const dropProps = {
    onDragOver: (event: React.DragEvent<HTMLDivElement>) => {
      if (!draggingFiles(event)) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave: (event: React.DragEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
    },
    onDrop: (event: React.DragEvent<HTMLDivElement>) => {
      if (!draggingFiles(event)) return;
      event.preventDefault();
      setDragging(false);
      setDropped((previous) => ({ files: Array.from(event.dataTransfer.files), id: (previous?.id ?? 0) + 1 }));
    },
  };

  let lastDay = '';
  let navIndex = 0;
  return (
    <div className="msgr-chat" {...dropProps}>
      {dragging && <div className="msgr-att-drop" aria-hidden="true">{t('messenger.attachment.dropCover')}</div>}
      <div className="msgr-chat-h">
        {showBack && <BackButton onClick={onBack} />}
        <div className="msgr-ttl">
          <b>{names.room(roomData.id, roomData.name)}</b>
          <span>
            {roomVisibility(roomData.settings) === 'hidden' && (
              <span className="msgr-hidden-tag" title={t('messenger.room.hiddenTitle')}>{t('messenger.room.hidden')}</span>
            )}
            {t('messenger.room.info', { host: roomData.hostNode, people: joinedPeople.length, sessions: sessions.length })}
          </span>
        </div>
        <button type="button" className="msgr-members" aria-label={t('messenger.room.members')} title={t('messenger.room.members')} onClick={onOpenMembers}>
          {avatars.slice(0, 6).map((avatar) => (
            <span key={avatar.key} className={`msgr-av msgr-av-sm msgr-av-${avatar.tone}${avatar.dim ? ' is-no-agent' : ''}`} title={avatar.title}>{avatar.initial}</span>
          ))}
          {avatars.length > 6 && <span className="msgr-av msgr-av-sm msgr-av-more">{`+${avatars.length - 6}`}</span>}
        </button>
        <Button
          size="sm"
          icon="filter"
          className="msgr-mine-btn"
          aria-pressed={mineOnly}
          aria-label={t('messenger.mine.toggle')}
          title={t('messenger.mine.toggle')}
          onClick={toggleMine}
        />
        <Button size="sm" icon="plus" onClick={onInvite}>{t('messenger.room.invite')}</Button>
      </div>

      {mineOnly && (
        <div className="msgr-banner msgr-banner-info msgr-mine-on" role="status">
          <span>{t('messenger.mine.on')}</span>
          <Button size="sm" variant="secondary" onClick={toggleMine}>{t('messenger.mine.showAll')}</Button>
        </div>
      )}
      {joinNoticeVisible(summary) && !noticeClosed && (
        <div className="msgr-banner msgr-banner-info msgr-joined-notice" role="status">
          <span aria-hidden="true">ⓘ</span>
          <span>{t('messenger.joined.personOnly')}</span>
          <Button size="sm" variant="secondary" onClick={onInvite}>{t('messenger.joined.addSessions')}</Button>
          <button
            type="button"
            className="msgr-banner-x"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={() => {
              setNoticeClosed(true);
              void messengerApi.dismissJoinNotice(roomData.id).then(onJoinNoticeClosed).catch((reason) => setActionError(errorText(reason)));
            }}
          >
            ✕
          </button>
        </div>
      )}
      {notContacts > 0 && (
        <div className="msgr-banner msgr-banner-info msgr-jc-notice" role="status">
          <span aria-hidden="true">ⓘ</span>
          <span>{tn('messenger.joinContacts.notice', notContacts)}</span>
          <button
            type="button"
            className="msgr-banner-x"
            aria-label={t('common.close')}
            title={t('common.close')}
            onClick={() => {
              setContactsNoticeClosed(true);
              void messengerApi.dismissJoinContactsNotice(roomData.id).catch((reason) => setActionError(errorText(reason)));
            }}
          >
            ✕
          </button>
        </div>
      )}
      {joinCards.map((card) => (
        <div key={card.newcomer} className="msgr-jc-card" role="group" aria-label={t('messenger.joinContacts.card.title', { name: card.newcomer })}>
          <PersonAvatar node={card.newcomer} />
          <div className="msgr-grow">
            <b>{t('messenger.joinContacts.card.title', { name: card.newcomer })}</b>
            <div className="msgr-hint">{t('messenger.joinContacts.scope')}</div>
          </div>
          <div className="msgr-card-acts">
            <Button size="sm" variant="secondary" disabled={cardBusy} onClick={() => answerCard(card.newcomer, false)}>{t('messenger.request.decline')}</Button>
            <Button size="sm" variant="primary" disabled={cardBusy} onClick={() => answerCard(card.newcomer, true)}>{t('messenger.request.accept')}</Button>
          </div>
        </div>
      ))}
      {!hostOnline && (
        <div className="msgr-banner msgr-banner-warn" role="status">
          <span aria-hidden="true">⏾</span>
          <span>
            <b>{t('messenger.hostOff.title', { host: hostNode, time: formatTime(detail.host.offlineSince) || '?' })}</b>{' '}
            {tn('messenger.hostOff.body', detail.outbox.length)}
          </span>
        </div>
      )}
      {move !== null && moveHide !== 'saving' && (
        <div className="msgr-banner msgr-banner-info" role="status">
          <span aria-hidden="true">ⓘ</span>
          <span>{t('messenger.room.moveSuggested', { hours: move.hours })}</span>
          <Button size="sm" variant="secondary" onClick={onOpenMove}>{t('messenger.settings.transfer')}</Button>
          {/* @req FR-MSG-027 AC-3 */}
          <Button size="sm" variant="secondary" onClick={hideMoveSuggestion}>{t('messenger.room.moveSuggestedHide')}</Button>
        </div>
      )}
      {moveHide === 'saved' && move === null && <div className="msgr-ok msgr-err-pad" role="status">{t('messenger.room.moveSuggestedHidden')}</div>}
      {(summary?.invitesWaitingHost?.length ?? 0) > 0 && (
        <div className="msgr-banner msgr-banner-warn" role="status">
          <span aria-hidden="true">⏾</span>
          <span>{t('messenger.room.invitesWaitingHost', { names: summary?.invitesWaitingHost?.join(', ') ?? '', host: hostNode })}</span>
        </div>
      )}
      {(summary?.invitedPending.length ?? 0) > 0 && (
        <div className="msgr-pending">
          {summary?.invitedPending.map((node) => (
            <span key={node} className="msgr-pill msgr-pill-wait">{t('messenger.room.invitePending', { name: node })}</span>
          ))}
        </div>
      )}

      <div
        className="msgr-log"
        ref={logRef}
        onScroll={() => { anchor.scrolled(); markReadIfAtBottom(); }}
        onKeyDown={moveFocus}
      >
        {room.hasOlder && (
          <Button size="sm" variant="secondary" className="msgr-older" onClick={loadOlder}>
            {t('messenger.room.loadOlder')}
          </Button>
        )}
        {allItems.length === 0 && <div className="msgr-empty">{t('messenger.room.empty')}</div>}
        {/* @req FR-MSG-042 AC-6 */}
        {mineOnly && allItems.length > 0 && navIds.length === 0 && (
          <div className="msgr-empty">{t(room.hasOlder || items.length > 0 ? 'messenger.mine.emptyMore' : 'messenger.mine.empty')}</div>
        )}
        {items.map((item, itemIndex) => {
          const at = item.kind === 'fold' ? item.firstAt : item.message.at;
          const day = dayKey(at);
          const separator = day !== lastDay ? <div className="msgr-day-sep">{formatDay(at)}</div> : null;
          lastDay = day;
          if (item.kind === 'fold') {
            return (
              <Fragment key={`fold:${item.key}`}>
                {separator}
                <div className="msgr-folded" data-msgr-fold={itemId(item)}>
                  {t('messenger.fold.summary', { count: item.count, from: formatTime(item.firstAt), to: formatTime(item.lastAt) })}
                  <Button size="sm" variant="secondary" onClick={() => expandFold(item.key, itemIndex)}>{t('messenger.fold.expand')}</Button>
                </div>
              </Fragment>
            );
          }
          const message = item.message;
          const index = navIndex;
          navIndex += 1;
          const kickable = isCreator && message.system?.event === 'invited' && message.system.subject !== undefined
            && message.system.actor !== me
            && roomData.people.some((person) => person.node === message.system?.subject);
          return (
            <Fragment key={message.clientMsgId}>
              {separator}
              {message.system !== undefined || message.from.kind === 'system'
                ? <SystemLine message={message} me={me} sessions={sessions} onKick={kickable ? (node) => void run(() => messengerActions.removePerson(roomData.id, node)) : undefined} rowProps={navProps(index, systemMenu(message), systemLineText(message, me, sessions))} />
                : <MessageItem message={message} room={mentionRoom} me={me} sessions={sessions} delivery={{ hostOnline, hostNode }} rowProps={navProps(index, messageMenu(message), messageLabel(message))} {...(message.pending?.state === 'failed' ? failedRow : {})} onDiscard={discardRefused} />}
            </Fragment>
          );
        })}
        {roomData.held && (
          <div className="msgr-banner msgr-banner-warn msgr-hold" role="alert">
            <span aria-hidden="true">⏸</span>
            <span>
              <b>{t('messenger.hold.title', { count: roomData.agentRun })}</b><br />
              {t('messenger.hold.body')}{heldCount > 0 ? ` ${tn('messenger.hold.heldCount', heldCount)}` : ''}
            </span>
            <Button size="sm" onClick={() => void run(() => messengerApi.resume(roomData.id))}>{t('messenger.hold.resume')}</Button>
          </div>
        )}
      </div>
      {actionError !== null && <div className="msgr-err msgr-err-pad" role="alert">{actionError}</div>}
      <Composer room={mentionRoom} roomId={roomData.id} picker={pickerSource} onSend={send} insert={composerInsert} dropped={dropped} notice={composerNotice(notice, hostOnline) === null ? null : t('messenger.composer.waitingHost')} />
      {menu.menuProps !== null && <ContextMenu {...menu.menuProps} />}
    </div>
  );
}

export function BackButton({ onClick }: { onClick: () => void }) {
  return <button type="button" className="msgr-back" aria-label={t('messenger.back')} title={t('messenger.back')} onClick={onClick}>‹</button>;
}
