// @req FR-PASSKEY-001 AC-1 AC-4 AC-6 AC-7 AC-8
// @req FR-PASSKEY-002 AC-2 AC-3
// Passkey management in Settings. Every action here applies at once; none of it goes through the
// page's Save button, because a passkey lives in the authenticator as soon as it is created.
import { useCallback, useEffect, useState } from 'react';
import { browserSupportsWebAuthn, startRegistration } from '@simplewebauthn/browser';
import { passkeyApi } from '../../services/api';
import {
  canRemovePasskey, passkeyOnlySwitchState, runPasskeyRegistration, type PasskeySummary,
} from '../../services/passkeyLogin';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import { ConfirmModal } from '../Modal';
import { Icon } from '../common/Icon';
import { Button, Field, Spinner, Switch, TextInput } from '../ui';

function formatWhen(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString(activeLanguage());
}

export function PasskeyCard({ order, hidden }: { order?: number; /** FR-UIDS-027 AC-1: left out by the settings search. */ hidden?: boolean } = {}) {
  const [supported, setSupported] = useState<boolean | null>(null);
  const [passkeys, setPasskeys] = useState<PasskeySummary[]>([]);
  const [name, setName] = useState('');
  const [savedName, setSavedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<PasskeySummary | null>(null);
  const [passkeyOnly, setPasskeyOnly] = useState(false);

  const reload = useCallback(async () => {
    const [status, listing] = await Promise.all([passkeyApi.getStatus(), passkeyApi.list()]);
    setSupported(status.supported && browserSupportsWebAuthn());
    setPasskeys(listing.passkeys);
    setName(listing.name);
    setSavedName(listing.name);
    setPasskeyOnly(listing.passkeyOnly ?? status.passkeyOnly ?? false);
  }, []);

  useEffect(() => {
    let active = true;
    reload()
      .catch((err) => { if (active) setError(err instanceof Error ? err.message : String(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [reload]);

  const register = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    const result = await runPasskeyRegistration({
      getOptions: () => passkeyApi.getRegistrationOptions(),
      register: (optionsJSON) => startRegistration({ optionsJSON }),
      verify: (challengeId, response) => passkeyApi.verifyRegistration(challengeId, response),
    });
    if (result.status === 'ok') {
      setPasskeys((list) => [...list, result.passkey]);
      setNotice(t('settings.passkey.added', { name: result.passkey.name }));
    } else if (result.status === 'duplicate') {
      setError(t('settings.passkey.duplicate'));
    } else if (result.status === 'error') {
      setError(result.message);
    }
    setBusy(false);
  };

  const saveName = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await passkeyApi.setName(name);
      setName(saved.name);
      setSavedName(saved.name);
      setNotice(t('settings.passkey.nameSaved'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmDelete = async () => {
    const target = pendingDelete;
    setPendingDelete(null);
    if (!target) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await passkeyApi.remove(target.id);
      setPasskeys((list) => list.filter((p) => p.id !== target.id));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const togglePasskeyOnly = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await passkeyApi.setPasskeyOnly(next);
      setPasskeyOnly(saved.passkeyOnly);
      setNotice(t(saved.passkeyOnly ? 'settings.passkey.onlyEnabled' : 'settings.passkey.onlyDisabled'));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const onlySwitch = passkeyOnlySwitchState(passkeys.length, passkeyOnly);
  const removable = canRemovePasskey(passkeys.length, passkeyOnly);
  const trimmedName = name.trim();
  const nameChanged = trimmedName !== savedName && trimmedName.length > 0 && trimmedName.length <= 64;

  return (
    <section className="settings-card" data-testid="passkey-card" data-settings-card="passkey" hidden={hidden || undefined} style={order === undefined ? undefined : { order }}>
      <div className="settings-card-header">
        <span className="settings-card-icon"><Icon name="lock" size={18} /></span>
        <div className="settings-card-heading">
          <h3>{t('settings.passkey.title')}</h3>
          <p>{t('settings.passkey.description')}</p>
        </div>
      </div>
      <div className="settings-card-body">
        {loading && <span className="settings-qr-status" role="status"><Spinner />{t('settings.passkey.loading')}</span>}

        {!loading && (
          <>
            <Field
              className="settings-field-row"
              htmlFor="settings-passkey-name"
              label={t('settings.passkey.name')}
              help={t('settings.passkey.nameHelp')}
            >
              <div className="settings-passkey-name-row">
                <TextInput
                  id="settings-passkey-name"
                  data-testid="passkey-name"
                  value={name}
                  maxLength={64}
                  onChange={(e) => setName(e.target.value)}
                  disabled={busy}
                />
                <Button variant="secondary" data-testid="passkey-name-save" disabled={busy || !nameChanged} onClick={() => { void saveName(); }}>
                  {t('settings.passkey.nameSave')}
                </Button>
              </div>
            </Field>

            {supported === false && (
              <span className="settings-qr-status" data-testid="passkey-unsupported">
                <Icon name="info" size={14} />
                {t('settings.passkey.unsupported')}
              </span>
            )}

            {passkeys.length === 0
              ? <span className="settings-qr-status" data-testid="passkey-empty">{t('settings.passkey.empty')}</span>
              : (
                <ul className="settings-passkey-list" data-testid="passkey-list">
                  {passkeys.map((passkey) => (
                    <li key={passkey.id} className="settings-passkey-item">
                      <div className="settings-passkey-meta">
                        <strong>{passkey.name}</strong>
                        <span>
                          {t('settings.passkey.meta', {
                            host: passkey.rpId,
                            created: formatWhen(passkey.createdAt),
                            used: passkey.lastUsedAt ? formatWhen(passkey.lastUsedAt) : t('settings.passkey.neverUsed'),
                          })}
                        </span>
                      </div>
                      <Button variant="secondary" icon="trash" disabled={busy || !removable} onClick={() => setPendingDelete(passkey)}>
                        {t('settings.passkey.remove')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

            {!removable && (
              <span className="settings-qr-status" data-testid="passkey-remove-last-blocked">
                <Icon name="info" size={14} />
                {t('settings.passkey.removeLastBlocked')}
              </span>
            )}

            <Field
              className="settings-field-row"
              htmlFor="settings-passkey-only"
              label={t('settings.passkey.only')}
              help={t('settings.passkey.onlyHelp')}
            >
              <div className="settings-passkey-only">
                <Switch
                  id="settings-passkey-only"
                  data-testid="passkey-only-switch"
                  checked={passkeyOnly}
                  disabled={busy || onlySwitch.disabled}
                  onChange={(e) => { void togglePasskeyOnly(e.target.checked); }}
                />
                {onlySwitch.needsPasskey && (
                  <span className="settings-qr-status" data-testid="passkey-only-needs-passkey">
                    <Icon name="info" size={14} />
                    {t('settings.passkey.onlyNeedsPasskey')}
                  </span>
                )}
                <span className="settings-qr-status settings-passkey-only-warning" data-testid="passkey-only-warning">
                  <Icon name="alert" size={14} />
                  {t('settings.passkey.onlyWarning')}
                </span>
              </div>
            </Field>

            <div>
              <Button variant="primary" icon="plus" data-testid="passkey-add" disabled={busy || !supported} onClick={() => { void register(); }}>
                {busy ? t('settings.passkey.working') : t('settings.passkey.add')}
              </Button>
            </div>
          </>
        )}

        {notice && <span className="settings-qr-status" role="status">{notice}</span>}
        {error && (
          <span className="settings-qr-status settings-qr-error" role="alert">
            <Icon name="alert" size={14} />
            {error}
          </span>
        )}
      </div>

      {pendingDelete && (
        <ConfirmModal
          title={t('settings.passkey.removeTitle')}
          message={t('settings.passkey.removeMessage', { name: pendingDelete.name })}
          confirmLabel={t('settings.passkey.remove')}
          cancelLabel={t('common.cancel')}
          destructive
          onConfirm={() => { void confirmDelete(); }}
          onCancel={() => setPendingDelete(null)}
        />
      )}
    </section>
  );
}
