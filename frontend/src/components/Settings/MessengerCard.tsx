// @req FR-MSG-026 AC-5 FR-MSG-027 AC-7 FR-MSG-029 AC-7 AC-8 AC-10 FR-MSG-030 AC-1 AC-8 AC-12 AC-15 AC-16 FR-MSG-038 AC-6
// The messenger settings in Settings. Each change is saved at once through the messenger settings
// API, not through the page's Save button: these settings live in data/messenger/settings.json.
import { useEffect, useRef, useState } from 'react';
import { messengerApi } from '../../services/api';
import type { MessengerSettingsPatch, MessengerSettingsView, MessengerStorageView } from '../Messenger/messengerTypes.ts';
import { errorText } from '../Messenger/messengerFormat.ts';
import { t, type MessageKey } from '../../i18n/i18n.ts';
import { Icon } from '../common/Icon';
import { Button, Field, NumberInput, ProgressBar, Select, Spinner, Switch, TextInput } from '../ui';

const MiB = 1_048_576;
/** @req FR-MSG-040 AC-6: the choices within 5 to 120 minutes. */
const CC_DELAY_CHOICES = [5, 10, 15, 30, 60, 120] as const;
/** While a move copies, the card reads the settings again this often. */
const MOVE_REFRESH_MS = 500;

/** @req FR-MSG-030 AC-2 AC-16: why a folder was refused or cannot be used. */
const FOLDER_REASON_KEYS = {
  NOT_ABSOLUTE: 'settings.messenger.dirReason.NOT_ABSOLUTE',
  SAME_DIRECTORY: 'settings.messenger.dirReason.SAME_DIRECTORY',
  INSIDE_PRESENT: 'settings.messenger.dirReason.INSIDE_PRESENT',
  AROUND_PRESENT: 'settings.messenger.dirReason.AROUND_PRESENT',
  INSIDE_OTHER: 'settings.messenger.dirReason.INSIDE_OTHER',
  NO_SPACE: 'settings.messenger.dirReason.NO_SPACE',
  NOT_WRITABLE: 'settings.messenger.dirReason.NOT_WRITABLE',
  MISSING: 'settings.messenger.dirReason.MISSING',
  MARKER_MISMATCH: 'settings.messenger.dirReason.MARKER_MISMATCH',
  SETTINGS_UNREADABLE: 'settings.messenger.dirReason.SETTINGS_UNREADABLE',
} satisfies Record<string, MessageKey>;

function folderReason(reason: unknown): string | null {
  if (typeof reason !== 'string' || !Object.prototype.hasOwnProperty.call(FOLDER_REASON_KEYS, reason)) return null;
  return t(FOLDER_REASON_KEYS[reason as keyof typeof FOLDER_REASON_KEYS]);
}

/** @req FR-MSG-030 AC-9: the step a move stopped at, in words (the server's MoveStep codes). */
const MOVE_STEP_KEYS = {
  prepare: 'settings.messenger.moveStep.prepare',
  copy: 'settings.messenger.moveStep.copy',
  close: 'settings.messenger.moveStep.close',
  settle: 'settings.messenger.moveStep.settle',
  delta: 'settings.messenger.moveStep.delta',
  commit: 'settings.messenger.moveStep.commit',
} satisfies Record<'prepare' | 'copy' | 'close' | 'settle' | 'delta' | 'commit', MessageKey>;

function moveStepText(step: unknown): string {
  if (typeof step !== 'string' || !Object.prototype.hasOwnProperty.call(MOVE_STEP_KEYS, step)) return t('settings.messenger.moveStep.unknown');
  return t(MOVE_STEP_KEYS[step as keyof typeof MOVE_STEP_KEYS]);
}

/** The reason field of a refusal body (a MessengerError carries its body), read without importing the class. */
function bodyReason(reason: unknown): unknown {
  if (typeof reason !== 'object' || reason === null || !('body' in reason)) return undefined;
  const body = (reason as { body: unknown }).body;
  return typeof body === 'object' && body !== null && 'reason' in body ? (body as { reason: unknown }).reason : undefined;
}

/** A refusal in words: a folder reason when the server named one, else the messenger error text. */
function refusalText(reason: unknown): string {
  return folderReason(bodyReason(reason)) ?? errorText(reason);
}

const mib = (bytes: number) => Math.round(bytes / MiB);
/** A size in MiB for a progress count: three significant digits below 100 MiB, so a small move does not read 0. */
const mibText = (bytes: number) => {
  const value = bytes / MiB;
  return value >= 100 ? String(Math.round(value)) : String(Number(value.toPrecision(3)));
};

/** A size in MiB, saved in bytes when the field is left with a new value. */
function SizeField({ testId, label, help, bytes, disabled, onSave }: {
  testId: string; label: string; help: string; bytes: number; disabled: boolean; onSave: (bytes: number) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState(String(mib(bytes)));
  // @req FR-MSG-029 AC-7 AC-10: whether the user edited the field since the server's value arrived or since a save.
  const [edited, setEdited] = useState(false);
  // @req FR-MSG-029 AC-7
  const saving = useRef(false);
  useEffect(() => { setDraft(String(mib(bytes))); setEdited(false); }, [bytes]);
  const commit = () => {
    // @req FR-MSG-029 AC-7 AC-10: an untouched field never rewrites a stored value that is not a whole MiB.
    if (!edited || saving.current) return;
    const value = Number(draft);
    if (!Number.isFinite(value) || value <= 0 || value * MiB === bytes) return;
    // @req FR-MSG-029 AC-7: a refused save keeps the field edited, so leaving it again tries again.
    // @req FR-MSG-029 AC-7
    saving.current = true;
    void onSave(Math.round(value * MiB)).then((saved) => { if (saved) setEdited(false); }).finally(() => { saving.current = false; });
  };
  return (
    <Field className="settings-field-row" label={label} htmlFor={testId} help={help}>
      <NumberInput
        id={testId}
        data-testid={testId}
        unit="MiB"
        min={1}
        value={draft}
        disabled={disabled}
        onChange={(event) => { setDraft(event.target.value); setEdited(true); }}
        onBlur={commit}
        onKeyDown={(event) => { if (event.key === 'Enter') commit(); }}
      />
    </Field>
  );
}

/** A folder with its Move button; while the store cannot be used the button uses the folder as it is. */
function FolderField({ testId, label, value, unavailable, disabled, onMove }: {
  testId: string; label: string; value: string; unavailable: boolean; disabled: boolean; onMove: (folder: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  const changed = draft.trim() !== '' && (unavailable || draft.trim() !== value);
  return (
    <Field className="settings-field-row" label={label} htmlFor={testId} help={t('settings.messenger.dirHelp')}>
      <span className="settings-inline-row">
        <TextInput id={testId} data-testid={testId} mono value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} />
        <Button size="sm" data-testid={`${testId}-move`} disabled={disabled || !changed} onClick={() => onMove(draft.trim())}>
          {unavailable ? t('settings.messenger.choose') : t('settings.messenger.move')}
        </Button>
      </span>
    </Field>
  );
}

/** @req FR-MSG-038 AC-6: the folder agents save room files into; empty means each session's downloads folder. */
function AgentDownloadField({ value, disabled, onSave }: { value: string; disabled: boolean; onSave: (folder: string) => void }) {
  const testId = 'settings-messenger-agent-download-dir';
  const [draft, setDraft] = useState(value);
  useEffect(() => { setDraft(value); }, [value]);
  return (
    <Field className="settings-field-row" label={t('settings.messenger.agentDownloadDir')} htmlFor={testId} help={t('settings.messenger.agentDownloadDirHelp')}>
      <span className="settings-inline-row">
        <TextInput id={testId} data-testid={testId} mono value={draft} disabled={disabled} onChange={(event) => setDraft(event.target.value)} />
        <Button size="sm" data-testid={`${testId}-save`} disabled={disabled || draft.trim() === value} onClick={() => onSave(draft.trim())}>
          {t('common.save')}
        </Button>
      </span>
    </Field>
  );
}

function StorageSection({ settings, storage, busy, onPatch, onRetry }: {
  settings: MessengerSettingsView; storage: MessengerStorageView; busy: boolean;
  onPatch: (patch: MessengerSettingsPatch) => Promise<boolean>; onRetry: () => void;
}) {
  const unavailable = storage.state === 'storage-unavailable';
  const moving = storage.move !== undefined;
  const last = storage.lastMove;
  return (
    <>
      <h4 className="settings-subheading">{t('settings.messenger.storageTitle')}</h4>
      {unavailable && (
        <div className="ui-field-error" role="alert" data-testid="settings-messenger-storage-unavailable">
          <span>{t('settings.messenger.storageUnavailable', { path: storage.path ?? '' })} {folderReason(storage.reason) ?? ''}</span>
          <Button size="sm" data-testid="settings-messenger-storage-retry" disabled={busy} onClick={onRetry}>{t('settings.messenger.retry')}</Button>
        </div>
      )}
      <span className="settings-qr-status" data-testid="settings-messenger-storage-usage">
        {t('settings.messenger.storageUsage', { used: `${mib(storage.usedBytes)} MiB`, limit: `${mib(settings.storageLimitBytes)} MiB` })}
      </span>
      <SizeField
        testId="settings-messenger-storage-limit"
        label={t('settings.messenger.storageLimit')}
        help={t('settings.messenger.storageLimitHelp')}
        bytes={settings.storageLimitBytes}
        disabled={busy || unavailable}
        onSave={(bytes) => onPatch({ storageLimitBytes: bytes })}
      />
      <SizeField
        testId="settings-messenger-max-file"
        label={t('settings.messenger.maxFile')}
        help={t('settings.messenger.maxFileHelp')}
        bytes={settings.maxFileBytes}
        disabled={busy || unavailable}
        onSave={(bytes) => onPatch({ maxFileBytes: bytes })}
      />
      <FolderField
        testId="settings-messenger-files-dir"
        label={t('settings.messenger.filesDir')}
        value={storage.filesDir ?? ''}
        unavailable={unavailable}
        disabled={busy || moving}
        onMove={(folder) => void onPatch({ filesDir: folder })}
      />
      <FolderField
        testId="settings-messenger-logs-dir"
        label={t('settings.messenger.logsDir')}
        value={storage.logsDir ?? ''}
        unavailable={unavailable}
        disabled={busy || moving}
        onMove={(folder) => void onPatch({ logsDir: folder })}
      />
      {storage.move && (
        <ProgressBar
          label={storage.move.kind === 'files' ? t('settings.messenger.movingFiles') : t('settings.messenger.movingLogs')}
          // @req FR-MSG-030 AC-12: the bar follows the byte ratio at any size; only the count is rounded.
          value={storage.move.copiedBytes / MiB}
          max={storage.move.totalBytes / MiB}
          count={`${mibText(storage.move.copiedBytes)} / ${mibText(storage.move.totalBytes)}`}
        />
      )}
      {!moving && last && (
        <span className="settings-qr-status" role="status" data-testid="settings-messenger-move-result">
          {last.state === 'done' ? t('settings.messenger.moveDone', { from: last.from }) : t('settings.messenger.moveFailed', { step: moveStepText(last.step) })}
        </span>
      )}
    </>
  );
}

export function MessengerCard({ order, hidden }: { order?: number; /** FR-UIDS-027 AC-1: left out by the settings search. */ hidden?: boolean } = {}) {
  const [settings, setSettings] = useState<MessengerSettingsView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [storageError, setStorageError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    messengerApi.settings()
      .then((view) => { if (active) setSettings(view); })
      .catch((reason) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, []);

  // @req FR-MSG-030 AC-12: while a move copies, the card reads its progress again until the end.
  const copying = settings?.storage?.move !== undefined;
  useEffect(() => {
    if (!copying) return undefined;
    let active = true;
    const timer = setTimeout(() => {
      messengerApi.settings().then((view) => { if (active) setSettings(view); }, () => undefined);
    }, MOVE_REFRESH_MS);
    return () => { active = false; clearTimeout(timer); };
  }, [copying, settings]);

  // The switch reads "suggest moving", the stored key "hide": it shows what the server answered.
  const saveSwitch = async (patch: MessengerSettingsPatch) => {
    setBusy(true);
    setError(null);
    try {
      setSettings(await messengerApi.patchSettings(patch));
    } catch (reason) {
      setError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  /** @req FR-MSG-029 AC-7: true when the server took the change. */
  const saveStorage = async (work: () => Promise<MessengerSettingsView>): Promise<boolean> => {
    setBusy(true);
    setStorageError(null);
    try {
      setSettings(await work());
      return true;
    } catch (reason) {
      setStorageError(refusalText(reason));
      return false;
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="settings-card" data-testid="messenger-card" data-settings-card="messenger" hidden={hidden || undefined} style={order === undefined ? undefined : { order }}>
      <div className="settings-card-header">
        <span className="settings-card-icon"><Icon name="chat" size={18} /></span>
        <div className="settings-card-heading">
          <h3>{t('settings.messenger.title')}</h3>
          <p>{t('settings.messenger.description')}</p>
        </div>
      </div>
      <div className="settings-card-body">
        {settings === null && error === null && <span className="settings-qr-status" role="status"><Spinner />{t('settings.messenger.loading')}</span>}
        {settings !== null && (
          <Field
            className="settings-field-row settings-check-row"
            label={(
              <Switch
                data-testid="settings-messenger-move-suggestion"
                checked={!settings.hideMoveSuggestion}
                disabled={busy}
                onChange={(event) => void saveSwitch({ hideMoveSuggestion: !event.target.checked })}
              >
                {t('settings.messenger.moveSuggestion')}
              </Switch>
            )}
            help={t('settings.messenger.moveSuggestionHelp')}
            error={error ?? undefined}
          >
            {null}
          </Field>
        )}
        {settings !== null && (
          <Field
            className="settings-field-row settings-check-row"
            label={(
              // @req FR-MSG-034 AC-1: unset means on.
              <Switch
                data-testid="settings-messenger-photo-resize"
                checked={settings.photoResize !== false}
                disabled={busy}
                onChange={(event) => void saveSwitch({ photoResize: event.target.checked })}
              >
                {t('settings.messenger.photoResize')}
              </Switch>
            )}
          >
            {null}
          </Field>
        )}
        {settings !== null && (
          // @req FR-MSG-040 AC-6
          <Field className="settings-field-row" label={t('settings.messenger.ccMaxDelay')} htmlFor="settings-messenger-cc-delay" help={t('settings.messenger.ccMaxDelayHelp')}>
            <Select
              id="settings-messenger-cc-delay"
              value={String(settings.ccMaxDelayMinutes ?? 30)}
              disabled={busy}
              onChange={(event) => void saveSwitch({ ccMaxDelayMinutes: Number(event.target.value) })}
            >
              {CC_DELAY_CHOICES.map((minutes) => (
                <option key={minutes} value={String(minutes)}>{t('settings.messenger.ccMaxDelayOption', { count: minutes })}</option>
              ))}
            </Select>
          </Field>
        )}
        {settings !== null && (
          <AgentDownloadField
            value={settings.agentDownloadDir ?? ''}
            disabled={busy}
            onSave={(folder) => void saveStorage(() => messengerApi.patchSettings({ agentDownloadDir: folder }))}
          />
        )}
        {settings !== null && settings.storage && (
          <StorageSection
            settings={settings}
            storage={settings.storage}
            busy={busy}
            onPatch={(patch) => saveStorage(() => messengerApi.patchSettings(patch))}
            onRetry={() => void saveStorage(() => messengerApi.retryStorage())}
          />
        )}
        {storageError !== null && <span className="ui-field-error" role="alert">{storageError}</span>}
        {settings === null && error !== null && <span className="ui-field-error" role="alert">{error}</span>}
      </div>
    </section>
  );
}
