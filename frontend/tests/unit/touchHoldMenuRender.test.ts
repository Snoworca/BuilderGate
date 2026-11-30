// FR-UIDS-029 (#313): the workspace row, the tab and the phone's terminal list rendered under
// jsdom. iOS Safari raises no contextmenu on a long press, so a touch held still must open the
// menu itself, and the phone rows carry a "more" button. Runs through
// test:unit:terminal-view-behavior (tsx + asset stubs).
// @req FR-UIDS-029
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Workspace, WorkspaceTabRuntime } from '../../src/types/workspace.ts';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WorkspaceItem } = await import('../../src/components/Workspace/WorkspaceItem.tsx');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');
const { TerminalListSheet } = await import('../../src/components/Workspace/TerminalListSheet.tsx');

const view = () => document.defaultView as Window & typeof globalThis;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const mounted = new Set<() => Promise<void>>();
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  document.body.innerHTML = '';
});

async function mount(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  const cleanup = async () => {
    if (!mounted.delete(cleanup)) return;
    await act(async () => { root.unmount(); });
    container.remove();
  };
  mounted.add(cleanup);
  return container;
}

/** A touch event React reads `touches` / `changedTouches` from. */
function touch(target: Element, type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel', x: number, y: number): Event {
  const event = new (view().Event)(type, { bubbles: true, cancelable: true });
  const points = [{ clientX: x, clientY: y, identifier: 0, target }];
  Object.defineProperty(event, 'touches', { value: type === 'touchend' || type === 'touchcancel' ? [] : points });
  Object.defineProperty(event, 'changedTouches', { value: points });
  Object.defineProperty(event, 'targetTouches', { value: type === 'touchend' ? [] : points });
  target.dispatchEvent(event);
  return event;
}

/** A touch pointer event: the hold reads movement and cancellation from these. */
function pointer(target: Element, type: 'pointermove' | 'pointercancel', x: number, y: number): Event {
  const event = new (view().MouseEvent)(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperty(event, 'pointerType', { value: 'touch' });
  target.dispatchEvent(event);
  return event;
}

async function fire(fn: () => void) {
  await act(async () => { fn(); });
}

async function hold(target: Element, ms = 560) {
  await fire(() => { touch(target, 'touchstart', 30, 40); });
  await act(async () => { await sleep(ms); });
}

const menuLabels = () => [...document.querySelectorAll('.context-menu [role="menuitem"], .context-menu .context-menu-item')]
  .map((item) => item.querySelector('.context-menu-label')?.textContent ?? item.textContent);

const workspace: Workspace = {
  id: 'ws-1', name: 'Alpha', sortOrder: 0, viewMode: 'tab', activeTabId: null,
  colorCounter: 0, createdAt: '', updatedAt: '',
};

function workspaceItem(overrides: Partial<React.ComponentProps<typeof WorkspaceItem>> = {}) {
  const calls: string[] = [];
  const element = React.createElement(WorkspaceItem, {
    workspace,
    isActive: false,
    runningCount: 0,
    awaitingCount: 0,
    isLast: false,
    onClick: () => calls.push('select'),
    onRename: () => calls.push('rename'),
    onDelete: () => calls.push('delete'),
    onAddTab: () => calls.push('addTab'),
    tabCount: 1,
    maxTabs: 8,
    dragHandlers: { onPointerDown: () => calls.push('drag-arm') },
    onCancelDrag: () => calls.push('drag-cancel'),
    ...overrides,
  });
  return { element, calls };
}

const tab = (id: string, name: string, sortOrder: number): WorkspaceTabRuntime => ({
  id, workspaceId: 'ws-1', sessionId: `s-${id}`, name, colorIndex: 0, sortOrder,
  shellType: 'bash', createdAt: '', status: 'idle', cwd: `/home/${name}`,
});

test('FR-UIDS-029 AC-1: a workspace row held still opens its menu, disarms the drag and swallows the release', async () => {
  const { element, calls } = workspaceItem();
  const container = await mount(element);
  const row = container.querySelector('.workspace-item')!;
  await hold(row);
  assert.deepEqual(menuLabels().slice(0, 2), [en['common.rename'], en['common.delete']]);
  assert.ok(calls.includes('drag-cancel'), 'a drag picked up at 300 ms is put back');
  const release = touch(row, 'touchend', 30, 40);
  assert.equal(release.defaultPrevented, true, 'the release raises no click, so the row is not selected');
  assert.ok(!calls.includes('select'));
});

test('FR-UIDS-029 AC-1: a short tap opens nothing and lets the click through', async () => {
  const { element } = workspaceItem();
  const container = await mount(element);
  const row = container.querySelector('.workspace-item')!;
  await fire(() => { touch(row, 'touchstart', 30, 40); });
  await act(async () => { await sleep(100); });
  let release: Event | null = null;
  await fire(() => { release = touch(row, 'touchend', 30, 40); });
  await act(async () => { await sleep(500); });
  assert.equal((release as Event | null)?.defaultPrevented, false);
  assert.equal(document.querySelector('.context-menu'), null);
});

test('FR-UIDS-029 AC-2: a finger that moves before the hold drags or scrolls instead', async () => {
  const { element, calls } = workspaceItem();
  const container = await mount(element);
  const row = container.querySelector('.workspace-item')!;
  await fire(() => { touch(row, 'touchstart', 30, 40); });
  await act(async () => { await sleep(350); });
  await fire(() => { pointer(row, 'pointermove', 30, 60); });
  await act(async () => { await sleep(300); });
  assert.equal(document.querySelector('.context-menu'), null);
  assert.ok(!calls.includes('drag-cancel'), 'the drag the reorder hook armed is left alone');
});

test('FR-UIDS-029 AC-2: a scroll the browser takes over (pointercancel) opens no menu', async () => {
  const { element } = workspaceItem();
  const container = await mount(element);
  const row = container.querySelector('.workspace-item')!;
  await fire(() => { touch(row, 'touchstart', 30, 40); });
  await fire(() => { pointer(row, 'pointercancel', 30, 40); });
  await act(async () => { await sleep(600); });
  assert.equal(document.querySelector('.context-menu'), null);
});

test('FR-UIDS-029 AC-6: a mouse moving over a held row does not cancel the touch hold', async () => {
  const { element } = workspaceItem();
  const container = await mount(element);
  const row = container.querySelector('.workspace-item')!;
  await fire(() => { touch(row, 'touchstart', 30, 40); });
  await fire(() => {
    const event = new (view().MouseEvent)('pointermove', { bubbles: true, clientX: 300, clientY: 300 });
    Object.defineProperty(event, 'pointerType', { value: 'mouse' });
    row.dispatchEvent(event);
  });
  await act(async () => { await sleep(560); });
  assert.ok(document.querySelector('.context-menu'));
});

test('FR-UIDS-029 AC-3: the phone row has a more button that opens the same menu at the button', async () => {
  const { element, calls } = workspaceItem({ moreButton: true });
  const container = await mount(element);
  const more = container.querySelector<HTMLButtonElement>('button.workspace-item-more');
  assert.ok(more, 'the more button is drawn');
  assert.equal(more.getAttribute('aria-label'), en['workspace.sidebar.moreActions'].replace('{name}', 'Alpha'));
  await fire(() => { more.dispatchEvent(new (view().PointerEvent ?? view().MouseEvent)('pointerdown', { bubbles: true })); });
  await fire(() => { more.click(); });
  assert.deepEqual(menuLabels().slice(0, 2), [en['common.rename'], en['common.delete']]);
  assert.deepEqual(calls, [], 'neither selects the workspace nor arms its drag');
});

test('FR-UIDS-029 AC-3: the desktop row has no more button', async () => {
  const { element } = workspaceItem();
  const container = await mount(element);
  assert.equal(container.querySelector('.workspace-item-more'), null);
});

function tabBar(calls: string[]) {
  return React.createElement(WorkspaceTabBar, {
    tabs: [tab('t1', 'one', 0), tab('t2', 'two', 1)],
    activeTabId: 't1',
    maxTabs: 8,
    onSelectTab: (id: string) => calls.push(`select:${id}`),
    onCloseTab: (id: string) => calls.push(`close:${id}`),
    onRenameTab: () => {},
    onAddTab: () => {},
    onReorderTabs: () => calls.push('reorder'),
    compact: true,
  });
}

test('FR-UIDS-029 AC-1: a tab held still opens that tab\'s menu', async () => {
  const calls: string[] = [];
  const container = await mount(tabBar(calls));
  const second = container.querySelector('[data-tab-id="t2"]')!;
  await hold(second);
  assert.deepEqual(menuLabels(), [en['common.rename'], en['common.close']]);
  const release = touch(second, 'touchend', 30, 40);
  assert.equal(release.defaultPrevented, true);
  const close = [...document.querySelectorAll<HTMLElement>('.context-menu .context-menu-item')].find((item) => item.textContent?.includes(en['common.close']))!;
  await fire(() => { close.click(); });
  assert.deepEqual(calls, ['close:t2'], 'the menu acts on the held tab, not the active one');
});

test('FR-UIDS-029 AC-2: a tab the reorder hook picked up at 300 ms is put back when the hold opens the menu', async () => {
  const calls: string[] = [];
  const container = await mount(tabBar(calls));
  const second = container.querySelector('[data-tab-id="t2"]')!;
  await fire(() => {
    const down = new (view().MouseEvent)('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: 30, clientY: 40 });
    Object.defineProperty(down, 'pointerType', { value: 'touch' });
    second.dispatchEvent(down);
    touch(second, 'touchstart', 30, 40);
  });
  await act(async () => { await sleep(380); });
  assert.ok(container.querySelector('.workspace-tab-ghost'), 'the drag is armed at 300 ms, as before');
  await act(async () => { await sleep(200); });
  assert.equal(container.querySelector('.workspace-tab-ghost'), null, 'the hold put the drag back');
  assert.ok(document.querySelector('.context-menu'));
  await fire(() => { view().dispatchEvent(new (view().MouseEvent)('pointerup', { bubbles: true })); });
  assert.deepEqual(calls, [], 'releasing neither reorders nor selects');
});

test('FR-UIDS-029 AC-4: a terminal list row has a more button that closes the sheet and opens that tab\'s menu', async () => {
  const calls: string[] = [];
  const container = await mount(tabBar(calls));
  await fire(() => { container.querySelector<HTMLButtonElement>('.workspace-tabbar-list')!.click(); });
  const rows = [...document.querySelectorAll('.terminal-list-sheet-items li')];
  assert.equal(rows.length, 2);
  const more = rows[1].querySelector<HTMLButtonElement>('button.terminal-list-sheet-more');
  assert.ok(more, 'each row has a more button');
  assert.equal(more.getAttribute('aria-label'), en['workspace.terminalList.moreActions'].replace('{name}', 'two'));
  await fire(() => { more.click(); });
  assert.equal(document.querySelector('.terminal-list-sheet'), null, 'the sheet steps aside for the menu');
  assert.deepEqual(menuLabels(), [en['common.rename'], en['common.close']]);
  const close = [...document.querySelectorAll<HTMLElement>('.context-menu .context-menu-item')].find((item) => item.textContent?.includes(en['common.close']))!;
  await fire(() => { close.click(); });
  assert.deepEqual(calls, ['close:t2'], 'the row\'s own tab, not selected on the way');
});

test('FR-UIDS-029 AC-4: without a menu handler the sheet draws no more button', async () => {
  await mount(React.createElement(TerminalListSheet, {
    tabs: [tab('t1', 'one', 0)], activeTabId: 't1', onSelect: () => {}, onClose: () => {},
  }));
  assert.equal(document.querySelector('.terminal-list-sheet-more'), null);
});
