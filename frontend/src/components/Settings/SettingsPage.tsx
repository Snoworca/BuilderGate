import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type {
  EditableSettingsKey,
  EditableSettingsValues,
  FieldApplyScope,
  FieldCapability,
  SettingsApplySummary,
  SettingsSnapshot,
  TOTPQRInfo,
} from '../../types';
import { authApi, sessionSnapshotApi, settingsApi } from '../../services/api';
import { dayLabelOf, timeLabelOf } from '../SessionSave/sessionRestoreModel.ts';
import type { SnapshotStatus } from '../SessionSave/sessionSnapshotModel.ts';
import { ConfirmModal } from '../Modal';
import { PasskeyCard } from './PasskeyCard';
import { RemoteAccessCard } from './RemoteAccessCard';
import { decisionHtmlScriptsAlways } from '../decision/decisionHtmlFrame';
import { useDecisionStoredFlag } from '../decision/decisionStoredFlag';
import { decisionDockStore, useDecisionDockState } from '../decision/decisionDockModel';
import { MessengerCard } from './MessengerCard';
import { settingsCardOrder } from './settingsCardLayout';
import { filterSettingsCards, settingsSearchEntry, type SettingsSearchCardId, type SettingsSearchEntry } from './settingsSearch';
import { Icon } from '../common/Icon';
import type { IconName } from '../common/iconGlyphs';
import { Button, Checkbox, Chip, Field, NumberInput, Select, Spinner, TextInput } from '../ui';
import type { ChipTone } from '../ui';
import {
  readBrowserAutoRedrawSettings,
  writeBrowserAutoRedrawSettings,
  clampAutoRedrawDelay,
  type AutoRedrawSettings,
} from '../../utils/autoRedrawSettings';
import {
  MOBILE_SCROLL_SPEED_DEFAULT,
  MOBILE_SCROLL_SPEED_OPTIONS,
  readBrowserMobileScrollSpeed,
  writeBrowserMobileScrollSpeed,
} from '../../utils/mobileScrollSettings';
import { AUTO_FOCUS_RATIO_KEY, AUTO_FOCUS_RATIO_DEFAULT, FOCUS_RATIO_KEY, FOCUS_RATIO_DEFAULT } from '../../utils/mosaic';
import { validatePasswordPolicy } from '../../utils/passwordPolicy';
import { reloadRuntimeConfig } from '../../utils/inputReliabilityMode';
import {
  TERMINAL_BACKEND_OPTIONS,
  WAVE6_RESOURCE_LIMIT_GROUPS,
  buildSettingsPatch,
  formatResourceLimitInput,
  getResourceLimitValue,
  parseResourceLimitInput,
  resourceLimitTestId,
  resourceLimitUnitLabel,
  setResourceLimitValue,
  terminalBackendFromUseConpty,
  useConptyFromTerminalBackend,
  validateSessionSaveDraft,
  validateWave6ResourceLimitDraft,
  validateWave6ResourceLimitField,
} from './settingsDraftHelpers';
import { availableLanguages, readLanguagePreference, t, writeLanguagePreference } from '../../i18n/i18n.ts';
import type { MessageKey } from '../../i18n/i18n.ts';
import { currentThemePreference, isThemePreference, setThemePreference, type ThemePreference } from '../../theme/appTheme';
import { useWorkspaceSidebarFoldedStyle, workspaceSidebarFoldedStyleStore } from '../Workspace/workspaceSidebarStore.ts';
import { mobileTabLabelStore, useMobileTabLabelMode } from '../Workspace/mobileTabLabelStore.ts';
import { APP_VERSION } from '../../utils/appVersion.ts';
import './SettingsPage.css';
import { UsageLimitsForm } from '../UsageLimits/UsageLimitsForm';
import { DecisionTelegramSettings } from './DecisionTelegramSettings';
import { DeleteAllMemories } from './DeleteAllMemories.tsx';
import type { MemoryViewerClient, MemoryWorkspace } from '../MemoryViewer/memoryViewerModel.ts';
import { createMemorySearchStore, useMemorySearchView, type MemorySearchStore } from '../MemoryIndex/memorySearchStore.ts';

interface SecretDraft {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}

interface Props {
  visible: boolean;
  onBack: () => void;
  /** FR-MEM-023 AC-8: the memory search state App reads, for the memory card's reason line. */
  memorySearch?: MemorySearchStore;
  /** FR-MEM-030 AC-1: opens the memory window from the memory card. */
  onOpenMemoryViewer?: () => void;
  /** FR-MEM-034: the memory calls, and the Workspace names its export writes. */
  memoryClient?: MemoryViewerClient;
  workspaces?: readonly MemoryWorkspace[];
  isMobile?: boolean;
}

const EMPTY_SECRETS: SecretDraft = {
  currentPassword: '',
  newPassword: '',
  confirmPassword: '',
};

/** Shown when a request fails without an Error to describe it. */
const UNKNOWN_CAUSE: MessageKey = 'settings.error.unknownCause';
const WINPTY_UNAVAILABLE: MessageKey = 'settings.pty.winptyUnavailable';
const PASSWORD_MISMATCH: MessageKey = 'settings.password.mismatch';
const PASSWORD_INCOMPLETE: MessageKey = 'settings.password.incomplete';

/** Option values stay what config.json5 holds; only the plain-word ones get Korean. */
const SHELL_OPTION_LABELS: Record<string, MessageKey | string> = {
  auto: 'settings.shell.auto',
  powershell: 'PowerShell',
  wsl: 'WSL',
};
const POWERSHELL_BACKEND_LABELS: Record<string, MessageKey | string> = {
  inherit: 'settings.pty.inheritTerminalBackend',
  conpty: 'ConPTY',
};

/** FR-MEM-023 AC-8: an empty store for a page drawn without one. */
const NO_MEMORY_SEARCH = createMemorySearchStore();
const NO_WORKSPACES: readonly MemoryWorkspace[] = [];
/** FR-UIDS-027 AC-1: the card ids the search keeps; null shows every card. */
const SettingsCardFilter = createContext<ReadonlySet<string> | null>(null);

export function SettingsPage({ visible, onBack, memorySearch = NO_MEMORY_SEARCH, onOpenMemoryViewer, memoryClient, workspaces = NO_WORKSPACES, isMobile = false }: Props) {
  const isInteractiveRef = useRef(false);
  const [snapshot, setSnapshot] = useState<SettingsSnapshot | null>(null);
  const [draft, setDraft] = useState<EditableSettingsValues | null>(null);
  // FR-AITUI-019 AC-4: the last auto save, read with the settings.
  const [autoSaveStatus, setAutoSaveStatus] = useState<SnapshotStatus['autoSave'] | null>(null);
  const [secrets, setSecrets] = useState<SecretDraft>(EMPTY_SECRETS);
  const [loading, setLoading] = useState(false);
  const [totpQR, setTotpQR] = useState<TOTPQRInfo | null>(null);
  const [totpQRLoading, setTotpQRLoading] = useState(false);
  const [totpQRError, setTotpQRError] = useState<string | null>(null);

  // Grid Layout 로컬 설정 (localStorage, 서버 무관)
  const [autoFocusRatio, setAutoFocusRatio] = useState<number>(() => {
    try {
      const v = localStorage.getItem(AUTO_FOCUS_RATIO_KEY);
      if (v) { const n = parseFloat(v); if (n >= 1 && n <= 3) return n; }
    } catch { /* ignore */ }
    return AUTO_FOCUS_RATIO_DEFAULT;
  });

  const handleAutoFocusRatioChange = (value: number) => {
    const clamped = Math.round(Math.max(1, Math.min(3, value)) * 10) / 10;
    setAutoFocusRatio(clamped);
    localStorage.setItem(AUTO_FOCUS_RATIO_KEY, clamped.toString());
  };

  const [focusRatio, setFocusRatio] = useState<number>(() => {
    try {
      const v = localStorage.getItem(FOCUS_RATIO_KEY);
      if (v) { const n = parseFloat(v); if (n > 0 && n < 1) return n; }
    } catch { /* ignore */ }
    return FOCUS_RATIO_DEFAULT;
  });

  const handleFocusRatioChange = (value: number) => {
    const clamped = Math.round(Math.max(0.1, Math.min(0.9, value)) * 100) / 100;
    setFocusRatio(clamped);
    localStorage.setItem(FOCUS_RATIO_KEY, clamped.toString());
  };

  // REL-BGSTAB-053 AC-5: automatic redraw after a switch, kept in this browser.
  const [autoRedraw, setAutoRedraw] = useState<AutoRedrawSettings>(readBrowserAutoRedrawSettings);
  const updateAutoRedraw = (patch: Partial<AutoRedrawSettings>) => {
    const next = { ...autoRedraw, ...patch };
    next.delayMs = clampAutoRedrawDelay(next.delayMs);
    setAutoRedraw(next);
    writeBrowserAutoRedrawSettings(next);
  };

  // FR-ARCH-015: how fast a one-finger drag scrolls a mobile terminal, kept in this browser.
  const [mobileScrollSpeed, setMobileScrollSpeed] = useState<number>(readBrowserMobileScrollSpeed);
  const updateMobileScrollSpeed = (speed: number) => {
    setMobileScrollSpeed(speed);
    writeBrowserMobileScrollSpeed(speed);
  };

  // FR-UIDS-020: the app theme, kept in this browser and applied at once. It is not part of
  // the draft, so choosing one neither enables Save nor asks to discard on Close.
  // @req FR-UIDS-020 AC-1
  // @req FR-UIDS-020 AC-3
  const [themeChoice, setThemeChoice] = useState<ThemePreference>(currentThemePreference);
  // FR-UIDS-016 AC-9: per-browser, applied to the sidebar at once through its store.
  const foldedStyle = useWorkspaceSidebarFoldedStyle();
  // @req FR-UIDS-024 AC-6: per-browser, applied to the mobile tabs at once through its store.
  const tabLabelMode = useMobileTabLabelMode();
  const chooseTheme = (value: string) => {
    if (!isThemePreference(value)) return;
    setThemeChoice(value);
    setThemePreference(value);
  };

  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [summary, setSummary] = useState<SettingsApplySummary | null>(null);
  const [showDiscardConfirm, setShowDiscardConfirm] = useState(false);
  // @req FR-UIDS-027 AC-1
  const [searchQuery, setSearchQuery] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);

  const loadTotpQr = useCallback(async (isActive: () => boolean = () => true): Promise<void> => {
    setTotpQRLoading(true);
    setTotpQRError(null);

    try {
      const nextQr = await authApi.getTotpQr();
      if (!isActive()) return;
      setTotpQR(nextQr);
    } catch (error) {
      if (!isActive()) return;
      setTotpQR(null);
      setTotpQRError(error instanceof Error ? error.message : t(UNKNOWN_CAUSE));
    } finally {
      if (isActive()) setTotpQRLoading(false);
    }
  }, []);

  useEffect(() => {
    isInteractiveRef.current = visible;
    return () => {
      isInteractiveRef.current = false;
    };
  }, [visible]);

  useEffect(() => {
    if (!visible) return;

    let active = true;
    setLoading(true);
    setLoadError(null);

    sessionSnapshotApi.getStatus()
      .then((status) => { if (active) setAutoSaveStatus(status.autoSave ?? null); })
      .catch(() => undefined);

    settingsApi.getSettings()
      .then((nextSnapshot) => {
        if (!active) return;
        setSnapshot(nextSnapshot);
        setDraft(structuredClone(nextSnapshot.values));
        setSecrets(EMPTY_SECRETS);
        setSummary(null);
      })
      .catch((error) => {
        if (!active) return;
        setLoadError(error instanceof Error ? error.message : t(UNKNOWN_CAUSE));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    // Load TOTP QR code
    setTotpQR(null);
    setTotpQRError(null);
    setTotpQRLoading(true);
    authApi.getTotpQr()
      .then((data) => {
        if (!active) return;
            // TOTP not enabled — no QR to show
        if (!active) return;
        setTotpQR(data);
      })
      .catch((error) => {
        if (!active) return;
        setTotpQRError(error instanceof Error ? error.message : t(UNKNOWN_CAUSE));
      })
      .finally(() => {
        if (active) setTotpQRLoading(false);
      });

    return () => {
      active = false;
    };
  }, [visible]);

  // The list feeds the banner above the cards; fieldErrors puts the same
  // problem beside the field it belongs to (FR-UIDS-002 AC-7).
  const validation = useMemo(() => {
    const errors: string[] = [];
    const fieldErrors: Record<string, string> = {};
    if (!draft || !snapshot) return { errors, fieldErrors };

    const passwordRequested = Boolean(secrets.currentPassword || secrets.newPassword || secrets.confirmPassword);
    const allowedPowerShellBackends = new Set(
      snapshot.capabilities['pty.windowsPowerShellBackend']?.options ?? ['inherit', 'conpty', 'winpty'],
    );
    const winptyUnavailable = !allowedPowerShellBackends.has('winpty');

    if (passwordRequested) {
      if (!secrets.currentPassword || !secrets.newPassword || !secrets.confirmPassword) {
        errors.push(t('settings.password.allRequired'));
        if (!secrets.currentPassword) fieldErrors.currentPassword = t(PASSWORD_INCOMPLETE);
        if (!secrets.newPassword) fieldErrors.newPassword = t(PASSWORD_INCOMPLETE);
        if (!secrets.confirmPassword) fieldErrors.confirmPassword = t(PASSWORD_INCOMPLETE);
      }
      if (secrets.newPassword) {
        const passwordPolicy = validatePasswordPolicy(secrets.newPassword);
        if (!passwordPolicy.valid && passwordPolicy.message) {
          errors.push(passwordPolicy.message);
          fieldErrors.newPassword = passwordPolicy.message;
        }
      }
      if (secrets.newPassword !== secrets.confirmPassword) {
        errors.push(t(PASSWORD_MISMATCH));
        if (secrets.confirmPassword) fieldErrors.confirmPassword = t(PASSWORD_MISMATCH);
      }
    }

    const invalidOrigins = draft.security.cors.allowedOrigins.filter((origin) => !isValidOrigin(origin));
    for (const origin of invalidOrigins) {
      errors.push(t('settings.cors.invalidOrigin', { origin }));
    }
    if (invalidOrigins.length > 0) {
      fieldErrors.allowedOrigins = t('settings.cors.invalidOriginsField', { values: invalidOrigins.join(', ') });
    }

    const invalidExtensions = draft.fileManager.blockedExtensions.filter((ext) => !ext.startsWith('.'));
    for (const ext of invalidExtensions) {
      errors.push(t('settings.files.invalidExtension', { ext }));
    }
    if (invalidExtensions.length > 0) {
      fieldErrors.blockedExtensions = t('settings.files.invalidExtensionsField', { values: invalidExtensions.join(', ') });
    }

    const invalidPaths = draft.fileManager.blockedPaths.filter((item) => /\s/.test(item));
    for (const item of invalidPaths) {
      errors.push(t('settings.files.invalidPath', { item }));
    }
    if (invalidPaths.length > 0) {
      fieldErrors.blockedPaths = t('settings.files.invalidPathsField', { values: invalidPaths.map((item) => `"${item}"`).join(', ') });
    }

    if (winptyUnavailable && !draft.pty.useConpty) {
      errors.push(t(WINPTY_UNAVAILABLE));
      fieldErrors.useConpty = t(WINPTY_UNAVAILABLE);
    }

    errors.push(...validateWave6ResourceLimitDraft(draft, snapshot.capabilities));

    // FR-AITUI-019 AC-2
    const sessionSave = validateSessionSaveDraft(draft);
    if (sessionSave.interval) {
      errors.push(sessionSave.interval);
      fieldErrors.autoSaveInterval = sessionSave.interval;
    }
    if (sessionSave.retention) {
      errors.push(sessionSave.retention);
      fieldErrors.snapshotRetention = sessionSave.retention;
    }

    return { errors, fieldErrors };
  }, [draft, secrets, snapshot]);
  const validationErrors = validation.errors;
  const fieldErrors = validation.fieldErrors;

  const isDirty = useMemo(() => {
    if (!snapshot || !draft) return false;
    return JSON.stringify(snapshot.values) !== JSON.stringify(draft) || JSON.stringify(secrets) !== JSON.stringify(EMPTY_SECRETS);
  }, [draft, secrets, snapshot]);

  // 이슈 117. Names the relationship the two controls have, which the old checkbox
  // plus select could not show: this one is the default every shell inherits.
  const terminalBackendHint = t('settings.pty.terminalBackendHint');

  const powerShellBackendHint = useMemo(() => {
    if (!draft || !snapshot) return '';
    const capabilityReason = snapshot.capabilities['pty.windowsPowerShellBackend']?.reason;
    const allowsWinpty = (snapshot.capabilities['pty.windowsPowerShellBackend']?.options ?? ['inherit', 'conpty', 'winpty']).includes('winpty');
    const baseHint = draft.pty.windowsPowerShellBackend === 'inherit'
      ? (!draft.pty.useConpty && !allowsWinpty
          ? t(WINPTY_UNAVAILABLE)
          : t('settings.pty.powerShellInheritHint', { backend: draft.pty.useConpty ? 'conpty' : 'winpty' }))
      : (!draft.pty.useConpty && !allowsWinpty
          ? t(WINPTY_UNAVAILABLE)
          : t('settings.pty.powerShellOverrideHint', { backend: draft.pty.windowsPowerShellBackend }));
    return capabilityReason ? `${baseHint} ${capabilityReason}` : baseHint;
  }, [draft, snapshot]);

  if (!visible) return null;

  const updateDraft = (mutator: (current: EditableSettingsValues) => void) => {
    setDraft((current) => {
      if (!current) return current;
      const next = structuredClone(current);
      mutator(next);
      return next;
    });
    setSummary(null);
  };

  const updateSecrets = (mutator: (current: SecretDraft) => SecretDraft) => {
    setSecrets(mutator);
    setSummary(null);
  };

  const requestBack = () => {
    if (isDirty) {
      setShowDiscardConfirm(true);
      return;
    }
    onBack();
  };

  const save = async () => {
    if (!snapshot || !draft || validationErrors.length > 0) return;

    const patch = buildSettingsPatch(snapshot.values, draft, secrets, snapshot.capabilities);
    if (Object.keys(patch).length === 0) return;

    setSaving(true);
    setSaveError(null);
    setSummary(null);
    try {
      const response = await settingsApi.patchSettings(patch);
      setSnapshot(response);
      setDraft(structuredClone(response.values));
      setSecrets(EMPTY_SECRETS);
      setSummary(response.applySummary);
      await reloadRuntimeConfig();

      const shouldRefreshQr = response.changedKeys.some((key) =>
        key === 'twoFactor.enabled' || key === 'twoFactor.issuer' || key === 'twoFactor.accountName',
      );
      if (shouldRefreshQr) {
        if (!response.values.twoFactor.enabled) {
          setTotpQR(null);
          setTotpQRError(null);
          setTotpQRLoading(false);
        } else {
          await loadTotpQr(() => isInteractiveRef.current);
        }
      }
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t(UNKNOWN_CAUSE));
      try {
        const nextSnapshot = await settingsApi.getSettings();
        setSnapshot(nextSnapshot);
        setDraft((current) => {
          if (!current) {
            return structuredClone(nextSnapshot.values);
          }
          const nextDraft = structuredClone(current);
          const allowedPowerShellBackends = new Set(
            nextSnapshot.capabilities['pty.windowsPowerShellBackend']?.options ?? ['inherit', 'conpty', 'winpty'],
          );
          if (!allowedPowerShellBackends.has(nextDraft.pty.windowsPowerShellBackend)) {
            nextDraft.pty.windowsPowerShellBackend = nextSnapshot.values.pty.windowsPowerShellBackend;
          }
          if (!allowedPowerShellBackends.has('winpty') && !nextDraft.pty.useConpty) {
            nextDraft.pty.windowsPowerShellBackend = nextSnapshot.values.pty.windowsPowerShellBackend;
            nextDraft.pty.useConpty = nextSnapshot.values.pty.useConpty;
          }
          return nextDraft;
        });
      } catch {
        // Keep the existing draft if capability refresh fails.
      }
    } finally {
      setSaving(false);
    }
  };

  // @req FR-UIDS-027 AC-1 AC-3: the cards this page draws, in grid order, with the labels they show.
  const searchEntries: SettingsSearchEntry[] = [];
  if (snapshot && draft) {
    const staticIds: SettingsSearchCardId[] = [
      'language', 'theme', 'auth', 'twoFactor', 'passkey', 'remoteAccess', 'cors', 'pty', 'sessionFiles', 'sessionSave',
      'grid', 'usage', 'redraw', 'mobileScroll', 'messenger', 'decision',
    ];
    if (snapshot.capabilities['memory.enabled']?.available && draft.memory) staticIds.push('memory');
    if (snapshot.capabilities['sessionBoard.enabled']?.available && draft.sessionBoard) staticIds.push('sessionBoard');
    if (snapshot.capabilities['diagnostics.inputLatencyLog']?.available && draft.diagnostics) staticIds.push('diagnostics');
    searchEntries.push(...staticIds.map((id) => settingsSearchEntry(id, t)));
    for (const group of WAVE6_RESOURCE_LIMIT_GROUPS) {
      const labels = group.fields.filter((field) => snapshot.capabilities[field.key]?.available).map((field) => t(field.labelKey));
      if (labels.length > 0) searchEntries.push({ id: group.titleKey, title: t(group.titleKey), labels });
    }
    searchEntries.sort((a, b) => settingsCardOrder(a.id) - settingsCardOrder(b.id));
  }
  const shownCardIds = new Set(filterSettingsCards(searchEntries, searchQuery));
  const shownEntries = searchEntries.filter((entry) => shownCardIds.has(entry.id));
  // @req FR-UIDS-027 AC-3
  const jumpToCard = (id: string) => {
    scrollRef.current?.querySelector(`[data-settings-card="${id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const heading = (
    <div className="settings-toolbar-heading">
      <h2>{t('settings.page.title')}</h2>
      <p>{t('settings.page.description')}</p>
      <p className="settings-version">{t('settings.page.version', { version: APP_VERSION })}</p>
    </div>
  );

  return (
    <section className={isMobile ? 'settings-page settings-page-mobile' : 'settings-page'}>
      {/* @req FR-ARCH-007 AC-3: on a phone the fixed bar holds only the buttons. */}
      <div className="settings-toolbar">
        {!isMobile && heading}
        <div className="settings-toolbar-actions">
          <Button variant="secondary" onClick={requestBack}>{t('common.close')}</Button>
          <Button variant="primary" icon="save" data-testid="settings-save-button" onClick={save} disabled={!isDirty || saving || loading || validationErrors.length > 0}>
            {saving ? t('settings.page.saving') : t('settings.page.save')}
          </Button>
        </div>
      </div>

      {loading && (
        <div className="settings-state-card" role="status">
          <Spinner />
          {t('settings.page.loading')}
        </div>
      )}
      {loadError && (
        <div className="settings-state-card settings-error-card" role="alert">
          <Icon name="alert" />
          <span>{t('settings.page.loadFailed', { error: loadError })}</span>
        </div>
      )}

      {!loading && !loadError && snapshot && draft && (
        <div className="settings-scroll" ref={scrollRef}>
          {isMobile && heading}
          {/* @req FR-UIDS-027 AC-1 AC-3: the search, and on a phone a chip per shown card under it. */}
          <div className="settings-search-bar">
            <TextInput
              type="search"
              id="settings-search"
              data-testid="settings-search"
              className="settings-search-input"
              aria-label={t('settings.search.label')}
              placeholder={t('settings.search.placeholder')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
            {isMobile && shownEntries.length > 0 && (
              <nav className="settings-jump-row" aria-label={t('settings.search.jumpTo')}>
                {shownEntries.map((entry) => (
                  <button key={entry.id} type="button" className="settings-jump-chip" onClick={() => jumpToCard(entry.id)}>
                    {entry.title}
                  </button>
                ))}
              </nav>
            )}
          </div>
          {/* @req FR-UIDS-027 AC-2 */}
          {shownEntries.length === 0 && searchQuery.trim() !== '' && (
            <p className="settings-search-empty" role="status" data-testid="settings-search-empty">{t('settings.search.empty')}</p>
          )}
          {saveError && (
            <div className="settings-banner settings-banner-error" role="alert">
              <Icon name="alert" />
              <div className="settings-banner-body">{t('settings.page.saveFailed', { error: saveError })}</div>
            </div>
          )}
          {validationErrors.length > 0 && (
            <div className="settings-banner settings-banner-error">
              <Icon name="alert" />
              <div className="settings-banner-body">
                <strong>{t('settings.page.fixBeforeSave')}</strong>
                {validationErrors.map((error) => <div key={error}>{error}</div>)}
              </div>
            </div>
          )}
          {summary && (
            <div className="settings-banner settings-banner-success" role="status">
              <Icon name="check-circle" />
              <div className="settings-banner-body">
                {t('settings.page.saved', { immediate: summary.immediate.length, newLogins: summary.new_logins.length, newSessions: summary.new_sessions.length })}
              </div>
            </div>
          )}
          {summary?.warnings.length ? (
            <div className="settings-banner settings-banner-warning">
              <Icon name="alert" />
              <div className="settings-banner-body">
                {summary.warnings.map((warning) => <div key={warning}>{warning}</div>)}
              </div>
            </div>
          ) : null}

          <SettingsCardFilter.Provider value={shownCardIds}>
          <div className="settings-grid">
            {/* FR-I18N-006: per-browser language choice, applied by reloading so the catalog loads before render. */}
            <Card cardId="language" order={settingsCardOrder('language')} title={t('settings.language.title')} icon="settings" description={t('settings.language.description')}>
              <SettingField htmlFor="settings-language" label={t('settings.language.label')} local help={t('settings.language.help')}>
                <Select
                  id="settings-language"
                  data-testid="settings-language-select"
                  value={readLanguagePreference() ?? 'auto'}
                  onChange={(e) => {
                    writeLanguagePreference(e.target.value);
                    window.location.reload();
                  }}
                >
                  <option value="auto">{t('settings.language.auto')}</option>
                  {Object.entries(availableLanguages()).map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                </Select>
              </SettingField>
            </Card>
            {/* @req FR-UIDS-020 AC-1 AC-5 */}
            <Card cardId="theme" order={settingsCardOrder('theme')} title={t('settings.theme.title')} icon="settings" description={t('settings.theme.description')}>
              <SettingField htmlFor="settings-theme" label={t('settings.theme.label')} local help={t('settings.theme.help')}>
                <Select
                  id="settings-theme"
                  data-testid="settings-theme-select"
                  value={themeChoice}
                  onChange={(e) => chooseTheme(e.target.value)}
                >
                  <option value="dark">{t('settings.theme.dark')}</option>
                  <option value="light">{t('settings.theme.light')}</option>
                  <option value="system">{t('settings.theme.system')}</option>
                </Select>
              </SettingField>
              {/* @req FR-UIDS-016 AC-9 */}
              <SettingField htmlFor="settings-folded-sidebar" label={t('settings.workspaceSidebar.label')} local help={t('settings.workspaceSidebar.help')}>
                <Select
                  id="settings-folded-sidebar"
                  data-testid="settings-folded-sidebar-select"
                  value={foldedStyle}
                  onChange={(e) => workspaceSidebarFoldedStyleStore.setFoldedStyle(e.target.value === 'names' ? 'names' : 'initial')}
                >
                  <option value="initial">{t('settings.workspaceSidebar.initial')}</option>
                  <option value="names">{t('settings.workspaceSidebar.names')}</option>
                </Select>
              </SettingField>
            </Card>
            <Card cardId="auth" order={settingsCardOrder('auth')} title={t('settings.auth.title')} icon="lock">
              <SettingField htmlFor="settings-auth-duration" label={t('settings.auth.duration')} scope={scope(snapshot, 'auth.durationMs')} help={t('settings.auth.durationHelp')}>
                <NumberInput id="settings-auth-duration" unit="ms" value={draft.auth.durationMs} onChange={(e) => updateDraft((next) => { next.auth.durationMs = Number(e.target.value || draft.auth.durationMs); })} />
              </SettingField>
              <SettingField htmlFor="settings-auth-refresh-grace" label={t('settings.auth.refreshGrace')} scope={scope(snapshot, 'auth.refreshGraceSeconds')} help={t('settings.auth.refreshGraceHelp')}>
                <NumberInput id="settings-auth-refresh-grace" data-testid="settings-auth-refresh-grace" unit="s" min={0} max={3600} step={1} value={draft.auth.refreshGraceSeconds} onChange={(e) => updateDraft((next) => { next.auth.refreshGraceSeconds = Number(e.target.value === '' ? draft.auth.refreshGraceSeconds : e.target.value); })} />
              </SettingField>
              <SettingField
                htmlFor="settings-auth-current-password"
                label={t('settings.auth.currentPassword')}
                scope={scope(snapshot, 'auth.password')}
                help={`${t('settings.auth.currentPasswordHelp')} ${snapshot.secretState.authPasswordConfigured ? t('settings.auth.passwordConfigured') : t('settings.auth.passwordNotConfigured')}`}
                error={fieldErrors.currentPassword}
              >
                <TextInput id="settings-auth-current-password" type="password" aria-invalid={fieldErrors.currentPassword ? true : undefined} value={secrets.currentPassword} onChange={(e) => updateSecrets((current) => ({ ...current, currentPassword: e.target.value }))} />
              </SettingField>
              <SettingField htmlFor="settings-auth-new-password" label={t('settings.auth.newPassword')} scope={scope(snapshot, 'auth.password')} error={fieldErrors.newPassword}>
                <TextInput id="settings-auth-new-password" type="password" aria-invalid={fieldErrors.newPassword ? true : undefined} value={secrets.newPassword} onChange={(e) => updateSecrets((current) => ({ ...current, newPassword: e.target.value }))} />
              </SettingField>
              <SettingField htmlFor="settings-auth-confirm-password" label={t('settings.auth.confirmPassword')} scope={scope(snapshot, 'auth.password')} error={fieldErrors.confirmPassword}>
                <TextInput id="settings-auth-confirm-password" type="password" aria-invalid={fieldErrors.confirmPassword ? true : undefined} value={secrets.confirmPassword} onChange={(e) => updateSecrets((current) => ({ ...current, confirmPassword: e.target.value }))} />
              </SettingField>
              <CheckField
                testId="auth-localhost-no-auth"
                label={t('settings.localhostNoAuth.label')}
                scope={scope(snapshot, 'auth.localhostNoAuth')}
                help={t('settings.localhostNoAuth.help')}
                checked={draft.auth.localhostNoAuth}
                onChange={(checked) => updateDraft((next) => { next.auth.localhostNoAuth = checked; })}
              />
            </Card>

            <Card cardId="twoFactor" order={settingsCardOrder('twoFactor')} title={t('settings.twoFactor.title')} icon="check-circle" description={t('settings.twoFactor.description')}>
              <CheckField
                testId="twofactor-enabled"
                label={t('settings.twoFactor.enabled')}
                scope={scope(snapshot, 'twoFactor.enabled')}
                help={t('settings.twoFactor.enabledHelp')}
                checked={draft.twoFactor.enabled}
                onChange={(checked) => updateDraft((next) => { next.twoFactor.enabled = checked; })}
              />
              <CheckField
                label={t('settings.twoFactor.externalOnly')}
                scope={scope(snapshot, 'twoFactor.externalOnly')}
                help={t('settings.twoFactor.externalOnlyHelp')}
                checked={draft.twoFactor.externalOnly}
                onChange={(checked) => updateDraft((next) => { next.twoFactor.externalOnly = checked; })}
              />
              <SettingField htmlFor="settings-twofactor-issuer" label={t('settings.twoFactor.issuer')} scope={scope(snapshot, 'twoFactor.issuer')} help={t('settings.twoFactor.issuerHelp')}>
                <TextInput id="settings-twofactor-issuer" data-testid="twofactor-issuer" value={draft.twoFactor.issuer} onChange={(e) => updateDraft((next) => { next.twoFactor.issuer = e.target.value; })} />
              </SettingField>
              <SettingField htmlFor="settings-twofactor-account-name" label={t('settings.twoFactor.accountName')} scope={scope(snapshot, 'twoFactor.accountName')} help={t('settings.twoFactor.accountNameHelp')}>
                <TextInput id="settings-twofactor-account-name" data-testid="twofactor-account-name" value={draft.twoFactor.accountName} onChange={(e) => updateDraft((next) => { next.twoFactor.accountName = e.target.value; })} />
              </SettingField>

              <SettingField label={t('settings.twoFactor.qr')} help={t('settings.twoFactor.qrHelp')}>
                <div className="settings-qr">
                  {totpQRLoading && (
                    <span className="settings-qr-status" role="status"><Spinner />{t('settings.twoFactor.qrLoading')}</span>
                  )}
                  {totpQRError && (
                    <span className="settings-qr-status settings-qr-error" role="alert">
                      <Icon name="alert" size={14} />
                      {t('settings.twoFactor.qrFailed', { error: totpQRError })}
                    </span>
                  )}
                  {totpQR && totpQR.registered && totpQR.dataUrl && (
                    <div data-testid="totp-qr-section" className="settings-qr-section">
                      <img
                        data-testid="totp-qr-image"
                        className="settings-qr-image"
                        src={totpQR.dataUrl}
                        alt={t('settings.twoFactor.qrAlt')}
                      />
                      <span data-testid="totp-qr-uri" className="settings-qr-uri">
                        {totpQR.uri}
                      </span>
                    </div>
                  )}
                  {totpQR && !totpQR.registered && (
                    <span data-testid="totp-qr-unregistered" className="settings-qr-status">{t('settings.twoFactor.qrUnregistered')}</span>
                  )}
                  {!totpQRLoading && !totpQR && !totpQRError && (
                    <span data-testid="totp-qr-disabled" className="settings-qr-status">{t('settings.twoFactor.qrDisabled')}</span>
                  )}
                </div>
              </SettingField>
            </Card>

            <PasskeyCard order={settingsCardOrder('passkey')} hidden={!shownCardIds.has('passkey')} />

            {/* @req FR-WG-001 AC-1 */}
            <RemoteAccessCard order={settingsCardOrder('remoteAccess')} hidden={!shownCardIds.has('remoteAccess')} />

            {/* @req FR-MSG-026 AC-5: the messenger settings, saved at once outside the page's Save button. */}
            <MessengerCard order={settingsCardOrder('messenger')} hidden={!shownCardIds.has('messenger')} />

            {/* @req SEC-DEC-004 AC-8: kept in this browser and applied at once, outside the page's Save button. */}
            <Card cardId="decision" order={settingsCardOrder('decision')} title={t('settings.decision.title')} icon="check-circle" description={t('settings.decision.description')}>
              {/* @req FR-DEC-021 AC-5 AC-7: docking is a desktop layout, so a phone is not offered it. */}
              {!isMobile && <DecisionDisplayFields />}
              <DecisionHtmlScriptsField />
              {/* @req IR-DEC-009 AC-4, IR-TGS-001 AC-1 */}
              <DecisionTelegramSettings />
            </Card>

            <Card cardId="cors" order={settingsCardOrder('cors')} title="CORS" icon="plug" description={t('settings.cors.description')}>
              <SettingField htmlFor="settings-cors-origins" label={t('settings.cors.allowedOrigins')} scope={scope(snapshot, 'security.cors.allowedOrigins')} help={t('settings.cors.allowedOriginsHelp')} error={fieldErrors.allowedOrigins}>
                <textarea id="settings-cors-origins" className="ui-input ui-input-mono settings-textarea" aria-invalid={fieldErrors.allowedOrigins ? true : undefined} value={draft.security.cors.allowedOrigins.join('\n')} onChange={(e) => updateDraft((next) => { next.security.cors.allowedOrigins = parseList(e.target.value); })} />
              </SettingField>
              <CheckField
                label={t('settings.cors.credentials')}
                scope={scope(snapshot, 'security.cors.credentials')}
                help={t('settings.cors.credentialsHelp')}
                checked={draft.security.cors.credentials}
                onChange={(checked) => updateDraft((next) => { next.security.cors.credentials = checked; })}
              />
              <SettingField htmlFor="settings-cors-max-age" label={t('settings.cors.maxAge')} scope={scope(snapshot, 'security.cors.maxAge')} help={t('settings.cors.maxAgeHelp')}>
                <NumberInput id="settings-cors-max-age" unit={t('settings.unit.seconds')} value={draft.security.cors.maxAge} onChange={(e) => updateDraft((next) => { next.security.cors.maxAge = Number(e.target.value || draft.security.cors.maxAge); })} />
              </SettingField>
            </Card>

            <Card cardId="pty" order={settingsCardOrder('pty')} title={t('settings.pty.title')} icon="terminal" description={t('settings.pty.description')}>
              <SettingField htmlFor="settings-pty-term-name" label={t('settings.pty.termName')} scope={scope(snapshot, 'pty.termName')} help={t('settings.pty.termNameHelp')}>
                <TextInput id="settings-pty-term-name" mono value={draft.pty.termName} onChange={(e) => updateDraft((next) => { next.pty.termName = e.target.value; })} />
              </SettingField>
              <SettingField htmlFor="settings-pty-default-cols" label={t('settings.pty.defaultCols')} scope={scope(snapshot, 'pty.defaultCols')}>
                <NumberInput id="settings-pty-default-cols" unit={t('settings.unit.columns')} value={draft.pty.defaultCols} onChange={(e) => updateDraft((next) => { next.pty.defaultCols = Number(e.target.value || draft.pty.defaultCols); })} />
              </SettingField>
              <SettingField htmlFor="settings-pty-default-rows" label={t('settings.pty.defaultRows')} scope={scope(snapshot, 'pty.defaultRows')}>
                <NumberInput id="settings-pty-default-rows" unit={t('settings.unit.rows')} value={draft.pty.defaultRows} onChange={(e) => updateDraft((next) => { next.pty.defaultRows = Number(e.target.value || draft.pty.defaultRows); })} />
              </SettingField>
              <SettingField htmlFor="settings-pty-shell" label={t('settings.pty.shell')} scope={scope(snapshot, 'pty.shell')} help={t('settings.pty.shellHelp')}>
                <Select id="settings-pty-shell" value={draft.pty.shell} onChange={(e) => updateDraft((next) => { next.pty.shell = e.target.value as EditableSettingsValues['pty']['shell']; })}>
                  {(snapshot.capabilities['pty.shell'].options ?? ['auto']).map((item) => <option key={item} value={item}>{item === 'auto' ? t('settings.shell.auto') : SHELL_OPTION_LABELS[item] ?? item}</option>)}
                </Select>
              </SettingField>
              {/* 이슈 117: a select in the SAME vocabulary as the PowerShell override
                  below, so the two read as parent and child. The stored value is
                  still the boolean node-pty expects, so nothing migrates. */}
              {snapshot.capabilities['pty.useConpty'].available && (
                <SettingField htmlFor="settings-pty-terminal-backend" label={t('settings.pty.terminalBackend')} scope={scope(snapshot, 'pty.useConpty')} help={terminalBackendHint} error={fieldErrors.useConpty}>
                  <Select
                    id="settings-pty-terminal-backend"
                    value={terminalBackendFromUseConpty(draft.pty.useConpty)}
                    onChange={(e) => updateDraft((next) => {
                      next.pty.useConpty = useConptyFromTerminalBackend(e.target.value, next.pty.useConpty);
                    })}
                  >
                    {TERMINAL_BACKEND_OPTIONS.map((item) => <option key={item} value={item}>{item}</option>)}
                  </Select>
                </SettingField>
              )}
              {snapshot.capabilities['pty.windowsPowerShellBackend']?.available && (
                <SettingField htmlFor="settings-pty-powershell-backend" label={t('settings.pty.powerShellBackend')} scope={scope(snapshot, 'pty.windowsPowerShellBackend')} help={powerShellBackendHint}>
                  <Select id="settings-pty-powershell-backend" value={draft.pty.windowsPowerShellBackend} onChange={(e) => updateDraft((next) => { next.pty.windowsPowerShellBackend = e.target.value as EditableSettingsValues['pty']['windowsPowerShellBackend']; })}>
                    {(snapshot.capabilities['pty.windowsPowerShellBackend'].options ?? ['inherit']).map((item) => <option key={item} value={item}>{item === 'inherit' ? t('settings.pty.inheritTerminalBackend') : POWERSHELL_BACKEND_LABELS[item] ?? item}</option>)}
                  </Select>
                </SettingField>
              )}
            </Card>

            <Card cardId="sessionFiles" order={settingsCardOrder('sessionFiles')} title={t('settings.sessionFiles.title')} icon="folder">
              {/* @req FR-MDE-035 AC-1: the policy switch reads before the numbers. fileManager.allowOutsideSessionFiles */}
              {snapshot.capabilities['fileManager.allowOutsideSessionFiles']?.available && (
                <CheckField
                  label={t('settings.sessionFiles.allowOutsideFiles')}
                  scope={scope(snapshot, 'fileManager.allowOutsideSessionFiles')}
                  help={t('settings.sessionFiles.allowOutsideFilesHelp')}
                  checked={draft.fileManager.allowOutsideSessionFiles === true}
                  testId="settings-files-allow-outside"
                  onChange={(checked) => updateDraft((next) => { next.fileManager.allowOutsideSessionFiles = checked; })}
                />
              )}
              <SettingField htmlFor="settings-session-idle-delay" label={t('settings.sessionFiles.idleDelay')} scope={scope(snapshot, 'session.idleDelayMs')} help={t('settings.sessionFiles.idleDelayHelp')}>
                <NumberInput id="settings-session-idle-delay" unit="ms" value={draft.session.idleDelayMs} onChange={(e) => updateDraft((next) => { next.session.idleDelayMs = Number(e.target.value || draft.session.idleDelayMs); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-max-file-size" label={t('settings.sessionFiles.maxFileSize')} scope={scope(snapshot, 'fileManager.maxFileSize')} help={t('settings.sessionFiles.maxFileSizeHelp')}>
                <NumberInput id="settings-files-max-file-size" unit={t('settings.unit.bytes').trim()} value={draft.fileManager.maxFileSize} onChange={(e) => updateDraft((next) => { next.fileManager.maxFileSize = Number(e.target.value || draft.fileManager.maxFileSize); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-max-entries" label={t('settings.sessionFiles.maxEntries')} scope={scope(snapshot, 'fileManager.maxDirectoryEntries')} help={t('settings.sessionFiles.maxEntriesHelp')}>
                <NumberInput id="settings-files-max-entries" unit={t('settings.unit.items')} value={draft.fileManager.maxDirectoryEntries} onChange={(e) => updateDraft((next) => { next.fileManager.maxDirectoryEntries = Number(e.target.value || draft.fileManager.maxDirectoryEntries); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-blocked-extensions" label={t('settings.sessionFiles.blockedExtensions')} scope={scope(snapshot, 'fileManager.blockedExtensions')} help={t('settings.sessionFiles.blockedExtensionsHelp')} error={fieldErrors.blockedExtensions}>
                <textarea id="settings-files-blocked-extensions" className="ui-input ui-input-mono settings-textarea" aria-invalid={fieldErrors.blockedExtensions ? true : undefined} value={draft.fileManager.blockedExtensions.join('\n')} onChange={(e) => updateDraft((next) => { next.fileManager.blockedExtensions = parseList(e.target.value); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-blocked-paths" label={t('settings.sessionFiles.blockedPaths')} scope={scope(snapshot, 'fileManager.blockedPaths')} help={t('settings.sessionFiles.blockedPathsHelp')} error={fieldErrors.blockedPaths}>
                <textarea id="settings-files-blocked-paths" className="ui-input ui-input-mono settings-textarea" aria-invalid={fieldErrors.blockedPaths ? true : undefined} value={draft.fileManager.blockedPaths.join('\n')} onChange={(e) => updateDraft((next) => { next.fileManager.blockedPaths = parseList(e.target.value); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-cwd-cache-ttl" label={t('settings.sessionFiles.cwdCacheTtl')} scope={scope(snapshot, 'fileManager.cwdCacheTtlMs')} help={t('settings.sessionFiles.cwdCacheTtlHelp')}>
                <NumberInput id="settings-files-cwd-cache-ttl" unit="ms" value={draft.fileManager.cwdCacheTtlMs} onChange={(e) => updateDraft((next) => { next.fileManager.cwdCacheTtlMs = Number(e.target.value || draft.fileManager.cwdCacheTtlMs); })} />
              </SettingField>
              {/* PERF-GIT-001 AC-11: git command time limits, applied to the next command. */}
              <SettingField htmlFor="settings-files-git-quick-timeout" label={t('settings.sessionFiles.gitQuickTimeout')} scope={scope(snapshot, 'fileManager.gitQuickTimeoutMs')} help={t('settings.sessionFiles.gitQuickTimeoutHelp')}>
                <NumberInput id="settings-files-git-quick-timeout" unit="ms" value={draft.fileManager.gitQuickTimeoutMs} onChange={(e) => updateDraft((next) => { next.fileManager.gitQuickTimeoutMs = Number(e.target.value || draft.fileManager.gitQuickTimeoutMs); })} />
              </SettingField>
              <SettingField htmlFor="settings-files-git-timeout" label={t('settings.sessionFiles.gitTimeout')} scope={scope(snapshot, 'fileManager.gitTimeoutMs')} help={t('settings.sessionFiles.gitTimeoutHelp')}>
                <NumberInput id="settings-files-git-timeout" unit="ms" value={draft.fileManager.gitTimeoutMs} onChange={(e) => updateDraft((next) => { next.fileManager.gitTimeoutMs = Number(e.target.value || draft.fileManager.gitTimeoutMs); })} />
              </SettingField>
            </Card>

            <Card cardId="sessionSave" order={settingsCardOrder('sessionSave')} title={t('settings.sessionSave.title')} icon="save">
              <CheckField
                label={t('settings.sessionSave.enabled')}
                scope={scope(snapshot, 'session.autoSave.enabled')}
                help={t('settings.sessionSave.enabledHelp')}
                checked={draft.session.autoSave.enabled}
                testId="settings-session-autosave-enabled"
                onChange={(checked) => updateDraft((next) => { next.session.autoSave.enabled = checked; })}
              />
              <SettingField htmlFor="settings-session-autosave-interval" label={t('settings.sessionSave.interval')} scope={scope(snapshot, 'session.autoSave.intervalMinutes')} help={t('settings.sessionSave.intervalHelp')} error={fieldErrors.autoSaveInterval}>
                <NumberInput
                  id="settings-session-autosave-interval"
                  unit={t('settings.unit.minutes')}
                  min={5}
                  max={1440}
                  aria-invalid={fieldErrors.autoSaveInterval ? true : undefined}
                  value={draft.session.autoSave.intervalMinutes}
                  onChange={(e) => updateDraft((next) => { next.session.autoSave.intervalMinutes = e.target.value === '' ? 0 : Number(e.target.value); })}
                />
              </SettingField>
              <SettingField htmlFor="settings-session-snapshot-retention" label={t('settings.sessionSave.retention')} scope={scope(snapshot, 'session.snapshotRetention')} help={t('settings.sessionSave.retentionHelp')} error={fieldErrors.snapshotRetention}>
                <NumberInput
                  id="settings-session-snapshot-retention"
                  unit={t('settings.unit.items')}
                  min={1}
                  max={100}
                  aria-invalid={fieldErrors.snapshotRetention ? true : undefined}
                  value={draft.session.snapshotRetention}
                  onChange={(e) => updateDraft((next) => { next.session.snapshotRetention = e.target.value === '' ? 0 : Number(e.target.value); })}
                />
              </SettingField>
              <div className="settings-field-row settings-session-autosave-last" data-testid="settings-session-autosave-last">
                <span className="ui-field-label">{t('settings.sessionSave.last')}</span>
                <span>{autoSaveLastText(autoSaveStatus)}</span>
              </div>
            </Card>

            {/* FR-MEM-023 AC-8: the agent memory switch, and why memory or its search cannot be used. */}
            {snapshot.capabilities['memory.enabled']?.available && draft.memory && (
              <Card cardId="memory" order={settingsCardOrder('memory')} title={t('settings.memory.title')} icon="bookmark" description={t('settings.memory.description')}>
                <CheckField
                  label={t('settings.memory.enabled')}
                  scope={scope(snapshot, 'memory.enabled')}
                  help={t('settings.memory.enabledHelp')}
                  checked={draft.memory.enabled}
                  testId="settings-memory-enabled"
                  onChange={(checked) => updateDraft((next) => { if (next.memory) next.memory.enabled = checked; })}
                />
                <MemoryProblemLine store={memorySearch} />
                {onOpenMemoryViewer && (
                  <div className="settings-field-row settings-memory-actions">
                    <Button size="md" data-testid="settings-memory-open" onClick={onOpenMemoryViewer}>{t('settings.memory.open')}</Button>
                    {memoryClient && <DeleteAllMemories client={memoryClient} workspaces={workspaces} />}
                  </div>
                )}
              </Card>
            )}

            {/* FR-SBOARD-024 AC-9: the session board switch. */}
            {snapshot.capabilities['sessionBoard.enabled']?.available && draft.sessionBoard && (
              <Card cardId="sessionBoard" order={settingsCardOrder('sessionBoard')} title={t('settings.sessionBoard.title')} icon="columns" description={t('settings.sessionBoard.description')}>
                <CheckField
                  label={t('settings.sessionBoard.enabled')}
                  scope={scope(snapshot, 'sessionBoard.enabled')}
                  help={t('settings.sessionBoard.enabledHelp')}
                  checked={draft.sessionBoard.enabled}
                  testId="settings-session-board-enabled"
                  onChange={(checked) => updateDraft((next) => { if (next.sessionBoard) next.sessionBoard.enabled = checked; })}
                />
              </Card>
            )}

            {/* OBS-BGSTAB-012 AC-8: the [InputLatency] log switch, off by default. */}
            {snapshot.capabilities['diagnostics.inputLatencyLog']?.available && draft.diagnostics && (
              <Card cardId="diagnostics" order={settingsCardOrder('diagnostics')} title={t('settings.diagnostics.title')} icon="info" description={t('settings.diagnostics.description')}>
                <CheckField
                  label={t('settings.diagnostics.inputLatencyLog')}
                  scope={scope(snapshot, 'diagnostics.inputLatencyLog')}
                  help={t('settings.diagnostics.inputLatencyLogHelp')}
                  checked={draft.diagnostics.inputLatencyLog}
                  testId="settings-diagnostics-input-latency-log"
                  onChange={(checked) => updateDraft((next) => { if (next.diagnostics) next.diagnostics.inputLatencyLog = checked; })}
                />
              </Card>
            )}

            {WAVE6_RESOURCE_LIMIT_GROUPS.map((group) => {
              const visibleFields = group.fields.filter((field) => snapshot.capabilities[field.key]?.available);
              if (visibleFields.length === 0) return null;

              return (
                <Card key={group.titleKey} cardId={group.titleKey} order={settingsCardOrder(group.titleKey)} title={t(group.titleKey)} icon="tools">
                  {visibleFields.map((field) => {
                    const capability = snapshot.capabilities[field.key];
                    const value = getResourceLimitValue(draft, field.key);
                    const constraints = capability.constraints;
                    const inputId = resourceLimitTestId(field.key);
                    const problems = validateWave6ResourceLimitField(field, value, capability);
                    const error = problems.length > 0 ? problems.join(' ') : undefined;

                    return (
                      <SettingField
                        key={field.key}
                        htmlFor={inputId}
                        label={t(field.labelKey)}
                        scope={scope(snapshot, field.key)}
                        help={formatConstraintHint(capability.reason, constraints)}
                        error={error}
                      >
                        {field.control === 'select' ? (
                          <Select
                            id={inputId}
                            data-testid={inputId}
                            value={String(value)}
                            onChange={(e) => updateDraft((next) => {
                              setResourceLimitValue(next, field.key, e.target.value);
                            })}
                          >
                            {(capability.options ?? []).map((item) => <option key={item} value={item}>{item}</option>)}
                          </Select>
                        ) : (
                          <NumberInput
                            id={inputId}
                            data-testid={inputId}
                            unit={resourceLimitUnitLabel(constraints?.unit) || undefined}
                            aria-invalid={error ? true : undefined}
                            min={constraints?.min}
                            max={constraints?.max}
                            step={constraints?.step ?? 1}
                            value={formatResourceLimitInput(value)}
                            onChange={(e) => updateDraft((next) => {
                              setResourceLimitValue(next, field.key, parseResourceLimitInput(e.target.value));
                            })}
                          />
                        )}
                      </SettingField>
                    );
                  })}
                </Card>
              );
            })}

            <Card cardId="grid" order={settingsCardOrder('grid')} title={t('settings.grid.title')} icon="grid" description={t('settings.grid.description')}>
              <SettingField htmlFor="settings-grid-auto-focus-ratio" label={t('settings.grid.autoFocusRatio')} local help={t('settings.grid.autoFocusRatioHelp')}>
                <NumberInput
                  id="settings-grid-auto-focus-ratio"
                  unit={t('settings.unit.times')}
                  min="1"
                  max="3"
                  step="0.1"
                  value={autoFocusRatio}
                  onChange={(e) => handleAutoFocusRatioChange(parseFloat(e.target.value) || AUTO_FOCUS_RATIO_DEFAULT)}
                />
              </SettingField>
              <SettingField htmlFor="settings-grid-focus-ratio" label={t('settings.grid.focusRatio')} local help={t('settings.grid.focusRatioHelp')}>
                <NumberInput
                  id="settings-grid-focus-ratio"
                  min="0.1"
                  max="0.9"
                  step="0.05"
                  value={focusRatio}
                  onChange={(e) => handleFocusRatioChange(parseFloat(e.target.value) || FOCUS_RATIO_DEFAULT)}
                />
              </SettingField>
            </Card>

            {/* FR-USAGE-007 AC-3: the same form the settings button in the workspace list opens. */}
            <Card cardId="usage" order={settingsCardOrder('usage')} title={t('usage.dialog.title')} icon="info" description={t('usage.settings.description')}>
              <UsageLimitsForm />
            </Card>

            <Card cardId="redraw" order={settingsCardOrder('redraw')} title={t('settings.redraw.title')} icon="refresh" description={t('settings.redraw.description')}>
              <CheckField
                label={t('settings.redraw.onWorkspaceSwitch')}
                local
                help={t('settings.redraw.onWorkspaceSwitchHelp')}
                checked={autoRedraw.onWorkspaceSwitch}
                onChange={(checked) => updateAutoRedraw({ onWorkspaceSwitch: checked })}
                testId="settings-redraw-workspace"
              />
              <CheckField
                label={t('settings.redraw.onTabSwitch')}
                local
                help={t('settings.redraw.onTabSwitchHelp')}
                checked={autoRedraw.onTabSwitch}
                onChange={(checked) => updateAutoRedraw({ onTabSwitch: checked })}
                testId="settings-redraw-tab"
              />
              <SettingField htmlFor="settings-redraw-delay" label={t('settings.redraw.delay')} local help={t('settings.redraw.delayHelp')}>
                <NumberInput
                  id="settings-redraw-delay"
                  unit={t('settings.unit.seconds')}
                  min="0"
                  max="5"
                  step="0.1"
                  value={autoRedraw.delayMs / 1000}
                  onChange={(e) => {
                    const seconds = parseFloat(e.target.value);
                    if (Number.isFinite(seconds)) updateAutoRedraw({ delayMs: seconds * 1000 });
                  }}
                />
              </SettingField>
            </Card>

            <Card cardId="mobileScroll" order={settingsCardOrder('mobileScroll')} title={t('settings.mobileScroll.title')} icon="settings" description={t('settings.mobileScroll.description')}>
              <SettingField htmlFor="settings-mobile-scroll-speed" label={t('settings.mobileScroll.speed')} local help={t('settings.mobileScroll.speedHelp')}>
                <Select
                  id="settings-mobile-scroll-speed"
                  data-testid="settings-mobile-scroll-speed"
                  value={String(mobileScrollSpeed)}
                  onChange={(e) => updateMobileScrollSpeed(Number(e.target.value))}
                >
                  {MOBILE_SCROLL_SPEED_OPTIONS.map((speed) => (
                    <option key={speed} value={String(speed)}>
                      {speed === MOBILE_SCROLL_SPEED_DEFAULT
                        ? t('settings.mobileScroll.optionDefault', { speed })
                        : t('settings.mobileScroll.option', { speed })}
                    </option>
                  ))}
                </Select>
              </SettingField>
              <SettingField htmlFor="settings-mobile-tab-label" label={t('settings.mobileScroll.tabLabel')} local help={t('settings.mobileScroll.tabLabelHelp')}>
                <Select
                  id="settings-mobile-tab-label"
                  data-testid="settings-mobile-tab-label"
                  value={tabLabelMode}
                  onChange={(e) => mobileTabLabelStore.setMode(e.target.value === 'title' ? 'title' : 'folder')}
                >
                  <option value="title">{t('settings.mobileScroll.tabLabelTitle')}</option>
                  <option value="folder">{t('settings.mobileScroll.tabLabelFolder')}</option>
                </Select>
              </SettingField>
            </Card>
          </div>
          </SettingsCardFilter.Provider>

          <section className="settings-info-card">
            <div className="settings-card-header">
              <span className="settings-card-icon"><Icon name="info" size={18} /></span>
              <div className="settings-card-heading">
                <h3>{t('settings.readOnly.title')}</h3>
                <p>{t('settings.readOnly.description')}</p>
              </div>
            </div>
            <div className="settings-chip-list">
              {snapshot.excludedSections.map((item) => <Chip key={item} className="settings-chip">{item}</Chip>)}
            </div>
          </section>
        </div>
      )}

      {showDiscardConfirm && (
        <ConfirmModal
          title={t('settings.discard.title')}
          message={t('settings.discard.message')}
          confirmLabel={t('settings.discard.confirm')}
          cancelLabel={t('settings.discard.cancel')}
          destructive
          onConfirm={() => {
            setShowDiscardConfirm(false);
            onBack();
          }}
          onCancel={() => setShowDiscardConfirm(false)}
        />
      )}
    </section>
  );
}

function Card({
  cardId,
  title,
  icon,
  description,
  order,
  children,
}: {
  /** FR-UIDS-027: the search index id; a card the search leaves out is hidden, not unmounted. */
  cardId: string;
  title: string;
  icon: IconName;
  description?: string;
  /** FR-UIDS-021 AC-8: the grid slot from settingsCardLayout. */
  order?: number;
  children: ReactNode;
}) {
  const shown = useContext(SettingsCardFilter);
  return (
    <section className="settings-card" data-settings-card={cardId} hidden={shown ? !shown.has(cardId) : undefined} style={order === undefined ? undefined : { order }}>
      <div className="settings-card-header">
        <span className="settings-card-icon"><Icon name={icon} size={18} /></span>
        <div className="settings-card-heading">
          <h3>{title}</h3>
          {description && <p>{description}</p>}
        </div>
      </div>
      <div className="settings-card-body">{children}</div>
    </section>
  );
}

/** A form row: label and apply-scope chip above, the input, then error and help (FR-UIDS-002 AC-7). */
function SettingField({
  label,
  htmlFor,
  scope,
  local,
  help,
  error,
  children,
}: {
  label: string;
  htmlFor?: string;
  scope?: FieldApplyScope;
  local?: boolean;
  help?: ReactNode;
  error?: string;
  children: ReactNode;
}) {
  return (
    <Field
      className="settings-field-row"
      htmlFor={htmlFor}
      label={(
        <>
          {label}
          {scope && <>{' '}<ScopeChip scope={scope} /></>}
          {local && <>{' '}<Chip className="settings-local-badge">{t('settings.field.localOnly')}</Chip></>}
        </>
      )}
      help={help}
      error={error}
    >
      {children}
    </Field>
  );
}

/**
 * An on/off setting. The page saves on demand, so the control is a checkbox,
 * not a switch, and the checkbox's own words are its label.
 */
function CheckField({
  label,
  scope,
  local,
  help,
  error,
  checked,
  onChange,
  testId,
}: {
  label: string;
  scope?: FieldApplyScope;
  /** Kept in this browser only (localStorage), not on the server. */
  local?: boolean;
  help?: ReactNode;
  error?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  testId?: string;
}) {
  return (
    <Field
      className="settings-field-row settings-check-row"
      label={(
        <>
          <Checkbox data-testid={testId} checked={checked} onChange={(e) => onChange(e.target.checked)}>{label}</Checkbox>
          {scope && <>{' '}<ScopeChip scope={scope} /></>}
          {local && <>{' '}<Chip className="settings-local-badge">{t('settings.field.localOnly')}</Chip></>}
        </>
      )}
      help={help}
      error={error}
    >
      {null}
    </Field>
  );
}

// @req FR-DEC-021 AC-7
/**
 * How decision requests appear, docked or as windows, and where the docked list opens a request. The same state the
 * dock and float buttons of the title bars change, kept in this browser and applied at once.
 */
function DecisionDisplayFields() {
  const dock = useDecisionDockState();
  return (
    <>
      <SettingField htmlFor="settings-decision-display" label={t('settings.decision.display')} local help={t('settings.decision.displayHelp')}>
        <Select
          id="settings-decision-display"
          data-testid="settings-decision-display"
          value={dock.docked ? 'docked' : 'window'}
          onChange={(e) => {
            if (e.target.value === 'docked') decisionDockStore.dockList();
            else decisionDockStore.float();
          }}
        >
          <option value="docked">{t('settings.decision.displayDocked')}</option>
          <option value="window">{t('settings.decision.displayWindow')}</option>
        </Select>
      </SettingField>
      <SettingField htmlFor="settings-decision-open-in" label={t('settings.decision.openIn')} local help={t('settings.decision.openInHelp')}>
        <Select
          id="settings-decision-open-in"
          data-testid="settings-decision-open-in"
          value={dock.openIn}
          disabled={!dock.docked}
          onChange={(e) => decisionDockStore.setOpenIn(e.target.value === 'window' ? 'window' : 'dock')}
        >
          <option value="dock">{t('settings.decision.openInDock')}</option>
          <option value="window">{t('settings.decision.openInWindow')}</option>
        </Select>
      </SettingField>
    </>
  );
}

// @req SEC-DEC-004 AC-8
/** Running scripts in decision HTML backgrounds: the stored Always allow; off, or unreadable, asks each time. */
function DecisionHtmlScriptsField() {
  const [on, setOn] = useDecisionStoredFlag(decisionHtmlScriptsAlways);
  return (
    <CheckField
      label={t('settings.decision.htmlScripts')}
      local
      help={t('settings.decision.htmlScriptsHelp')}
      checked={on}
      onChange={setOn}
      testId="settings-decision-html-scripts"
    />
  );
}

const SCOPE_CHIPS: Record<FieldApplyScope, { tone: ChipTone; textKey: MessageKey }> = {
  immediate: { tone: 'ok', textKey: 'settings.scope.immediate' },
  new_logins: { tone: 'warn', textKey: 'settings.scope.newLogins' },
  new_sessions: { tone: 'accent', textKey: 'settings.scope.newSessions' },
};

function ScopeChip({ scope }: { scope: FieldApplyScope }) {
  const chip = SCOPE_CHIPS[scope] ?? SCOPE_CHIPS.new_sessions;
  return <Chip tone={chip.tone} className={`settings-scope-badge scope-${scope}`}>{t(chip.textKey)}</Chip>;
}

function scope(snapshot: SettingsSnapshot, key: EditableSettingsKey): FieldApplyScope {
  return snapshot.capabilities[key]?.applyScope ?? 'immediate';
}

function formatConstraintHint(
  reason: string | undefined,
  constraints: FieldCapability['constraints'],
): string | undefined {
  const unit = resourceLimitUnitLabel(constraints?.unit);
  const range = constraints?.min !== undefined && constraints.max !== undefined
    ? t('settings.field.allowedRange', { min: constraints.min, max: constraints.max, unit })
    : undefined;
  const parts = [range, reason].filter((part): part is string => Boolean(part));
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

function parseList(value: string): string[] {
  return value.split(/\r?\n|,/).map((entry) => entry.trim()).filter(Boolean);
}

function isValidOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.origin === value && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}

/** FR-MEM-023 AC-8: one line when memory, or only its search index, cannot be used; nothing otherwise. */
function MemoryProblemLine({ store }: { store: MemorySearchStore }) {
  // Its own subscriber, so a state change draws this line and not the page.
  const status = useMemorySearchView(store).received?.status ?? null;
  if (status === null || (status.state !== 'unavailable' && status.state !== 'failed')) return null;
  const reason = status.reason ?? t(UNKNOWN_CAUSE);
  return (
    <p className="settings-memory-status" role="status" data-testid="settings-memory-status">
      {status.state === 'unavailable' ? t('settings.memory.unavailable', { reason }) : t('settings.memory.searchFailed', { reason })}
    </p>
  );
}

/** FR-AITUI-019 AC-4: when the last auto save ran and how it went. */
function autoSaveLastText(status: SnapshotStatus['autoSave'] | null): string {
  if (!status?.lastAt) return t('settings.sessionSave.lastNone');
  const time = `${dayLabelOf(new Date(status.lastAt))} ${timeLabelOf(status.lastAt)}`;
  return status.lastResult === 'failed' ? t('settings.sessionSave.lastFailed', { time }) : t('settings.sessionSave.lastSaved', { time });
}
