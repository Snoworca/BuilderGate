// FR-USAGE-007 AC-3 AC-8 AC-9 (#364): the sidebar usage panel rendered under jsdom -- pressing a cell or
// the no-records line opens the detail dialog, a tap pins the tooltip, a click before the hover delay
// leaves no tooltip over the dialog, and scrolling closes a hovering tooltip but keeps a pinned one.
// Runs through test:unit:terminal-view-behavior (tsx + module mocks + asset stubs).
// @req FR-USAGE-007
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('ko', ko);

const React = await import('react');
const { act } = React;
type UsageState = import('../../src/components/UsageLimits/usageLimitsTypes.ts').UsageState;

let served: UsageState;
const savedUpdates: Array<{ claudeCompactHook?: boolean }> = [];
mock.module('../../src/services/api.ts', {
  namedExports: {
    usageLimitsApi: {
      get: async () => served,
      refresh: async () => served,
      saveSettings: async (update: { claudeCompactHook?: boolean }) => { savedUpdates.push(update); return served; },
    },
  },
});
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: { useWebSocketActions: () => ({ registerAppEventHandler: () => () => {} }) },
});
mock.module('../../src/components/dialog/index.ts', {
  namedExports: {
    WindowDialog: ({ dialogId, children }: { dialogId: string; children: React.ReactNode }) =>
      React.createElement('div', { 'data-dialog-id': dialogId }, children),
  },
});
// The real form, loaded before the panel gets a stand-in for it.
const { UsageLimitsForm } = await import('../../src/components/UsageLimits/UsageLimitsForm.tsx');
mock.module('../../src/components/UsageLimits/UsageLimitsForm.tsx', {
  namedExports: { USAGE_CHANGED_EVENT: 'usage-limits:changed', UsageLimitsForm: () => null },
});
const { createRoot } = await import('react-dom/client');
const { UsageLimitsPanel } = await import('../../src/components/UsageLimits/UsageLimitsPanel.tsx');

const settings = {
  showInSidebar: true, refreshSeconds: 60, claudeCollection: true, claudeCompactHook: false,
  alerts: { thresholdPercent: 20, agents: [], windows: [], googleChat: { enabled: false, webhookUrlSet: false, webhookUrlHint: '' }, telegram: { enabled: false, botTokenSet: false, botTokenHint: '', chatId: '' } },
};
const win = (kind: 'fiveHour' | 'weekly', usedPercent: number) =>
  ({ kind, usedPercent, remainingPercent: 100 - usedPercent, level: 'plenty' as const, resetsAt: Date.now() + 3_600_000, reset: false });
function stateWith(accounts: number): UsageState {
  return {
    view: { agents: accounts === 0 ? [] : [{ agent: 'claude', accounts: Array.from({ length: accounts }, (_, i) => ({
      accountKey: 'k' + i, unknownAccount: false, label: 'user' + i + '@example.com', source: 'windows' as const,
      observedAt: Date.now(), stale: false, loggedOut: false, windows: [win('fiveHour', 40), win('weekly', 20)],
    })) }] },
    lastRefreshAt: null, accounts: [], claudeCollection: [], claudeCompactHook: [], settings,
  } as UsageState;
}

const mounted: Array<() => Promise<void>> = [];
test.afterEach(async () => { for (const cleanup of mounted.splice(0)) await cleanup(); });
const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

const render = (state: UsageState, variant: 'grid' | 'rail' = 'grid') => mount(state, React.createElement(UsageLimitsPanel, { variant }));

async function mount(state: UsageState, element: React.ReactElement) {
  served = state;
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  mounted.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  return container;
}

function pointer(target: Element, type: string, pointerType: string) {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, detail: 1 });
  Object.defineProperty(event, 'pointerType', { value: pointerType });
  target.dispatchEvent(event);
}
async function press(target: Element, pointerType: 'mouse' | 'touch') {
  await act(async () => {
    pointer(target, 'pointerdown', pointerType);
    target.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }));
  });
}
const detail = () => document.querySelector('[data-dialog-id="usage-limits-detail"]');
const tip = () => document.querySelector('.usage-tip');
// Only booleans reach assert: a jsdom node in a failure message makes node's inspector walk the whole DOM.
const cells = (container: Element) => [...container.querySelectorAll('[data-usage-cell]')];

test('FR-USAGE-007 AC-3: clicking a cell opens the detail dialog', async () => {
  const container = await render(stateWith(2));
  assert.equal(cells(container).length, 2);
  assert.ok(!detail());
  await press(cells(container)[1], 'mouse');
  assert.ok(detail(), 'the detail dialog is open');
  assert.ok(!tip());
});

test('FR-USAGE-007 AC-9: with nothing recorded the one line opens the detail dialog', async () => {
  const container = await render(stateWith(0));
  const line = container.querySelector('.usage-empty');
  assert.ok(line, 'the no-records line');
  assert.equal(line.textContent, ko['usage.cell.noRecords']);
  await press(line, 'mouse');
  assert.ok(detail(), 'the detail dialog is open');
});

test('FR-USAGE-007 AC-8: a tap pins the tooltip instead of opening the detail; its button opens it and a tap outside closes it', async () => {
  const container = await render(stateWith(2));
  await press(cells(container)[0], 'touch');
  assert.ok(!detail(), 'a tap does not open the detail');
  assert.ok(tip()?.classList.contains('usage-tip-pinned'), 'the tooltip is pinned');
  assert.ok(tip()?.textContent?.includes('user0@example.com'));
  await press(cells(container)[0], 'touch');
  assert.ok(!tip(), 'a second tap on the same cell closes it');

  await press(cells(container)[1], 'touch');
  await act(async () => { pointer(document.body, 'pointerdown', 'touch'); });
  assert.ok(!tip(), 'a tap outside closes it');

  await press(cells(container)[1], 'touch');
  const open = tip()?.querySelector('.usage-tip-open');
  assert.ok(open, 'the pinned tooltip offers the detail');
  await press(open, 'touch');
  assert.ok(detail(), 'its button opens the detail');
  assert.ok(!tip());
});

test('FR-USAGE-007 AC-8: the mouse shows the tooltip after 0.3 s; a click before then leaves none over the dialog', async () => {
  const container = await render(stateWith(1));
  const [cell] = cells(container);
  await act(async () => { pointer(cell, 'pointerover', 'mouse'); });
  await settle(100);
  assert.ok(!tip(), 'not yet at 0.1 s');
  await settle(300);
  assert.ok(tip(), 'shown after 0.3 s');
  await act(async () => { pointer(cell, 'pointerout', 'mouse'); });
  assert.ok(!tip(), 'leaving hides it');

  await act(async () => { pointer(cell, 'pointerover', 'mouse'); });
  await press(cell, 'mouse');
  assert.ok(detail());
  await settle(400);
  assert.ok(!tip(), 'the pending hover is dropped when the detail opens');
});

test('FR-USAGE-007 AC-8: scrolling closes a hovering tooltip and keeps a pinned one in place', async () => {
  const container = await render(stateWith(2));
  const [first, second] = cells(container);
  await act(async () => { pointer(first, 'pointerover', 'mouse'); });
  await settle(350);
  assert.ok(tip());
  await act(async () => { document.dispatchEvent(new window.Event('scroll')); });
  assert.ok(!tip(), 'scrolling closes the hovering tooltip');

  await press(second, 'touch');
  assert.ok(tip());
  await act(async () => { document.dispatchEvent(new window.Event('scroll')); });
  assert.ok(tip()?.classList.contains('usage-tip-pinned'), 'a pinned tooltip stays');
});

test('FR-SBOARD-013 AC-5: the form shows the hook switch after the Claude usage switch with help and the result per folder, and saves it', async () => {
  const container = await mount({
    ...stateWith(0),
    claudeCompactHook: [
      { configDir: 'C:/Users/dev/.claude', source: 'windows', installed: true },
      { configDir: '//wsl/dev/.claude', source: 'wsl', installed: false, error: 'node was not found' },
    ],
  }, React.createElement(UsageLimitsForm));
  const switches = [...container.querySelectorAll('input[type="checkbox"]')] as HTMLInputElement[];
  const labels = switches.map((input) => input.closest('label')?.textContent);
  const at = labels.indexOf(ko['usage.form.claudeCompactHook']);
  assert.equal(at, labels.indexOf(ko['usage.form.claudeCollection']) + 1);
  assert.ok(at > 0, 'the switch is there');
  assert.equal(switches[at].checked, false);
  const text = container.textContent ?? '';
  assert.ok(text.includes(ko['usage.form.claudeCompactHookHelp']), 'the help line');
  assert.ok(text.includes(ko['usage.form.compactHookInstalled'].replace('{where}', ko['usage.source.windows'])), 'the folder with the hook');
  assert.ok(text.includes(`${ko['usage.source.wsl']}: node was not found`), 'the folder that failed');

  await act(async () => { switches[at].click(); });
  const save = [...container.querySelectorAll('button')].find((button) => button.textContent === ko['common.save']);
  await act(async () => { save?.click(); });
  assert.equal(savedUpdates.length, 1);
  assert.equal(savedUpdates[0].claudeCompactHook, true);
});
