import type { MessageKey } from '../../i18n/i18n.ts';

// @req FR-UIDS-027 AC-1
// The settings search reads the same label keys the cards render, not the page text, so a help
// line or a value never matches and a renamed label is still found. The resource-limit cards are
// built from WAVE6_RESOURCE_LIMIT_GROUPS where the page draws them.

export interface SettingsSearchEntry {
  id: string;
  title: string;
  labels: readonly string[];
}

interface CardSearchKeys {
  /** A message key, or the literal title for a card whose title is not translated. */
  title: MessageKey | { text: string };
  labels: readonly MessageKey[];
}

export const SETTINGS_CARD_SEARCH_KEYS = {
  language: { title: 'settings.language.title', labels: ['settings.language.label'] },
  theme: { title: 'settings.theme.title', labels: ['settings.theme.label', 'settings.workspaceSidebar.label'] },
  auth: {
    title: 'settings.auth.title',
    labels: [
      'settings.auth.duration', 'settings.auth.refreshGrace', 'settings.auth.currentPassword',
      'settings.auth.newPassword', 'settings.auth.confirmPassword', 'settings.localhostNoAuth.label',
    ],
  },
  twoFactor: {
    title: 'settings.twoFactor.title',
    labels: [
      'settings.twoFactor.enabled', 'settings.twoFactor.externalOnly', 'settings.twoFactor.issuer',
      'settings.twoFactor.accountName', 'settings.twoFactor.qr',
    ],
  },
  passkey: { title: 'settings.passkey.title', labels: ['settings.passkey.name', 'settings.passkey.only'] },
  // @req FR-WG-001 AC-1
  remoteAccess: {
    title: 'settings.remoteAccess.title',
    labels: [
      'settings.remoteAccess.enabled', 'settings.remoteAccess.port', 'settings.remoteAccess.endpoint',
      'settings.remoteAccess.tunnelOnly', 'settings.remoteAccess.devices', 'settings.remoteAccess.deviceName',
    ],
  },
  cors: {
    title: { text: 'CORS' },
    labels: ['settings.cors.allowedOrigins', 'settings.cors.credentials', 'settings.cors.maxAge'],
  },
  pty: {
    title: 'settings.pty.title',
    labels: [
      'settings.pty.termName', 'settings.pty.defaultCols', 'settings.pty.defaultRows', 'settings.pty.shell',
      'settings.pty.terminalBackend', 'settings.pty.powerShellBackend',
    ],
  },
  sessionFiles: {
    title: 'settings.sessionFiles.title',
    labels: [
      'settings.sessionFiles.allowOutsideFiles',
      'settings.sessionFiles.idleDelay', 'settings.sessionFiles.maxFileSize', 'settings.sessionFiles.maxEntries',
      'settings.sessionFiles.blockedExtensions', 'settings.sessionFiles.blockedPaths', 'settings.sessionFiles.cwdCacheTtl',
      'settings.sessionFiles.gitQuickTimeout', 'settings.sessionFiles.gitTimeout',
    ],
  },
  sessionSave: {
    title: 'settings.sessionSave.title',
    labels: ['settings.sessionSave.enabled', 'settings.sessionSave.interval', 'settings.sessionSave.retention', 'settings.sessionSave.last'],
  },
  memory: { title: 'settings.memory.title', labels: ['settings.memory.enabled'] },
  sessionBoard: { title: 'settings.sessionBoard.title', labels: ['settings.sessionBoard.enabled'] },
  diagnostics: { title: 'settings.diagnostics.title', labels: ['settings.diagnostics.inputLatencyLog'] },
  grid: { title: 'settings.grid.title', labels: ['settings.grid.autoFocusRatio', 'settings.grid.focusRatio'] },
  usage: {
    title: 'usage.dialog.title',
    labels: [
      'usage.form.showInSidebar', 'usage.form.refreshSeconds', 'usage.form.claudeCollection', 'usage.form.claudeCompactHook',
      'usage.form.threshold',
      'usage.channel.googleChat', 'usage.channel.telegram', 'usage.channel.webhookUrl', 'usage.channel.botToken',
      'usage.channel.chatId',
    ],
  },
  redraw: {
    title: 'settings.redraw.title',
    labels: ['settings.redraw.onWorkspaceSwitch', 'settings.redraw.onTabSwitch', 'settings.redraw.delay'],
  },
  mobileScroll: { title: 'settings.mobileScroll.title', labels: ['settings.mobileScroll.speed', 'settings.mobileScroll.tabLabel'] },
  // @req FR-MSG-026 AC-5
  // @req FR-MSG-029 AC-8 AC-10 FR-MSG-030 AC-1
  // @req FR-MSG-038 AC-6
  messenger: {
    title: 'settings.messenger.title',
    labels: [
      'settings.messenger.moveSuggestion', 'settings.messenger.storageLimit', 'settings.messenger.maxFile',
      'settings.messenger.filesDir', 'settings.messenger.logsDir', 'settings.messenger.agentDownloadDir',
    ],
  },
  // @req SEC-DEC-004 AC-8
  // @req FR-DEC-021 AC-7
  // @req IR-DEC-009 AC-4
  // @req IR-TGS-001 AC-2
  decision: { title: 'settings.decision.title', labels: ['settings.decision.htmlScripts', 'settings.decision.display', 'settings.decision.openIn', 'settings.decision.telegram.switch', 'settings.decision.telegramSession.switch', 'settings.decision.telegramSession.receiveFiles', 'settings.decision.telegramSession.sendFiles'] },
} as const satisfies Record<string, CardSearchKeys>;

export type SettingsSearchCardId = keyof typeof SETTINGS_CARD_SEARCH_KEYS;

/** Resolves a static card's keys through the caller's translate function (never at module load). */
export function settingsSearchEntry(
  id: SettingsSearchCardId,
  translate: (key: MessageKey) => string,
): SettingsSearchEntry {
  const keys: CardSearchKeys = SETTINGS_CARD_SEARCH_KEYS[id];
  const title = typeof keys.title === 'string' ? translate(keys.title) : keys.title.text;
  return { id, title, labels: keys.labels.map(translate) };
}

export function normalizeSettingsQuery(query: string): string {
  return query.trim().toLocaleLowerCase();
}

/** The ids of the entries the query matches, in entry order; a blank query matches all. */
export function filterSettingsCards(entries: readonly SettingsSearchEntry[], query: string): string[] {
  const needle = normalizeSettingsQuery(query);
  if (!needle) return entries.map((entry) => entry.id);
  return entries
    .filter((entry) => [entry.title, ...entry.labels].some((text) => text.toLocaleLowerCase().includes(needle)))
    .map((entry) => entry.id);
}
