// Mockup ①/⑧: the modeless messenger window. Room list on the left, the open
// room on the right; narrower than 640px (or on a phone) one pane at a time.
// The layer also hosts what must show while the window is closed: the
// invitation toast and the dialogs.
// @req FR-MSG-013 FR-MSG-010 FR-MSG-020 FR-MSG-018 FR-MSG-019 FR-MSG-021
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { WindowDialog } from '../dialog';
import { Button } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi } from '../../services/api.ts';
import { messengerActions } from './messengerActions.ts';
import { ContactsDialog } from './ContactsDialog.tsx';
import { InviteToast, JoinDialog } from './JoinDialog.tsx';
import { JoinContactsDialog } from './JoinContactsDialog.tsx';
import { LabelDialog } from './LabelDialog.tsx';
import { NO_LABELS } from './messengerNames.ts';
import { messengerNames, MessengerNamesProvider, useMessengerNames, type RenameTarget } from './messengerNamesContext.ts';
import { MembersPanel } from './MembersPanel.tsx';
import { RoomFormDialog } from './RoomFormDialog.tsx';
import { RoomList } from './RoomList.tsx';
import { BackButton, RoomView } from './RoomView.tsx';
import type { PickerWorkspace } from './SessionPicker.tsx';
import { messengerLayout, participantAddStaysInPanel, visiblePanes } from './messengerModel.ts';
import { autoOpenRoomId, fitMessengerWindow, MESSENGER_MIN_SIZE, nextPlacedRect, openRoomGone, publicRowKey, removedRoomNotice } from './messengerWindowModel.ts';
import { readDialogGeometry, writeDialogGeometry } from '../dialog/dialogGeometry';
import { raiseDialogById } from '../dialog/dialogStack';
import type { DialogRect } from '../dialog/types';
import { errorText, useLocalSessions, useViewportRect } from './messengerFormat.ts';
import type { Invite } from './messengerTypes.ts';
import { useRoomDetail, type UseMessengerResult } from './useMessenger.ts';
import { MESSENGER_DIALOG_ID, MESSENGER_POPOUT } from './messengerPopout.ts';
import { PopoutCompanions } from '../popout/PopoutCompanions.tsx';
import { mainOwnerDocument, useOwnerDocument } from '../popout/ownerDocument.ts';
import { usePoppedWindow } from '../popout/popoutStore.ts';
import './Messenger.css';

const MESSENGER_DEFAULT_RECT: DialogRect = { x: 160, y: 70, width: 720, height: 540 };

/**
 * The invitation toast's place: over the page, or over the separate window while the messenger is
 * out, where the person is looking.
 * @req FR-MSG-022 AC-6
 */
function ToastHost({ children }: { children: ReactNode }) {
  const owner = useOwnerDocument();
  const host = <div className="msgr-toast-host">{children}</div>;
  return owner.document === mainOwnerDocument().document ? host : createPortal(host, owner.document.body);
}
const UNBOUNDED_VIEWPORT = { width: Number.MAX_SAFE_INTEGER, height: Number.MAX_SAFE_INTEGER };

type MessengerDialog =
  | { kind: 'new-room' }
  // FR-MSG-019: a room row's menu invites to that room, which need not be the open one.
  | { kind: 'invite'; roomId?: string }
  // FR-MSG-019: 「연락처 추가…」 and 「코드 붙여넣기…」 open the dialog on its address-or-code box.
  | { kind: 'contacts'; name?: string; focusAddress?: boolean }
  | { kind: 'join'; invite: Invite }
  // FR-MSG-021: a room or person name shown on this server only.
  | { kind: 'label'; target: RenameTarget };

interface MessengerLayerProps {
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
  messenger: UseMessengerResult;
  workspaces: PickerWorkspace[];
  isMobile: boolean;
}

export function MessengerLayer({ open, onOpen, onClose, messenger, workspaces, isMobile }: MessengerLayerProps) {
  const [dialog, setDialog] = useState<MessengerDialog | null>(null);
  const [openRoomId, setOpenRoomId] = useState<string | null>(null);
  const [dismissed, setDismissed] = useState<Set<string>>(() => new Set());
  const [toastError, setToastError] = useState<string | null>(null);
  // FR-MSG-018 AC-8: the room whose join contacts progress shows, until it is closed; connecting goes on after that.
  const [progressRoomId, setProgressRoomId] = useState<string | null>(null);
  const { state, refresh } = messenger;
  const labels = state?.labels ?? NO_LABELS;
  const names = useMemo(() => messengerNames(labels, (target) => setDialog({ kind: 'label', target })), [labels]);

  // FR-MSG-013: the window refetches whenever it opens.
  useEffect(() => { if (open) void refresh(); }, [open, refresh]);

  // FR-MSG-020 AC-20: public rooms announced before this opening stay marked new while the window is open; the server
  // then counts them as seen, so the next opening marks only rooms announced after this one. Keyed by publicRowKey: two
  // storage PCs may list the same room id.
  const [newPublicKeys, setNewPublicKeys] = useState<ReadonlySet<string>>(() => new Set());
  const seenOnOpenRef = useRef(false);
  useEffect(() => {
    if (!open) { seenOnOpenRef.current = false; return; }
    if (!state || seenOnOpenRef.current) return;
    seenOnOpenRef.current = true;
    setNewPublicKeys(new Set((state.directory ?? []).filter((entry) => entry.isNew).map(publicRowKey)));
    void messengerApi.markDirectorySeen().catch(() => undefined);
  }, [open, state]);

  const toastInvite = state?.invites.find((invite) => !dismissed.has(invite.id)) ?? null;
  const dismiss = (id: string) => setDismissed((current) => new Set(current).add(id));

  // The list must hold the room before it is opened, or the window would close it as gone.
  const openRoom = async (roomId: string) => {
    await refresh();
    setOpenRoomId(roomId);
    onOpen();
  };

  return (
    <MessengerNamesProvider value={names}>
      {open && (
        <MessengerWindow
          messenger={messenger}
          isMobile={isMobile}
          openRoomId={openRoomId}
          newPublicKeys={newPublicKeys}
          progressRoomId={progressRoomId}
          onProgress={setProgressRoomId}
          onOpenRoom={setOpenRoomId}
          onClose={onClose}
          onDialog={setDialog}
        />
      )}
      {/* @req FR-MSG-022 AC-6: the toast and the dialogs are drawn where the messenger window is. */}
      <PopoutCompanions id={MESSENGER_POPOUT.id}>
      {toastInvite && dialog === null && (
        <ToastHost>
          <InviteToast
            invite={toastInvite}
            onDismiss={() => dismiss(toastInvite.id)}
            onJoin={() => { dismiss(toastInvite.id); setDialog({ kind: 'join', invite: toastInvite }); }}
            onDecline={() => {
              dismiss(toastInvite.id);
              messengerApi.declineInvite(toastInvite.id).then(() => refresh()).catch((reason) => setToastError(errorText(reason)));
            }}
          />
          {toastError !== null && <div className="msgr-err" role="alert">{toastError}</div>}
        </ToastHost>
      )}
      {state && dialog?.kind === 'contacts' && (
        <ContactsDialog
          state={state}
          initialName={dialog.name}
          focusAddress={dialog.focusAddress}
          onInvite={(invite) => { void refresh(); setDialog({ kind: 'join', invite }); }}
          onClose={() => setDialog(null)}
          onChanged={() => void refresh()}
        />
      )}
      {state && (dialog?.kind === 'new-room' || dialog?.kind === 'invite') && (
        <RoomFormHost
          kind={dialog.kind}
          roomId={dialog.kind === 'invite' ? dialog.roomId ?? openRoomId : openRoomId}
          messenger={messenger}
          workspaces={workspaces}
          onClose={() => setDialog(null)}
          onDone={(roomId) => { setDialog(null); void openRoom(roomId); }}
        />
      )}
      {dialog?.kind === 'join' && (
        <JoinHost
          invite={dialog.invite}
          workspaces={workspaces}
          onClose={() => setDialog(null)}
          onJoined={(roomId, addingContacts) => {
            setDialog(null);
            if (addingContacts) setProgressRoomId(roomId);
            void openRoom(roomId);
          }}
        />
      )}
      {dialog?.kind === 'label' && (
        <LabelDialog
          target={dialog.target}
          labels={labels}
          onClose={() => setDialog(null)}
          onSaved={() => { setDialog(null); void refresh(); }}
        />
      )}
      </PopoutCompanions>
    </MessengerNamesProvider>
  );
}

function RoomFormHost({ kind, roomId, messenger, workspaces, onClose, onDone }: {
  kind: 'new-room' | 'invite';
  roomId: string | null;
  messenger: UseMessengerResult;
  workspaces: PickerWorkspace[];
  onClose: () => void;
  onDone: (roomId: string) => void;
}) {
  const { sessions } = useLocalSessions();
  const room = useRoomDetail(kind === 'invite' ? roomId : null, messenger.change);
  if (!messenger.state || (kind === 'invite' && !room.detail)) return null;
  return (
    <RoomFormDialog
      room={kind === 'invite' ? room.detail?.room : undefined}
      me={messenger.state.me.name}
      contacts={messenger.state.contacts}
      sessions={sessions}
      workspaces={workspaces}
      onClose={onClose}
      onDone={onDone}
    />
  );
}

function JoinHost({ invite, workspaces, onClose, onJoined }: {
  invite: Invite; workspaces: PickerWorkspace[]; onClose: () => void; onJoined: (roomId: string, addingContacts: boolean) => void;
}) {
  const { sessions } = useLocalSessions();
  return <JoinDialog invite={invite} sessions={sessions} workspaces={workspaces} onClose={onClose} onJoined={onJoined} />;
}

interface MessengerWindowProps {
  messenger: UseMessengerResult;
  isMobile: boolean;
  openRoomId: string | null;
  newPublicKeys: ReadonlySet<string>;
  progressRoomId: string | null;
  onProgress: (roomId: string | null) => void;
  onOpenRoom: (roomId: string | null) => void;
  onClose: () => void;
  onDialog: (dialog: MessengerDialog) => void;
}

function MessengerWindow({ messenger, isMobile, openRoomId, newPublicKeys, progressRoomId, onProgress, onOpenRoom, onClose, onDialog }: MessengerWindowProps) {
  const { state, error, change, refresh } = messenger;
  const names = useMessengerNames();
  const rootRef = useRef<HTMLDivElement>(null);
  // Unknown until measured: a guess would pick the split layout and open a room on a narrow window.
  const [width, setWidth] = useState<number | null>(null);
  const viewport = useViewportRect();
  // The size the user chose, read without fitting it to this viewport: it is fitted when drawn, so a
  // window first opened on a narrow screen comes back at full size on a wide one.
  const [placed, setPlaced] = useState<DialogRect>(() => readDialogGeometry('messenger', MESSENGER_DEFAULT_RECT, UNBOUNDED_VIEWPORT, MESSENGER_MIN_SIZE));
  const placeWindow = (next: DialogRect) => {
    const kept = nextPlacedRect(placed, fitMessengerWindow(placed, viewport), next);
    setPlaced(kept);
    writeDialogGeometry('messenger', kept);
  };
  const [membersOpen, setMembersOpen] = useState(false);
  const [membersFocusMove, setMembersFocusMove] = useState(false);
  const { sessions: localSessions } = useLocalSessions();
  const room = useRoomDetail(openRoomId, change);

  // FR-MSG-008 AC-10: a participant already connected here gets a contact key over that connection;
  // otherwise (or when that fails) the contacts dialog asks for a code or an address as before.
  const addParticipant = async (node: string) => {
    const linked = await messengerActions.addParticipant(node).catch((reason: unknown) => {
      if (participantAddStaysInPanel(reason)) throw reason;
      return false;
    });
    if (linked) {
      void refresh();
      return;
    }
    onDialog({ kind: 'contacts', name: node });
  };

  // FR-MSG-019: 「지정해서 답하기」 and 「지정해서 쓰기」 put a mention in front of the composer's text.
  const [composerInsert, setComposerInsert] = useState<{ text: string; id: number } | null>(null);
  const insertMention = (text: string) => setComposerInsert((current) => ({ text, id: (current?.id ?? 0) + 1 }));
  // From the members panel the composer sits behind it; bring the window that holds it forward.
  const insertMentionFromMembers = (text: string) => {
    insertMention(text);
    raiseDialogById('messenger', 'modeless');
  };
  const openMembersOf = (roomId: string) => {
    onOpenRoom(roomId);
    setMembersFocusMove(false);
    setMembersOpen(true);
  };

  // @req FR-MSG-022 AC-10: measured again in the separate window, with that window's observer:
  // the page's observer does not report an element that is in another window.
  const poppedOut = usePoppedWindow(MESSENGER_POPOUT.id);
  useLayoutEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    setWidth(root.clientWidth);
    const Observer = (poppedOut?.window ?? globalThis).ResizeObserver;
    if (Observer === undefined) return undefined;
    const observer = new Observer((entries) => setWidth(entries[0]?.contentRect.width ?? root.clientWidth));
    observer.observe(root);
    return () => observer.disconnect();
  }, [poppedOut]);

  // In the split layout a room is always open: the newest one, until the user picks.
  const rooms = state?.rooms ?? [];
  const layout = messengerLayout(width ?? 0, isMobile);
  const autoRoomId = autoOpenRoomId(width, isMobile, openRoomId, rooms);
  useEffect(() => {
    if (autoRoomId !== null) onOpenRoom(autoRoomId);
  }, [autoRoomId, onOpenRoom]);
  // A room I left or was removed from drops out of the list; stop showing it.
  const roomIds = state ? rooms.map((candidate) => candidate.id) : null;
  const roomGone = openRoomGone(roomIds, openRoomId);
  // FR-MSG-001 AC-4: when the open room vanishes without my leaving it, say so instead of just closing it.
  const previousRoomsRef = useRef<Array<{ id: string; name: string }>>([]);
  const leftByMeRef = useRef(false);
  const [removedNotice, setRemovedNotice] = useState<string | null>(null);
  useEffect(() => {
    if (roomGone) {
      setRemovedNotice(removedRoomNotice(previousRoomsRef.current, roomIds, openRoomId, leftByMeRef.current));
      leftByMeRef.current = false;
      setMembersOpen(false);
      onOpenRoom(null);
    }
  }, [roomGone, onOpenRoom]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (state) previousRoomsRef.current = rooms.map((candidate) => ({ id: candidate.id, name: candidate.name }));
  });

  const panes = visiblePanes(layout, openRoomId);
  const summary = rooms.find((candidate) => candidate.id === openRoomId);

  // FR-MSG-018: the open room's join contacts — asked right after a join by code or from the public list, then its progress.
  const openDetail = room.detail !== null && room.detail.room.id === openRoomId ? room.detail : null;
  const joinContacts = openDetail?.joinContacts;
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set());
  // Held with its room: an answer in flight or refused in one room never shows in another room's dialog.
  const [joinStatus, setJoinStatus] = useState<{ roomId: string; busy: boolean; error: string | null } | null>(null);
  const joinHere = joinStatus !== null && openDetail !== null && joinStatus.roomId === openDetail.room.id ? joinStatus : null;
  const asking = openDetail !== null && (joinContacts?.candidates.length ?? 0) > 0 && !answered.has(openDetail.room.id);
  const showProgress = openDetail !== null && progressRoomId === openDetail.room.id && (joinContacts?.people.length ?? 0) > 0;
  const answerJoin = async (roomId: string, action: 'add' | 'skip') => {
    setJoinStatus({ roomId, busy: true, error: null });
    try {
      await messengerApi.answerJoinContacts(roomId, action);
      setAnswered((current) => new Set(current).add(roomId));
      if (action === 'add') onProgress(roomId);
      await room.reload();
      setJoinStatus(null);
    } catch (reason) {
      setJoinStatus({ roomId, busy: false, error: errorText(reason) });
    }
  };
  // @req FR-MSG-018 AC-10
  // Leave room in this dialog leaves at once: nothing was written yet, so nothing is lost.
  const leaveFromJoin = async (roomId: string) => {
    setJoinStatus({ roomId, busy: true, error: null });
    try {
      leftByMeRef.current = true;
      await messengerActions.leaveRoomAtOnce(roomId);
      await refresh();
      setJoinStatus(null);
    } catch (reason) {
      leftByMeRef.current = false;
      setJoinStatus({ roomId, busy: false, error: errorText(reason) });
    }
  };
  // @req FR-MSG-018 AC-7
  // A refusal is the caller's to show, next to the person whose Retry was pressed.
  const retryJoinContact = async (roomId: string, node: string) => {
    await messengerApi.retryJoinContact(roomId, node);
    await room.reload();
  };

  return (
    <>
    <WindowDialog
      dialogId={MESSENGER_DIALOG_ID}
      title={state ? `${t('messenger.title')} · ${state.me.name}` : t('messenger.title')}
      mode="modeless"
      defaultRect={MESSENGER_DEFAULT_RECT}
      minSize={MESSENGER_MIN_SIZE}
      onClose={onClose}
      popout={MESSENGER_POPOUT}
      titlebarActions={(
        <Button size="sm" variant="secondary" onClick={() => onDialog({ kind: 'contacts' })} disabled={!state}>
          {t('messenger.contacts.title')}
        </Button>
      )}
      {...(isMobile
        ? { rect: viewport, movable: false, resizable: false, persistGeometry: false }
        // D6: held here and fitted to the viewport, so a smaller screen pulls the bottom back in.
        // FR-MSG-013 AC-2: the dialog's own saving would store its first rect, so this window saves itself.
        : { rect: fitMessengerWindow(placed, viewport), onRectChange: placeWindow, persistGeometry: false })}
    >
      <div className={`msgr msgr-${layout}`} ref={rootRef} data-testid="messenger-window">
        {!state ? (
          <div className="msgr-empty">{error !== null ? t('messenger.loadError', { error }) : ''}</div>
        ) : (
          <>
            {removedNotice !== null && (
              <div className="msgr-removed-notice" role="status">
                <span>{t('messenger.room.removedNotice', { room: removedNotice })}</span>
                <Button size="sm" variant="secondary" onClick={() => setRemovedNotice(null)}>{t('messenger.room.removedNoticeClose')}</Button>
              </div>
            )}
            {panes.list && (
              <RoomList
                state={state}
                openRoomId={openRoomId}
                newPublicKeys={newPublicKeys}
                onOpenRoom={(roomId) => onOpenRoom(roomId)}
                onJoinedRoom={(roomId) => { void refresh().then(() => onOpenRoom(roomId)); }}
                onNewRoom={() => onDialog({ kind: 'new-room' })}
                onJoin={(invite) => onDialog({ kind: 'join', invite })}
                onOpenContacts={() => onDialog({ kind: 'contacts' })}
                onOpenContactsAddress={() => onDialog({ kind: 'contacts', focusAddress: true })}
                onInvite={(roomId) => onDialog({ kind: 'invite', roomId })}
                onOpenMembers={openMembersOf}
                onLeftRoom={(roomId) => { if (roomId === openRoomId) leftByMeRef.current = true; void refresh(); }}
                onChanged={() => void refresh()}
              />
            )}
            {panes.room && openRoomId !== null && (
              <RoomView
                key={openRoomId}
                summary={summary}
                state={state}
                room={room}
                localSessions={localSessions}
                showBack={layout === 'single'}
                onBack={() => onOpenRoom(null)}
                onOpenMembers={() => { setMembersFocusMove(false); setMembersOpen(true); }}
                onOpenMove={() => { setMembersFocusMove(true); setMembersOpen(true); }}
                onInvite={() => onDialog({ kind: 'invite' })}
                onJoinNoticeClosed={() => void refresh()}
                onJoinCardAnswered={() => void refresh()}
                composerInsert={composerInsert}
                onMention={insertMention}
              />
            )}
            {panes.room && openRoomId === null && (
              <div className="msgr-chat msgr-empty">
                {layout === 'single' && <BackButton onClick={() => onOpenRoom(null)} />}
                {t('messenger.room.pick')}
              </div>
            )}
          </>
        )}
      </div>
    </WindowDialog>
      {/* @req FR-MSG-022 AC-6: the panel and the join contacts dialog are drawn where the window is. */}
      <PopoutCompanions id={MESSENGER_POPOUT.id}>
      {/* The open room's detail may still be the previous room's for a render; never show that one's panel. */}
      {membersOpen && state && room.detail && room.detail.room.id === openRoomId && (
        <MembersPanel
          key={openRoomId}
          detail={room.detail}
          me={state.me.name}
          contacts={state.contacts}
          isMobile={isMobile}
          focusMove={membersFocusMove}
          onClose={() => setMembersOpen(false)}
          onChanged={() => { void room.reload(); void refresh(); }}
          onLeft={async () => { leftByMeRef.current = true; await refresh(); setMembersOpen(false); onOpenRoom(null); leftByMeRef.current = false; }}
          onContinued={async (next) => { await refresh(); setMembersOpen(false); onOpenRoom(next.id); }}
          onAddContact={addParticipant}
          joinPeople={room.detail.joinContacts?.people ?? []}
          onRetryContact={(node) => retryJoinContact(room.detail!.room.id, node)}
          onMention={insertMentionFromMembers}
        />
      )}
      {openDetail !== null && (asking || showProgress) && (
        <JoinContactsDialog
          key={`${openDetail.room.id}:${asking ? 'ask' : 'progress'}`}
          roomName={names.room(openDetail.room.id, openDetail.room.name)}
          hostNode={openDetail.room.hostNode}
          hostOnline={openDetail.host.online}
          people={joinContacts?.candidates ?? []}
          progress={asking ? null : joinContacts?.people ?? []}
          busy={joinHere?.busy ?? false}
          error={joinHere?.error ?? null}
          onAdd={() => void answerJoin(openDetail.room.id, 'add')}
          onSkip={() => void answerJoin(openDetail.room.id, 'skip')}
          onLeave={() => void leaveFromJoin(openDetail.room.id)}
          onRetry={(node) => retryJoinContact(openDetail.room.id, node)}
          onClose={() => onProgress(null)}
        />
      )}
      </PopoutCompanions>
    </>
  );
}
