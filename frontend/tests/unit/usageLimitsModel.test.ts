import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSettingsUpdate, durationParts, validateUsageForm, type UsageSettingsForm } from '../../src/components/UsageLimits/usageLimitsModel.ts';

// FR-USAGE-005..007 — the usage settings form and the reset countdown.

const form = (overrides: Partial<UsageSettingsForm> = {}): UsageSettingsForm => ({
  showInSidebar: true,
  refreshSeconds: '60',
  claudeCollection: false,
  claudeCompactHook: false,
  thresholdPercent: '20',
  agents: ['claude', 'codex'],
  windows: ['fiveHour', 'weekly'],
  googleChatEnabled: true,
  googleChatWebhookUrl: '',
  telegramEnabled: false,
  telegramBotToken: '',
  telegramChatId: '-100',
  nicknames: { k1: '회사 팀' },
  hidden: [],
  ...overrides,
});

test('FR-USAGE-005 AC-1 / FR-USAGE-006 AC-1: out-of-range numbers are caught before saving', () => {
  assert.deepEqual(validateUsageForm(form()), []);
  assert.deepEqual(validateUsageForm(form({ refreshSeconds: '14', thresholdPercent: '100' })), ['refreshSeconds', 'thresholdPercent']);
  assert.deepEqual(validateUsageForm(form({ refreshSeconds: '', thresholdPercent: '2.5' })), ['refreshSeconds', 'thresholdPercent']);
});

test('FR-USAGE-006 AC-4: a blank secret is not sent, so the stored one is kept', () => {
  const update = buildSettingsUpdate(form());
  assert.equal(update.refreshSeconds, 60);
  assert.equal(update.alerts.thresholdPercent, 20);
  assert.equal('webhookUrl' in update.alerts.googleChat, false);
  assert.equal('botToken' in update.alerts.telegram, false);
  assert.equal(update.alerts.telegram.chatId, '-100');
  const typed = buildSettingsUpdate(form({ googleChatWebhookUrl: ' https://chat.googleapis.com/x ' }));
  assert.equal(typed.alerts.googleChat.webhookUrl, 'https://chat.googleapis.com/x');
});

test('FR-USAGE-007 AC-2: the reset countdown is split into days, hours and minutes, rounding up', () => {
  assert.deepEqual(durationParts(2 * 3_600_000 + 9 * 60_000 + 1), { days: 0, hours: 2, minutes: 10 });
  assert.deepEqual(durationParts(3 * 86_400_000 + 4 * 3_600_000), { days: 3, hours: 4, minutes: 0 });
  assert.deepEqual(durationParts(-5), { days: 0, hours: 0, minutes: 0 });
});

test('FR-USAGE-004 AC-4: nicknames and hidden flags go out per listed account, so unlisted accounts keep theirs', () => {
  const update = buildSettingsUpdate(form({ nicknames: { k1: '회사 팀', k2: '' }, hidden: ['k2'] }), ['k1', 'k2']);
  assert.deepEqual(update.nicknames, { k1: '회사 팀', k2: '' });
  assert.deepEqual(update.hidden, { k1: false, k2: true });
});

test('FR-USAGE-004 AC-5: the stale colour belongs to the account that is stale, not to its whole agent block', async () => {
  const { readFileSync } = await import('node:fs');
  const { agentClassName } = await import('../../src/components/UsageLimits/usageLimitsModel.ts');
  assert.equal(agentClassName([{ stale: true }]), 'usage-agent usage-stale', 'one account: its age sits in the agent head');
  assert.equal(agentClassName([{ stale: false }, { stale: true }]), 'usage-agent', 'several: each account row carries its own');
  const css = readFileSync(new URL('../../src/components/UsageLimits/UsageLimits.css', import.meta.url), 'utf8');
  assert.doesNotMatch(css, /:has\(/u);
});

test('FR-USAGE-007 AC-6: the panel shows logged-in accounts and the dialog the logged-out ones; an agent left empty goes', async () => {
  const { activeAgents, loggedOutAgents } = await import('../../src/components/UsageLimits/usageLimitsModel.ts');
  const account = (accountKey: string, loggedOut: boolean) => ({
    accountKey, unknownAccount: false, label: accountKey, source: 'windows' as const, observedAt: 0, stale: false, loggedOut, windows: [],
  });
  const view = {
    agents: [
      { agent: 'claude' as const, accounts: [account('new', false), account('old', true)] },
      { agent: 'codex' as const, accounts: [account('gone', true)] },
    ],
  };
  const keys = (groups: ReturnType<typeof activeAgents>) => groups.map((g) => [g.agent, g.accounts.map((a) => a.accountKey)]);
  assert.deepEqual(keys(activeAgents(view)), [['claude', ['new']]]);
  assert.deepEqual(keys(loggedOutAgents(view)), [['claude', ['old']], ['codex', ['gone']]]);
  assert.deepEqual(loggedOutAgents({ agents: [{ agent: 'claude', accounts: [account('new', false)] }] }), []);
});

test('FR-SBOARD-013 AC-5: the hook switch is read from the state, sent with the form and found in the settings search', async () => {
  const { formFromState } = await import('../../src/components/UsageLimits/usageLimitsModel.ts');
  const { SETTINGS_CARD_SEARCH_KEYS } = await import('../../src/components/Settings/settingsSearch.ts');
  const channels = { googleChat: { enabled: false, webhookUrlSet: false, webhookUrlHint: '' }, telegram: { enabled: false, botTokenSet: false, botTokenHint: '', chatId: '' } };
  const loaded = formFromState({
    view: { agents: [] }, lastRefreshAt: null, accounts: [], claudeCollection: [], claudeCompactHook: [],
    settings: { showInSidebar: true, refreshSeconds: 60, claudeCollection: false, claudeCompactHook: true, alerts: { thresholdPercent: 20, agents: [], windows: [], ...channels } },
  });
  assert.equal(loaded.claudeCompactHook, true);
  assert.equal(buildSettingsUpdate(loaded).claudeCompactHook, true);
  assert.equal(buildSettingsUpdate(form()).claudeCompactHook, false);
  assert.equal((SETTINGS_CARD_SEARCH_KEYS.usage.labels as readonly string[]).includes('usage.form.claudeCompactHook'), true);
});
