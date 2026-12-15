// One line of the room log: a message, a system line or a fold (mockups ①, ⑥, ⑨).
// @req FR-MSG-002 FR-MSG-003 FR-MSG-009 FR-MSG-013 FR-MSG-019 FR-MSG-025
import type { HTMLAttributes } from 'react';
import { Button } from '../ui';
import { t, tn } from '../../i18n/i18n.ts';
import type { MessageKey } from '../../i18n/i18n.ts';
import { labelMentions, splitMessageText, stripControlChars, type MentionRoom } from './mentions.ts';
import { addressedToMe, agentRunLabel, deliveryLabel, localReceiptLabel, memberLabel, senderView, skipReasonHints, type DeliveryContext } from './messengerModel.ts';
import { formatTime } from './messengerFormat.ts';
import { failureLine } from './attachmentView.ts';
import { MessageAttachments } from './AttachmentCard.tsx';
import { useMessengerNames } from './messengerNamesContext.ts';
import type { RoomMessage, RoomSession, SystemEvent } from './messengerTypes.ts';

/** A body with code rendered and mentions shown by the current names of the members in `to`. */
export function MessageText({ text, to, room }: { text: string; to: string[]; room: MentionRoom }) {
  return (
    <div className="msgr-text">
      {labelMentions(splitMessageText(stripControlChars(text)), to, room).map((segment, index) => {
        if (segment.kind === 'code') return <code key={index}>{segment.text}</code>;
        if (segment.kind === 'block') return <pre key={index} className="msgr-block"><code>{segment.text}</code></pre>;
        if (segment.kind === 'mention') {
          return (
            <span key={index} className="msgr-mt" title={segment.text}>
              {segment.shownNode !== null ? <span className="msgr-mt-pc">@{segment.shownNode}::</span> : '@'}
              {segment.shownName}
            </span>
          );
        }
        return <span key={index}>{segment.text}</span>;
      })}
    </div>
  );
}

const SYSTEM_KEYS: Record<SystemEvent, MessageKey> = {
  joined: 'messenger.system.joined',
  left: 'messenger.system.left',
  removed: 'messenger.system.removed',
  invited: 'messenger.system.invited',
  declined: 'messenger.system.declined',
  'session-added': 'messenger.system.sessionAdded',
  'session-removed': 'messenger.system.sessionRemoved',
  'host-moved': 'messenger.system.hostMoved',
  continued: 'messenger.system.continued',
  'files-removed': 'messenger.system.filesRemoved',
};

interface SystemLineProps {
  message: RoomMessage;
  me: string;
  sessions: RoomSession[];
  /** Set for an 'invited' line the room creator may undo (FR-MSG-009 AC-4). */
  onKick?: (node: string) => void;
  /** FR-MSG-019: the log's focus and menu handlers for this line. */
  rowProps?: HTMLAttributes<HTMLDivElement>;
}

/** What a system line says, as the log shows it. */
export function systemLineText(message: RoomMessage, me: string, sessions: RoomSession[]): string {
  const system = message.system;
  const label = (id: string | undefined) => (id === undefined ? '' : memberLabel(id, me, sessions));
  return system ? t(SYSTEM_KEYS[system.event], { actor: label(system.actor), subject: label(system.subject) }) : message.text;
}

export function SystemLine({ message, me, sessions, onKick, rowProps }: SystemLineProps) {
  const text = systemLineText(message, me, sessions);
  const subject = message.system?.subject;
  if (onKick && subject) {
    // The button sits beside the menu row, not in it: a row announced as a button holds no other control.
    return (
      <div className="msgr-sys msgr-sys-action">
        <div {...rowProps} className="msgr-sys-text">{text}</div>
        <Button size="sm" variant="danger-text" onClick={() => onKick(subject)}>{t('messenger.members.remove')}</Button>
      </div>
    );
  }
  return (
    <div {...rowProps} className="msgr-sys">
      <span>{text}</span>
    </div>
  );
}

interface MessageItemProps {
  message: RoomMessage;
  room: MentionRoom;
  me: string;
  sessions: RoomSession[];
  delivery: DeliveryContext;
  /** FR-MSG-019: the log's focus and menu handlers for this message. */
  rowProps?: HTMLAttributes<HTMLDivElement>;
  /** FR-MSG-025 AC-8: sends a failed message again with the same id and text. */
  onRetry?: (clientMsgId: string) => void;
  /** FR-MSG-025 AC-9: drops a failed message from the log. */
  onRemove?: (clientMsgId: string) => void;
  /** FR-MSG-031 AC-8: drops an outbox row the keeping PC refused. */
  onDiscard?: (clientMsgId: string) => void;
}

export function MessageItem({ message, room, me, sessions, delivery, rowProps, onRetry, onRemove, onDiscard }: MessageItemProps) {
  const { labels } = useMessengerNames();
  const sender = senderView(message.from, me, sessions, labels);
  const label = deliveryLabel(message, delivery);
  const pastedHere = localReceiptLabel(message);
  const run = agentRunLabel(message);
  const sessionTargets = message.to.filter((id) => id.includes('::')).length;
  const failure = message.pending?.state === 'failed' ? message.pending.failure ?? { message: '' } : null;
  // @req FR-MSG-031 AC-8: a row the keeping PC refused says why and can only be removed.
  const refused = failure === null && message.failed !== undefined ? failureLine(message.failed) : null;
  const reason = failure !== null
    ? (failure.message !== '' ? failure.message : t('messenger.delivery.failed'))
    : refused !== null ? t(refused.key, refused.params) : null;
  // @req FR-MSG-002 AC-6 FR-MSG-025 AC-6: a message without a seq shows a small spinner beside its sending label.
  const sending = message.seq === null && reason === null;
  // @req FR-MSG-013 AC-7
  const forMe = addressedToMe(message, me, sessions);
  const row = (
    <div {...rowProps} className={`msgr-msg${sending ? ' is-sending' : ''}${reason !== null ? ' is-failed' : ''}${forMe ? ' is-for-me' : ''}`}>
      <span className={`msgr-av msgr-av-${sender.tone}`} aria-hidden="true">{sender.initial}</span>
      <div className="msgr-msg-body">
        <div className="msgr-meta">
          <span className={`msgr-who msgr-who-${sender.tone}`}>{sender.name}</span>
          {sender.hint !== undefined && <span className="msgr-faint msgr-name-hint">{sender.hint}</span>}
          <span className="msgr-kind">{t(message.from.kind === 'agent' ? 'messenger.kind.agent' : 'messenger.kind.human')}</span>
          <span className="msgr-time">{formatTime(message.at)}</span>
        </div>
        {(message.text !== '' || !message.attachments?.length) && <MessageText text={message.text} to={message.to} room={room} />}
        {message.attachments !== undefined && message.attachments.length > 0 && <MessageAttachments roomId={message.roomId} files={message.attachments} />}
        {label !== null && reason === null && (
          <div className="msgr-deliv">
            {pastedHere !== null && <span className={`msgr-deliv-${pastedHere.tone}`}>{t(pastedHere.key)}</span>}
            {sending
              ? (
                <span className={`msgr-deliv-sending msgr-deliv-${label.tone}`} role="status">
                  <span className="ui-spinner ui-spinner-sm" aria-hidden="true" />
                  {t(label.key, label.params)}
                </span>
              )
              : <span className={`msgr-deliv-${label.tone}`}>{t(label.key, label.params)}</span>}
            {skipReasonHints(message.receipts ?? (message.localReceipt && { targets: 0, delivered: 0, ...message.localReceipt })).map((hint) => (
              <span key={hint.key} className="msgr-deliv-wait">{tn(hint.key, hint.count)}</span>
            ))}
            {sessionTargets > 0 && <span>{`1:${sessionTargets}`}</span>}
            {run !== null && <span>{t(run.key, run.params)}</span>}
          </div>
        )}
      </div>
    </div>
  );
  if (reason === null) return row;
  // @req FR-MSG-025 AC-7: the reason and the actions sit beside the row, not in it: a row announced as a button holds no other control.
  return (
    <div className="msgr-msg-wrap is-failed">
      {row}
      <div className="msgr-failed">
        <span className="msgr-failed-reason" role="alert">{reason}</span>
        {refused !== null && onDiscard !== undefined && <Button size="sm" variant="danger-text" onClick={() => onDiscard(message.clientMsgId)}>{t('messenger.delivery.remove')}</Button>}
        {failure !== null && onRetry !== undefined && (
          <Button size="sm" variant="secondary" onClick={() => onRetry(message.clientMsgId)}>
            {t(failure.code === 'FILE_NOT_FOUND' ? 'messenger.attachment.uploadAgain' : 'messenger.delivery.retry')}
          </Button>
        )}
        {failure !== null && onRemove !== undefined && <Button size="sm" variant="danger-text" onClick={() => onRemove(message.clientMsgId)}>{t('messenger.delivery.remove')}</Button>}
      </div>
    </div>
  );
}
