// @req FR-WG-001 AC-1 AC-3 AC-6
// @req FR-WG-002 AC-1 AC-2 AC-3 AC-4 AC-5
// @req FR-WG-003 AC-3
// Remote access (WireGuard) in Settings. Like the passkey card it loads and saves on its own: the
// tunnel lives in a sidecar the server restarts, not in the settings form the page Save button
// writes. A new device's QR and config hold its private key and are shown once, in a dialog.
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { remoteAccessApi } from '../../services/api';
import { activeLanguage, t } from '../../i18n/i18n.ts';
import type { RemoteAccessDevice, RemoteAccessNewDevice, RemoteAccessStatus } from '../../types/remoteAccess.ts';
import { ConfirmModal } from '../Modal';
import { Icon } from '../common/Icon';
import { Button, Checkbox, Chip, Field, Spinner, Switch, TextInput } from '../ui';
import {
  DEVICE_NAME_MAX,
  addDeviceBlockKey,
  draftFromStatus,
  formatLastHandshake,
  normalizeDeviceName,
  qrImageSrc,
  remoteAccessStateView,
  settingsPatch,
  type RemoteAccessDraft,
} from './remoteAccessModel';

const POLL_RUNNING_MS = 15_000;
const POLL_STARTING_MS = 2_000;

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function RemoteAccessCard({ order, hidden }: { order?: number; /** FR-UIDS-027 AC-1: left out by the settings search. */ hidden?: boolean } = {}) {
  const [status, setStatus] = useState<RemoteAccessStatus | null>(null);
  const [draft, setDraft] = useState<RemoteAccessDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [deviceName, setDeviceName] = useState('');
  const [newDevice, setNewDevice] = useState<RemoteAccessNewDevice | null>(null);
  const [pendingRemove, setPendingRemove] = useState<RemoteAccessDevice | null>(null);

  const applyStatus = useCallback((next: RemoteAccessStatus) => {
    setStatus(next);
    setDraft(draftFromStatus(next));
  }, []);

  useEffect(() => {
    let active = true;
    remoteAccessApi.getStatus()
      .then((next) => { if (active) applyStatus(next); })
      .catch((err) => { if (active) setError(errorText(err)); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [applyStatus]);

  // FR-WG-001 AC-3 / FR-WG-002 AC-4: keep the state and last connection times current while on.
  // A poll refreshes the status only; what the user is typing stays.
  const pollState = status?.enabled ? status.state : null;
  useEffect(() => {
    if (pollState === null || hidden) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      remoteAccessApi.getStatus()
        .then((next) => { if (active) setStatus(next); })
        .catch(() => { /* the next save or reload reports it */ });
    }, pollState === 'starting' ? POLL_STARTING_MS : POLL_RUNNING_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [pollState, status, hidden]);

  const save = async () => {
    if (!status || !draft) return;
    const result = settingsPatch(draft, status);
    if (!result.ok || Object.keys(result.patch).length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      applyStatus(await remoteAccessApi.updateSettings(result.patch));
      setNotice(t('settings.remoteAccess.saved'));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const addDevice = async () => {
    const name = normalizeDeviceName(deviceName);
    if (name === null) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const created = await remoteAccessApi.addDevice(name);
      setNewDevice(created);
      setDeviceName('');
      setStatus((current) => (current ? { ...current, devices: [...current.devices, created.device] } : current));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const confirmRemove = async () => {
    const target = pendingRemove;
    setPendingRemove(null);
    if (!target) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await remoteAccessApi.removeDevice(target.id);
      setStatus((current) => (current ? { ...current, devices: current.devices.filter((d) => d.id !== target.id) } : current));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const patch = status && draft ? settingsPatch(draft, status) : null;
  const canSave = patch !== null && patch.ok && Object.keys(patch.patch).length > 0;
  const portInvalid = patch !== null && !patch.ok;
  const stateView = status ? remoteAccessStateView(status) : null;
  const blockKey = status ? addDeviceBlockKey(status) : null;
  const now = Date.now();
  const language = activeLanguage();
  const updateDraft = (change: Partial<RemoteAccessDraft>) => setDraft((current) => (current ? { ...current, ...change } : current));

  return (
    <section
      className="settings-card settings-wg-card"
      data-testid="remote-access-card"
      data-settings-card="remoteAccess"
      hidden={hidden || undefined}
      style={order === undefined ? undefined : { order }}
    >
      <div className="settings-card-header">
        <span className="settings-card-icon"><Icon name="external" size={18} /></span>
        <div className="settings-card-heading">
          <h3>{t('settings.remoteAccess.title')}</h3>
          <p>{t('settings.remoteAccess.description')}</p>
        </div>
      </div>
      <div className="settings-card-body">
        {loading && <span className="settings-qr-status" role="status"><Spinner />{t('settings.remoteAccess.loading')}</span>}

        {!loading && status && draft && stateView && (
          <>
            <div className="settings-wg-state">
              <span>{t('settings.remoteAccess.stateLabel')}</span>
              <span data-testid="remote-access-state"><Chip tone={stateView.tone}>{t(stateView.key)}</Chip></span>
            </div>
            {stateView.detail && (
              <span className="settings-qr-status settings-qr-error" role="alert" data-testid="remote-access-error">
                <Icon name="alert" size={14} />
                {stateView.detail}
              </span>
            )}
            {!status.sidecarAvailable && (
              <span className="settings-qr-status" data-testid="remote-access-no-sidecar">{t('settings.remoteAccess.noSidecar')}</span>
            )}

            <Switch
              data-testid="remote-access-enabled"
              className="settings-wg-switch"
              checked={draft.enabled}
              disabled={busy || !status.sidecarAvailable}
              onChange={(e) => updateDraft({ enabled: e.target.checked })}
            >
              {t('settings.remoteAccess.enabled')}
            </Switch>

            <Field
              className="settings-field-row"
              htmlFor="settings-remote-access-port"
              label={t('settings.remoteAccess.port')}
              help={t('settings.remoteAccess.portHelp')}
              error={portInvalid ? t('settings.remoteAccess.portInvalid') : undefined}
            >
              <TextInput
                id="settings-remote-access-port"
                data-testid="remote-access-port"
                inputMode="numeric"
                autoComplete="off"
                aria-invalid={portInvalid || undefined}
                value={draft.listenPort}
                disabled={busy}
                onChange={(e) => updateDraft({ listenPort: e.target.value })}
              />
            </Field>

            <Field
              className="settings-field-row"
              htmlFor="settings-remote-access-endpoint"
              label={t('settings.remoteAccess.endpoint')}
              help={t('settings.remoteAccess.endpointHelp')}
            >
              <TextInput
                id="settings-remote-access-endpoint"
                data-testid="remote-access-endpoint"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                placeholder={t('settings.remoteAccess.endpointPlaceholder')}
                value={draft.endpointHost}
                disabled={busy}
                onChange={(e) => updateDraft({ endpointHost: e.target.value })}
              />
            </Field>

            {/* FR-WG-003 AC-3: applied when the server next starts, said beside the option. */}
            <Field
              className="settings-field-row settings-check-row"
              label={(
                <>
                  <Checkbox
                    data-testid="remote-access-tunnel-only"
                    checked={draft.tunnelOnly}
                    disabled={busy}
                    onChange={(e) => updateDraft({ tunnelOnly: e.target.checked })}
                  >
                    {t('settings.remoteAccess.tunnelOnly')}
                  </Checkbox>
                  {' '}
                  <Chip tone="warn" className="settings-scope-badge scope-next-start">{t('settings.scope.nextStart')}</Chip>
                </>
              )}
              help={t('settings.remoteAccess.tunnelOnlyHelp')}
            >
              {null}
            </Field>

            <div>
              <Button variant="primary" icon="save" data-testid="remote-access-save" disabled={busy || !canSave} onClick={() => { void save(); }}>
                {t('settings.remoteAccess.save')}
              </Button>
            </div>

            <h4 className="settings-wg-subtitle">{t('settings.remoteAccess.devices')}</h4>
            {status.devices.length === 0
              ? <span className="settings-qr-status">{t('settings.remoteAccess.devicesEmpty')}</span>
              : (
                <ul className="settings-passkey-list">
                  {status.devices.map((device) => (
                    <li key={device.id} className="settings-passkey-item settings-wg-device" data-testid="remote-access-device">
                      <div className="settings-passkey-meta">
                        <strong>{device.name}</strong>
                        <span>
                          {t('settings.remoteAccess.deviceMeta', {
                            address: device.address,
                            when: formatLastHandshake(device.lastHandshakeAt, now, language) ?? t('settings.remoteAccess.neverConnected'),
                          })}
                        </span>
                      </div>
                      <Button variant="secondary" icon="trash" disabled={busy} onClick={() => setPendingRemove(device)}>
                        {t('settings.remoteAccess.remove')}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}

            <Field className="settings-field-row" htmlFor="settings-remote-access-device-name" label={t('settings.remoteAccess.deviceName')}>
              <div className="settings-wg-add-row">
                <TextInput
                  id="settings-remote-access-device-name"
                  data-testid="remote-access-device-name"
                  maxLength={DEVICE_NAME_MAX}
                  placeholder={t('settings.remoteAccess.deviceNamePlaceholder')}
                  value={deviceName}
                  disabled={busy || blockKey !== null}
                  onChange={(e) => setDeviceName(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Enter') void addDevice(); }}
                />
                <Button
                  variant="secondary"
                  icon="plus"
                  data-testid="remote-access-add"
                  disabled={busy || blockKey !== null || normalizeDeviceName(deviceName) === null}
                  onClick={() => { void addDevice(); }}
                >
                  {busy ? t('settings.remoteAccess.adding') : t('settings.remoteAccess.add')}
                </Button>
              </div>
            </Field>
            {blockKey !== null && blockKey !== 'settings.remoteAccess.noSidecar' && (
              <span className="settings-qr-status" data-testid="remote-access-add-blocked">{t(blockKey)}</span>
            )}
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

      {pendingRemove && (
        <ConfirmModal
          title={t('settings.remoteAccess.removeTitle')}
          message={t('settings.remoteAccess.removeMessage', { name: pendingRemove.name })}
          confirmLabel={t('settings.remoteAccess.remove')}
          cancelLabel={t('common.cancel')}
          destructive
          onConfirm={() => { void confirmRemove(); }}
          onCancel={() => setPendingRemove(null)}
        />
      )}
      {newDevice && <NewDeviceDialog created={newDevice} onClose={() => setNewDevice(null)} />}
    </section>
  );
}

/** FR-WG-002 AC-1 AC-2: the one showing of a new device's QR and config. */
function NewDeviceDialog({ created, onClose }: { created: RemoteAccessNewDevice; onClose: () => void }) {
  const [copy, setCopy] = useState<'idle' | 'copied' | 'failed'>('idle');
  const configRef = useRef<HTMLTextAreaElement>(null);

  const copyConfig = async () => {
    try {
      await navigator.clipboard.writeText(created.config);
      setCopy('copied');
    } catch {
      setCopy('failed');
      configRef.current?.select();
    }
  };

  // Neither the overlay nor Esc closes it: the key cannot be shown again, so only the button does.
  return createPortal(
    <div className="modal-overlay">
      <div
        className="settings-wg-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-wg-dialog-title"
        data-testid="remote-access-device-dialog"
      >
        <h2 className="modal-title" id="settings-wg-dialog-title">{t('settings.remoteAccess.dialog.title', { name: created.device.name })}</h2>
        <p className="settings-wg-warning" role="note">
          <Icon name="alert" size={16} />
          <span>{t('settings.remoteAccess.dialog.onceWarning')}</span>
        </p>
        <img className="settings-wg-qr" src={qrImageSrc(created.qrSvg)} alt={t('settings.remoteAccess.dialog.qrAlt')} />
        <div className="settings-wg-steps">
          <strong>{t('settings.remoteAccess.dialog.steps')}</strong>
          <ol>
            <li>{t('settings.remoteAccess.dialog.step1')}</li>
            <li>{t('settings.remoteAccess.dialog.step2')}</li>
            <li>{t('settings.remoteAccess.dialog.step3')}</li>
          </ol>
        </div>
        <label className="ui-field-label" htmlFor="settings-wg-config">{t('settings.remoteAccess.dialog.config')}</label>
        <textarea
          id="settings-wg-config"
          ref={configRef}
          className="ui-input ui-input-mono settings-wg-config"
          data-testid="remote-access-config"
          readOnly
          spellCheck={false}
          value={created.config}
        />
        {copy !== 'idle' && (
          <span className={copy === 'failed' ? 'settings-qr-status settings-qr-error' : 'settings-qr-status'} role="status">
            {copy === 'copied' ? t('settings.remoteAccess.dialog.copied') : t('settings.remoteAccess.dialog.copyFailed')}
          </span>
        )}
        <div className="settings-wg-dialog-actions">
          <Button variant="secondary" icon="copy" data-testid="remote-access-copy" onClick={() => { void copyConfig(); }}>
            {t('settings.remoteAccess.dialog.copy')}
          </Button>
          <Button autoFocus variant="primary" data-testid="remote-access-dialog-close" onClick={onClose}>
            {t('common.close')}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
