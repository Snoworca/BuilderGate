// The room, member and contact actions that both the panel buttons and the context menus run,
// so the confirmation wording and the API call are written once (mockup ⑦ "동작은 한 곳에서").
// Each destructive action asks first and answers false when the user declines; a refusal from
// the server is thrown for the caller to show where it shows its errors.
// @req FR-MSG-019 FR-MSG-018
import { t } from '../../i18n/i18n.ts';
import { messengerApi } from '../../services/api.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { messengerView } from './messengerPopout.ts';
import { errorText } from './messengerFormat.ts';
import type { Contact, Room, RoomSession, RoomVisibility } from './messengerTypes.ts';
import { transferHintKey } from './messengerWindowModel.ts';

type MessengerApi = typeof messengerApi;

export interface MessengerActionDeps {
  api: Pick<MessengerApi, 'leave' | 'removeMember' | 'transfer' | 'continueRoom' | 'inviteCode' | 'removeContact' | 'markRead' | 'addParticipant'>;
  confirm: (message: string) => boolean;
  copy: (text: string) => Promise<void>;
}

// @req FR-MSG-019 AC-3 AC-4
export function createMessengerActions({ api, confirm, copy }: MessengerActionDeps) {
  /** Runs `call` once the user agrees to `message` (telling `onConfirmed` first); false when they decline. */
  async function runAfterConfirm(message: string, call: () => Promise<unknown>, onConfirmed?: () => void): Promise<boolean> {
    if (!confirm(message)) return false;
    onConfirmed?.();
    await call();
    return true;
  }

  return {
    leaveRoom(room: { id: string; name: string }): Promise<boolean> {
      return runAfterConfirm(t('messenger.settings.leaveConfirm', { room: room.name }), () => api.leave(room.id));
    },

    // @req FR-MSG-018 AC-10
    /** Leave room in the join contacts dialog: at once, without asking — nothing was written in the room yet. */
    async leaveRoomAtOnce(roomId: string): Promise<void> {
      await api.leave(roomId);
    },

    removePerson(roomId: string, node: string): Promise<boolean> {
      return runAfterConfirm(t('messenger.members.removeConfirm', { name: node }), () => api.removeMember(roomId, node));
    },

    removeSession(roomId: string, session: Pick<RoomSession, 'id' | 'name'>): Promise<boolean> {
      return runAfterConfirm(t('messenger.members.removeSessionConfirm', { name: session.name }), () => api.removeMember(roomId, session.id));
    },

    // @req FR-MSG-020 AC-13
    /** A public room's confirmation also says who will see it listed once moved. */
    transferRoom(roomId: string, node: string, visibility: RoomVisibility = 'hidden'): Promise<boolean> {
      const hint = transferHintKey(visibility);
      const question = t('messenger.menu.transferConfirm', { host: node });
      return runAfterConfirm(hint === null ? question : `${question} ${t(hint, { host: node })}`, () => api.transfer(roomId, node));
    },

    async continueRoom(roomId: string): Promise<Room> {
      return (await api.continueRoom(roomId)).room;
    },

    /** A one-time code, good for 7 days, copied for the user to hand over (FR-MSG-009 AC-1). */
    async copyInviteCode(roomId: string, message?: string): Promise<void> {
      const result = await api.inviteCode(roomId, message);
      await copy(result.code);
    },

    /** `onConfirmed` runs after the user agrees and before the call (the contacts dialog turns busy then). */
    removeContact(contact: Pick<Contact, 'name'>, onConfirmed?: () => void): Promise<boolean> {
      return runAfterConfirm(t('messenger.contacts.removeConfirm', { name: contact.name }), () => api.removeContact(contact.name), onConfirmed);
    },

    /** Reads up to the room's last message without opening it; with no sequence number the storage PC reads up to its last. */
    async markRoomRead(roomId: string): Promise<void> {
      await api.markRead(roomId);
    },

    /**
     * FR-MSG-008 AC-10: a participant connected here becomes a contact over that connection;
     * false when a code or an address is still needed.
     */
    async addParticipant(node: string): Promise<boolean> {
      const made = await api.addParticipant(node);
      return made.via !== 'none';
    },

    copyText(text: string): Promise<void> {
      return copy(text);
    },
  };
}

export const messengerActions = createMessengerActions({
  api: messengerApi,
  // @req FR-MSG-022 AC-14: asked of the window the messenger is in.
  confirm: (message) => messengerView().confirm(message),
  copy: (text) => copyTextToClipboard(text, clipboardDepsOf(messengerView())),
});

// @req FR-MSG-019 AC-3
export function copyReportingFailure(report: (message: string) => void): (text: string) => void {
  return (text) => void messengerActions.copyText(text).catch((reason) => report(errorText(reason)));
}
