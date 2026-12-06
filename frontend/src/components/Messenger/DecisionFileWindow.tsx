// The isolated window of a room's decision file: the export runs in a sandboxed frame of its own opaque origin, its
// result comes back only by postMessage from that frame (or by paste for a file of an older build), is shown, and is sent
// to the room on the user's click. The frame gets no BuilderGate origin, cookie, storage, token or API.
// @req FR-MSG-039 AC-4 AC-6 AC-7
import { useEffect, useMemo, useRef, useState } from 'react';
import { WindowDialog } from '../dialog';
import { useOwnerDocument } from '../popout/ownerDocument.ts';
import { Button, Spinner } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { htmlViewApi, messengerApi } from '../../services/api.ts';
import { acceptDecisionResult, fitsDecisionResult } from './decisionFileModel.ts';
import { errorText, useViewportRect } from './messengerFormat.ts';
import { newClientMsgId } from './roomSendQueue.ts';
import type { RoomAttachment } from './messengerTypes.ts';

/** @req FR-MSG-039 AC-4: scripts and the form run; no same origin, no top navigation, no popups. */
const FRAME_SANDBOX = 'allow-scripts allow-forms allow-modals';
const MAX_SIZE = { width: 900, height: 760 };

interface DecisionFileWindowProps {
  roomId: string;
  file: RoomAttachment;
  onClose: () => void;
}

export function DecisionFileWindow({ roomId, file, onClose }: DecisionFileWindowProps) {
  const owner = useOwnerDocument();
  const viewport = useViewportRect();
  const frameRef = useRef<HTMLIFrameElement>(null);
  const [view, setView] = useState<{ url: string; canSend: boolean } | null>(null);
  const [fromFrame, setFromFrame] = useState('');
  const [pasted, setPasted] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  // @req FR-MSG-039 AC-4: the token stands for this one file; it is revoked when the window closes.
  useEffect(() => {
    let live = true;
    let token: string | null = null;
    messengerApi.decisionView(roomId, file.id).then((answer) => {
      token = answer.token;
      if (live) setView({ url: answer.url, canSend: answer.canSend });
      else void htmlViewApi.revoke(answer.token).catch(() => undefined);
    }, (reason: unknown) => { if (live) setError(errorText(reason)); });
    return () => {
      live = false;
      if (token !== null) void htmlViewApi.revoke(token).catch(() => undefined);
    };
  }, [roomId, file.id]);

  // @req FR-MSG-039 AC-6: only the frame's own window, the bgdr-result type and a text of at most 64 KiB.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const text = acceptDecisionResult(event, frameRef.current?.contentWindow);
      if (text !== null) setFromFrame(text);
    };
    owner.window.addEventListener('message', onMessage);
    return () => owner.window.removeEventListener('message', onMessage);
  }, [owner]);

  // @req FR-MSG-039 AC-7: a file of an older build has no send action; its copied result is pasted instead.
  const pasteMode = view?.canSend === false;
  const text = pasteMode ? pasted : fromFrame;
  /** One id per text, so a send that is retried after a lost answer stores one message. */
  const clientMsgId = useMemo(() => (text === '' ? '' : newClientMsgId()), [text]);
  const send = () => {
    setSending(true);
    setError(null);
    messengerApi.decisionResult(roomId, text, clientMsgId).then(onClose, (reason: unknown) => {
      setError(errorText(reason));
      setSending(false);
    });
  };

  const width = Math.min(MAX_SIZE.width, viewport.width);
  const height = Math.min(MAX_SIZE.height, viewport.height);
  const rect = { x: Math.max((viewport.width - width) / 2, 0), y: Math.max((viewport.height - height) / 2, 0), width, height };
  return (
    <WindowDialog dialogId={`msgr-decision-file-${file.id}`} title={file.name} mode="modeless" defaultRect={rect} minSize={{ width: 320, height: 360 }} onClose={onClose}>
      <div className="msgr-decision-window">
        {view === null && error === null && <Spinner />}
        {view !== null && (
          <iframe
            ref={frameRef}
            className="msgr-decision-frame"
            src={view.url}
            sandbox={FRAME_SANDBOX}
            referrerPolicy="no-referrer"
            title={t('messenger.decisionFile.frameTitle', { name: file.name })}
          />
        )}
        {pasteMode && (
          <label className="msgr-decision-paste-field">
            <span>{t('messenger.decisionFile.pasteLabel')}</span>
            <small>{t('messenger.decisionFile.pasteHint')}</small>
            <textarea className="msgr-decision-paste" rows={4} value={pasted} onChange={(event) => setPasted(event.target.value)} />
          </label>
        )}
        {!pasteMode && fromFrame !== '' && (
          <div className="msgr-decision-result">
            <span>{t('messenger.decisionFile.willSend')}</span>
            <pre className="msgr-decision-preview">{fromFrame}</pre>
          </div>
        )}
        {error !== null && <span className="msgr-att-error" role="alert">{error}</span>}
        {(pasteMode || fromFrame !== '') && (
          <div className="msgr-decision-actions">
            <Button size="sm" disabled={sending || text.trim() === '' || !fitsDecisionResult(text)} onClick={send}>{t('messenger.decisionFile.send')}</Button>
          </div>
        )}
      </div>
    </WindowDialog>
  );
}
