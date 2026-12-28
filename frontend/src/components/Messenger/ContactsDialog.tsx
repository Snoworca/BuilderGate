// Mockup ④: my name, my connection code, the company-network switch, the
// contacts table and one input for an address or a code.
// @req FR-MSG-008 FR-MSG-014 FR-MSG-019
import { useEffect, useState } from 'react';
import { WindowDialog } from '../dialog';
import { Button, Select, TextInput } from '../ui';
import { t } from '../../i18n/i18n.ts';
import { messengerApi, MessengerError } from '../../services/api.ts';
import { messengerActions } from './messengerActions.ts';
import { clipboardDepsOf, copyTextToClipboard } from '../../utils/clipboardCopy.ts';
import { useOwnerDocument } from '../popout/ownerDocument.ts';
import { classifyContactInput, codeRedeemedKey, connectFailureKey, contactKeyNote, contactPortNote, contactRequestNote, validatePersonName } from './messengerModel.ts';
import { knownLanPort, lanAllowListText, lanFirewallNoteKey, lanMode, lanPatchBody, lanSettingsChanges, lanWarnings, parseLanPort, runDialogAction, visibleConnectionCode, type LanProtocol } from './messengerWindowModel.ts';
import { errorText } from './messengerFormat.ts';
import { messengerErrorKey } from './messengerErrors.ts';
import { contactDot, contactStateText } from './RoomList.tsx';
import type { Invite, LanStatus, MessengerState } from './messengerTypes.ts';
import { PersonName } from './PersonName.tsx';

interface ContactsDialogProps {
  state: MessengerState;
  /** Fills the new contact's name (「연락처에 추가」 in the members panel). */
  initialName?: string;
  /** FR-MSG-019: opened from 「연락처 추가…」 or 「코드 붙여넣기…」; the address-or-code box takes the keyboard. */
  focusAddress?: boolean;
  /** A pasted invite code (bgi1.) was redeemed: open its join dialog. */
  onInvite?: (invite: Invite) => void;
  onClose: () => void;
  onChanged: () => void;
}

/**
 * The connection failures of mockup ④ name the contact being added, which the server's refusal
 * does not carry. Every other code arrives worded by messengerApi.
 */
function refusalText(reason: unknown, failureName: string): string | null {
  if (!(reason instanceof MessengerError)) return null;
  const failure = connectFailureKey(reason.code);
  return failure === null ? null : t(failure, { name: failureName });
}

export function ContactsDialog({ state, initialName, focusAddress = false, onInvite, onClose, onChanged }: ContactsDialogProps) {
  // The person pastes the code; the clipboard is never read behind their back (mockup ④).
  // @req FR-MSG-022 AC-6: in whichever window the dialog is drawn.
  const owner = useOwnerDocument();
  useEffect(() => {
    if (focusAddress) owner.document.getElementById('msgr-contact-address')?.focus();
  }, [focusAddress, owner]);
  const [myName, setMyName] = useState(state.me.name);
  const [code, setCode] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [lan, setLan] = useState(state.lan);
  const [portText, setPortText] = useState(state.lan.port === undefined ? '' : String(state.lan.port));
  // FR-MSG-014 AC-3/AC-4: http and the internal network are the server's defaults.
  const [protocol, setProtocol] = useState<LanProtocol>(state.lan.protocol ?? 'http');
  const [allowListText, setAllowListText] = useState(lanAllowListText(state.lan.allowList ?? []));
  const [webhookUrl, setWebhookUrl] = useState('');
  const [hasWebhook, setHasWebhook] = useState(state.hasWebhook);
  const [name, setName] = useState(initialName ?? '');
  const [address, setAddress] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const [done, setDone] = useState<string | null>(null);

  const others = state.contacts.map((contact) => contact.name);
  const myNameError = myName.trim() === state.me.name ? null : validatePersonName(myName, { myName: '', existing: others });
  const kind = classifyContactInput(address);
  const isCode = kind === 'contact-code' || kind === 'invite-code';
  const nameError = isCode || name === '' ? null : validatePersonName(name, { myName: state.me.name, existing: others });
  const canConnect = !busy && (isCode || (kind === 'address' && name.trim() !== '' && nameError === null));

  const dialogUi = {
    begin: () => {
      setBusy(true);
      setError(null);
      setDetail(null);
      setShowDetail(false);
      setDone(null);
    },
    changed: onChanged,
    failed: (reason: unknown) => {
      const worded = refusalText(reason, name.trim() || address.trim());
      setError(worded ?? errorText(reason));
      if (worded !== null && reason instanceof MessengerError && connectFailureKey(reason.code) !== null) {
        setDetail(`${address.trim()} · ${errorText(reason)}`);
      }
    },
    end: () => setBusy(false),
  };
  const runAction = (action: (begin: () => void) => Promise<boolean | void>) => runDialogAction(action, dialogUi);
  const guard = (action: () => Promise<void>) => runAction(async (begin) => {
    begin();
    await action();
  });

  const connect = () => guard(async () => {
    if (isCode) {
      const result = await messengerApi.redeemCode(address.trim());
      // An invite code goes straight to the join dialog (mockup ⑨: the code opens ⑤).
      if (result.kind === 'invite' && onInvite) {
        onInvite(result.invite);
        return;
      }
      setDone(t(codeRedeemedKey(result.kind)));
    } else {
      await messengerApi.addContact(name.trim(), address.trim());
      setDone(t('messenger.contacts.requestSent', { name: name.trim() }));
    }
    setName('');
    setAddress('');
  });

  const makeCode = () => guard(async () => {
    const result = await messengerApi.connectionCode();
    setCode(result.code);
    setCopied(false);
  });

  // FR-MSG-014 AC-6 (M2): read again when the server reports a change (a retry opened the listener).
  useEffect(() => {
    let alive = true;
    messengerApi.lan().then((next) => {
      if (!alive) return;
      showLan(next);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [state.lan.receiving, state.lan.error]);

  // Mockup ④ shows my code at once; each call makes a fresh one-time code. A code needs the
  // company-network listener, so it waits until that is on.
  useEffect(() => {
    if (lan.receiving && code === null) void makeCode();
  }, [lan.receiving]); // eslint-disable-line react-hooks/exhaustive-deps

  const showLan = (next: LanStatus) => {
    setLan(next);
    if (next.port !== undefined) setPortText(String(next.port));
    if (next.protocol !== undefined) setProtocol(next.protocol);
    if (next.allowList !== undefined) setAllowListText(lanAllowListText(next.allowList));
  };

  const mode = lanMode(lan);
  const firewallNote = lanFirewallNoteKey(lan);
  // FR-MSG-014 AC-6: on but not open still counts as on, so the switch and Apply keep the choice.
  const lanOn = mode !== 'off';
  const port = parseLanPort(portText);
  const portChanged = port.ok && port.port !== undefined && port.port !== lan.port;
  const settingsChanges = lanSettingsChanges({ protocol: lan.protocol ?? 'http', allowList: lan.allowList ?? [] }, protocol, allowListText);
  const warnings = lanWarnings({ protocol, allowListText });
  const applyLan = (receiving: boolean, withSettings = false) => guard(async () => {
    const protocolChanged = withSettings && settingsChanges?.protocol !== undefined;
    const next = await messengerApi.setLan(lanPatchBody({
      receiving,
      port: port.ok && portChanged ? port.port : undefined,
      changes: settingsChanges,
      withSettings,
    })).catch((reason: unknown) => {
      // FR-MSG-014 AC-6 (M2): a failed apply may have left receiving on and retrying; show what the server reports.
      void messengerApi.lan().then(showLan, () => undefined);
      throw reason;
    });
    showLan(next);
    // D3: a code made while receiving stops working when it is off; one made over the other protocol
    // carries the wrong addresses, so a fresh one is made at once.
    if (!next.receiving) setCode(null);
    else if (protocolChanged) {
      setCode(null);
      const fresh = await messengerApi.connectionCode();
      setCode(fresh.code);
      setCopied(false);
    }
  });

  const saveWebhook = (url: string) => guard(async () => {
    // @req FR-MSG-026 AC-6 FR-MSG-015 AC-3: only webhookUrl is sent, so the other settings stay.
    const result = await messengerApi.patchSettings({ webhookUrl: url });
    setHasWebhook(result.hasWebhook);
    setWebhookUrl('');
    setDone(t('messenger.webhook.saved'));
  });

  const shownCode = visibleConnectionCode(code, lan.receiving);
  const lanPort = knownLanPort(lan);
  const copyCode = async () => {
    if (shownCode === null) return;
    try {
      await copyTextToClipboard(shownCode, clipboardDepsOf(owner.window));
      setCopied(true);
    } catch (reason) {
      setError(errorText(reason));
    }
  };

  // FR-MSG-008 AC-17: a code for that contact only; the person hands it over, nothing redeems it by itself.
  const copyNewCode = (contactName: string) => guard(async () => {
    const result = await messengerApi.reconnectCode(contactName);
    await copyTextToClipboard(result.code, clipboardDepsOf(owner.window));
    setDone(t('messenger.contact.newCodeCopied'));
  });

  // R2-FND-004: a declined confirmation leaves the messages and the window state as they were.
  const removeContact = (contactName: string) => {
    void runAction((begin) => messengerActions.removeContact({ name: contactName }, begin));
  };

  return (
    <WindowDialog fitContent
      dialogId="messenger-contacts"
      title={t('messenger.contacts.title')}
      mode="modal"
      defaultRect={{ x: 180, y: 50, width: 660, height: 680 }}
      minSize={{ width: 320, height: 420 }}
      onClose={onClose}
    >
      <div className="msgr-dialog">
        <div className="msgr-dlg-b">
          <div className="msgr-field">
            <label htmlFor="msgr-my-name">{t('messenger.contacts.myName')}</label>
            <div>
              <div className="msgr-row">
                <TextInput id="msgr-my-name" value={myName} className={myNameError ? 'is-bad' : undefined} onChange={(event) => setMyName(event.target.value)} />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy || myNameError !== null || myName.trim() === state.me.name}
                  onClick={() => void guard(async () => { await messengerApi.rename(myName.trim()); })}
                >
                  {t('common.save')}
                </Button>
              </div>
              {myNameError !== null && <div className="msgr-err">{t(myNameError)}</div>}
              <div className="msgr-hint">{t('messenger.contacts.myNameHint')}</div>
            </div>
          </div>

          <div className="msgr-field">
            <span className="msgr-field-label">{t('messenger.contacts.myCode')}</span>
            <div>
              <div className="msgr-row">
                {shownCode !== null
                  ? <code className="msgr-code">{shownCode}</code>
                  : <span className="msgr-faint msgr-grow">{t(lan.receiving ? 'messenger.contacts.noCode' : 'messenger.lan.offForCode')}</span>}
                {shownCode !== null
                  ? <Button size="sm" variant="secondary" icon="copy" onClick={() => void copyCode()}>{copied ? t('messenger.copied') : t('common.copy')}</Button>
                  : <Button size="sm" variant="secondary" disabled={busy || !lan.receiving} onClick={() => void makeCode()}>{t('messenger.contacts.makeCode')}</Button>}
              </div>
              <div className="msgr-hint">{t('messenger.contacts.codeHint')}</div>
            </div>
          </div>

          <div className="msgr-banner msgr-banner-info">
            <span aria-hidden="true">ⓘ</span>
            <span>
              {mode === 'receiving' && <><b>{t('messenger.lan.onTitle', { port: String(lan.port ?? '') })}</b><br />{firewallNote && t(firewallNote)}</>}
              {mode === 'failing' && (
                <><b>{t('messenger.lan.failedTitle')}</b><br />{t(messengerErrorKey(lan.error) ?? 'messenger.error.INTERNAL_ERROR', { port: String(lan.port ?? '') })}</>
              )}
              {mode === 'off' && <><b>{t('messenger.lan.offTitle')}</b><br />{t('messenger.lan.offBody')}</>}
            </span>
            <span className="msgr-lan-actions">
              <label className="msgr-lan-port">
                <span>{t('messenger.lan.port')}</span>
                <TextInput mono inputMode="numeric" value={portText} className={port.ok ? undefined : 'is-bad'} onChange={(event) => setPortText(event.target.value)} />
              </label>
              {lanOn && portChanged && (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void applyLan(true)}>{t('messenger.lan.applyPort')}</Button>
              )}
              <Button size="sm" variant={lanOn ? 'secondary' : 'primary'} disabled={busy || !port.ok} onClick={() => void applyLan(!lanOn)}>
                {lanOn ? t('messenger.lan.turnOff') : t('messenger.lan.turnOn')}
              </Button>
            </span>
          </div>
          {lanPort !== null && <div className="msgr-hint">{t('messenger.lan.portPurpose', { port: lanPort })}</div>}
          {!port.ok && <div className="msgr-err">{t('messenger.lan.portInvalid')}</div>}

          <div className="msgr-field">
            <label className="msgr-field-label" htmlFor="msgr-lan-protocol">{t('messenger.lan.protocol')}</label>
            <div>
              <Select id="msgr-lan-protocol" value={protocol} onChange={(event) => setProtocol(event.target.value as LanProtocol)}>
                <option value="http">{t('messenger.lan.protocolHttp')}</option>
                <option value="https">{t('messenger.lan.protocolHttps')}</option>
              </Select>
              {warnings.includes('plainHttp') && <div className="msgr-hint" role="note">{t('messenger.lan.warning.plainHttp')}</div>}
            </div>
          </div>
          <div className="msgr-field">
            <label className="msgr-field-label" htmlFor="msgr-lan-allow-list">{t('messenger.lan.allowList')}</label>
            <div>
              <textarea
                id="msgr-lan-allow-list"
                className="ui-input msgr-lan-allow-list"
                rows={4}
                spellCheck={false}
                value={allowListText}
                onChange={(event) => setAllowListText(event.target.value)}
              />
              <div className="msgr-hint">{t('messenger.lan.allowListHelp')}</div>
              {warnings.includes('anyAddress') && (
                <div className="msgr-banner msgr-banner-warn" role="note"><span aria-hidden="true">⚠</span><span>{t('messenger.lan.warning.anyAddress')}</span></div>
              )}
              {settingsChanges !== null && (
                <div className="msgr-row">
                  <Button size="sm" variant="primary" disabled={busy || !port.ok} onClick={() => void applyLan(lanOn, true)}>{t('messenger.lan.applySettings')}</Button>
                </div>
              )}
            </div>
          </div>

          <table className="msgr-tbl">
            <thead><tr><th>{t('messenger.contacts.col.name')}</th><th>{t('messenger.contacts.col.state')}</th><th /></tr></thead>
            <tbody>
              {state.contacts.length === 0 && <tr><td colSpan={3} className="msgr-faint">{t('messenger.contacts.none')}</td></tr>}
              {state.contacts.map((contact) => {
                const portNote = contactPortNote(contact);
                const keyNote = contactKeyNote(contact);
                const blockedByMcpLink = state.requests.some((request) => request.fromNode === contact.name && contactRequestNote(request) !== null);
                return (
                <tr key={contact.name}>
                  <td><PersonName node={contact.name} bold />{contact.address && <div className="msgr-faint msgr-mono">{contact.address}</div>}</td>
                  <td>
                    <span className={`msgr-pill msgr-pill-${contact.state === 'connected' ? 'ok' : contact.state === 'disconnected' ? 'neutral' : 'wait'}`}>
                      <span className={`msgr-dot ${contactDot(contact)}`} aria-hidden="true" />
                      {contactStateText(contact)}
                    </span>
                    {keyNote !== null && <div className="msgr-hint">{t(keyNote)}</div>}
                    {portNote !== null && (
                      <div className="msgr-hint">
                        {t(portNote)}{' '}
                        <Button size="sm" variant="secondary" icon="copy" disabled={busy || !lan.receiving} onClick={() => void copyNewCode(contact.name)}>{t('messenger.contact.copyNewCode')}</Button>
                      </div>
                    )}
                    {blockedByMcpLink && (
                      <div className="msgr-hint" role="note">
                        {t('messenger.request.mcpLinkFirst', { name: contact.name })}
                      </div>
                    )}
                  </td>
                  <td className="msgr-right">
                    <Button size="sm" variant="danger-text" disabled={busy} onClick={() => removeContact(contact.name)}>
                      {contact.state === 'requested' ? t('common.cancel') : t('messenger.contacts.remove')}
                    </Button>
                  </td>
                </tr>
                );
              })}
            </tbody>
          </table>

          <div className="msgr-newcontact">
            <b>{t('messenger.contacts.new')}</b>
            <div className="msgr-field">
              <label htmlFor="msgr-contact-name">{t('messenger.contacts.col.name')}</label>
              <div>
                <TextInput
                  id="msgr-contact-name"
                  value={name}
                  disabled={isCode}
                  className={nameError ? 'is-bad' : undefined}
                  onChange={(event) => setName(event.target.value)}
                />
                {nameError !== null && <div className="msgr-err">{t(nameError)}</div>}
              </div>
            </div>
            <div className="msgr-field">
              <label htmlFor="msgr-contact-address">{t('messenger.contacts.address')}</label>
              <div>
                <TextInput
                  id="msgr-contact-address"
                  mono
                  value={address}
                  placeholder={t('messenger.contacts.addressPlaceholder')}
                  onChange={(event) => setAddress(event.target.value)}
                />
                {kind === 'invalid' && <div className="msgr-err">{t('messenger.contacts.addressInvalid')}</div>}
                <div className="msgr-hint">{t('messenger.contacts.addressHint')}</div>
              </div>
            </div>
            {error !== null && (
              <div className="msgr-err" role="alert">
                {error}{' '}
                {detail !== null && <button type="button" className="msgr-link" onClick={() => setShowDetail((open) => !open)}>{t('messenger.contacts.details')}</button>}
                {showDetail && detail !== null && <div className="msgr-mono">{detail}</div>}
              </div>
            )}
            {done !== null && <div className="msgr-ok" role="status">{done}</div>}
            <div className="msgr-row msgr-row-end">
              <Button variant="primary" size="md" disabled={!canConnect} onClick={() => void connect()}>{t('messenger.contacts.connect')}</Button>
            </div>
          </div>

          <div className="msgr-field">
            <label htmlFor="msgr-webhook">{t('messenger.webhook.label')}</label>
            <div>
              <div className="msgr-row">
                <span className={`msgr-pill msgr-pill-${hasWebhook ? 'ok' : 'neutral'}`}>{t(hasWebhook ? 'messenger.webhook.set' : 'messenger.webhook.none')}</span>
                {hasWebhook && (
                  <Button size="sm" variant="danger-text" disabled={busy} onClick={() => void saveWebhook('')}>{t('messenger.webhook.clear')}</Button>
                )}
              </div>
              <div className="msgr-row">
                <TextInput
                  id="msgr-webhook"
                  type="url"
                  mono
                  value={webhookUrl}
                  autoComplete="off"
                  placeholder="https://chat.googleapis.com/v1/spaces/…"
                  onChange={(event) => setWebhookUrl(event.target.value)}
                />
                <Button size="sm" variant="secondary" disabled={busy || webhookUrl.trim() === ''} onClick={() => void saveWebhook(webhookUrl.trim())}>{t('common.save')}</Button>
              </div>
              <div className="msgr-hint">{t('messenger.webhook.hint')}</div>
            </div>
          </div>
        </div>
        <div className="msgr-dlg-f">
          <Button variant="secondary" size="md" onClick={onClose}>{t('common.close')}</Button>
        </div>
      </div>
    </WindowDialog>
  );
}
