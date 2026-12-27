// SEC-BGSTAB-015 (#521): the user sees when terminal output changed the clipboard.
//
// The layer tests render the real TerminalRuntimeLayer, TerminalContainer and TerminalView, so
// the notice is followed from the registered OSC 52 handler to the screen.
import test, { mock, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installCatalog } from '../../src/i18n/i18n.ts';
import {
  installTerminalViewModuleMocks,
  renderTerminalView,
  type FakeOscHandler,
  type FakeTerminalState,
} from './terminalViewHarness.ts';

installCatalog('en', JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>);

/** The OSC 52 handler of each terminal, in the order the terminals were mounted. */
let oscHandlers: FakeOscHandler[] = [];

function freshState(): FakeTerminalState {
  oscHandlers = [];
  const registered = new Map<number, FakeOscHandler>();
  const set = registered.set.bind(registered);
  registered.set = (ident, handler) => {
    if (ident === 52) oscHandlers.push(handler);
    return set(ident, handler);
  };
  return {
    selection: '', keyHandler: null, dataHandler: null, writes: [],
    clearSelectionCalls: 0, pasted: [], bracketedPasteMode: true, oscHandlers: registered,
    heldWriteCallbacks: undefined,
  };
}

const sharedState = freshState();
installTerminalViewModuleMocks(sharedState, { sent: [] });

let visibleTabs = new Set<string>();
mock.module('../../src/components/Terminal/TerminalRuntimeContext.tsx', {
  namedExports: {
    useTerminalRuntimeContext: () => ({
      rootRef: { current: null },
      hosts: new Map(['tab-1', 'tab-2'].map((tabId) => [tabId, {
        tabId, rect: { left: 0, top: 0, width: 400, height: 300 }, isVisible: visibleTabs.has(tabId), className: 'grid-cell',
      }])),
      outputPolicySelectionCoordinator: undefined,
      getHostInteractions: () => undefined,
      invalidateHostLayouts: () => {},
    }),
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { TerminalRuntimeLayer } = await import('../../src/components/Terminal/TerminalRuntimeLayer.tsx');

const osc52 = (text: string) => `c;${Buffer.from(text, 'utf-8').toString('base64')}`;
const settle = () => act(async () => { await new Promise((resolve) => setImmediate(resolve)); });

async function renderLayer(t: TestContext, visible: string[]) {
  Object.assign(sharedState, freshState());
  visibleTabs = new Set(visible);
  const clipboardWrites: string[] = [];
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    value: { writeText: async (text: string) => { clipboardWrites.push(text); }, readText: async () => 'private' },
    configurable: true,
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(TerminalRuntimeLayer, {
      tabs: [
        { id: 'tab-1', name: 'build', sessionId: 'session-1', workspaceId: 'ws-1', status: 'running' },
        { id: 'tab-2', name: 'agent', sessionId: 'session-2', workspaceId: 'ws-1', status: 'running' },
      ] as never,
      terminalRefsMap: { current: new Map() } as never,
      onStatusChange: () => {},
      onCwdChange: () => {},
      onAuthError: () => {},
      terminalShortcutState: null,
    }));
  });
  // Also when an assertion fails: a mounted terminal keeps the test process alive.
  t.after(async () => {
    mock.timers.reset();
    await act(async () => { root.unmount(); });
    container.remove();
  });
  assert.equal(oscHandlers.length, 2, 'both terminals registered OSC 52');
  return {
    clipboardWrites,
    notices: () => [...container.querySelectorAll('[data-testid="clipboard-write-toast"]')].map((el) => el.textContent ?? ''),
    output: async (tab: 0 | 1, data: string) => {
      await act(async () => { await oscHandlers[tab]!(data); });
      await settle();
    },
  };
}

test('SEC-BGSTAB-015 AC-1: an OSC 52 copy shows the tab name and the beginning of the text, then goes away', async (t) => {
  const view = await renderLayer(t, ['tab-1', 'tab-2']);
  mock.timers.enable({ apis: ['setTimeout'] });
  await view.output(1, osc52(`  first line\r\n\u001b\u202esecond line ${'x'.repeat(500)}`));
  assert.equal(view.clipboardWrites.length, 1);
  const [notice, ...others] = view.notices();
  assert.deepEqual(others, []);
  assert.ok(notice?.includes('agent'), notice);
  assert.ok(notice.includes('first line second line xxx'), 'line breaks and invisible characters are shown as spaces');
  assert.ok(notice.length < 120, 'only the beginning is shown');
  await act(async () => { mock.timers.tick(3000); });
  assert.deepEqual(view.notices(), []);
});

test('SEC-BGSTAB-015 AC-1: emptying the clipboard is shown too', async (t) => {
  const view = await renderLayer(t, ['tab-1']);
  await view.output(0, osc52(''));
  assert.deepEqual(view.clipboardWrites, ['']);
  assert.equal(view.notices().length, 1);
  assert.ok(view.notices()[0]!.includes('build'));
});

test('SEC-BGSTAB-015 AC-2: repeated copies update one notice, also from another visible tab', async (t) => {
  const view = await renderLayer(t, ['tab-1', 'tab-2']);
  mock.timers.enable({ apis: ['setTimeout'] });
  await view.output(0, osc52('one'));
  await act(async () => { mock.timers.tick(2000); });
  await view.output(0, osc52('two'));
  await view.output(1, osc52('three'));
  assert.deepEqual(view.clipboardWrites, ['one', 'two', 'three']);
  assert.equal(view.notices().length, 1);
  assert.ok(view.notices()[0]!.includes('agent') && view.notices()[0]!.includes('three'), view.notices()[0]);
  await act(async () => { mock.timers.tick(2000); });
  assert.equal(view.notices().length, 1, 'the last copy restarts the time');
  await act(async () => { mock.timers.tick(1000); });
  assert.deepEqual(view.notices(), []);
});

test('SEC-BGSTAB-015 AC-3: a hidden tab cannot change the clipboard, a visible one can', async (t) => {
  const view = await renderLayer(t, ['tab-1']);
  await view.output(1, osc52('from the hidden tab'));
  assert.deepEqual(view.clipboardWrites, []);
  assert.deepEqual(view.notices(), []);
  await view.output(0, osc52('from the visible tab'));
  assert.deepEqual(view.clipboardWrites, ['from the visible tab']);
});

test('SEC-BGSTAB-015 AC-3: output replayed when a tab is shown again does not change the clipboard', async (t) => {
  Object.assign(sharedState, freshState());
  const ref: { current: unknown } = { current: null };
  const notified: string[] = [];
  const view = await renderTerminalView({ state: sharedState, ref, onClipboardWrittenByOutput: (text) => { notified.push(text); } });
  t.after(view.unmount);
  sharedState.heldWriteCallbacks = [];
  const replaced = (ref.current as { replaceWithSnapshot(data: string): Promise<boolean> }).replaceWithSnapshot('replayed screen');
  await view.flush();
  assert.ok(sharedState.writes.includes('replayed screen'), 'the replay write is in progress');

  await oscHandlers.at(-1)!(osc52('copied while hidden'));
  await view.flush();
  assert.deepEqual(view.clipboardWrites, []);
  assert.deepEqual(notified, []);

  for (const done of sharedState.heldWriteCallbacks.splice(0)) done();
  sharedState.heldWriteCallbacks = undefined;
  await replaced;
  await oscHandlers.at(-1)!(osc52('live'));
  await view.flush();
  assert.deepEqual(view.clipboardWrites, ['live'], 'live output copies again after the replay');
  assert.deepEqual(notified, ['live']);
});

test('SEC-BGSTAB-015 AC-1: a failed write and a copy the user made are not announced', async (t) => {
  Object.assign(sharedState, freshState());
  const notified: string[] = [];
  let fail = true;
  const view = await renderTerminalView({
    state: sharedState,
    onClipboardWrite: () => { if (fail) throw new Error('denied'); },
    onClipboardWrittenByOutput: (text) => { notified.push(text); },
  });
  t.after(view.unmount);
  await oscHandlers.at(-1)!(osc52('refused by the browser'));
  await view.flush();
  fail = false;
  sharedState.selection = 'selected by the user';
  view.pressKey({ key: 'c', code: 'KeyC', ctrlKey: true });
  await view.flush();
  assert.deepEqual(view.clipboardWrites, ['refused by the browser', 'selected by the user']);
  assert.deepEqual(notified, []);
});

test('SEC-BGSTAB-015 AC-4: a clipboard read is still refused and shows nothing', async (t) => {
  const view = await renderLayer(t, ['tab-1']);
  assert.equal(await oscHandlers[0]!('c;?'), true);
  await settle();
  assert.deepEqual(view.clipboardWrites, []);
  assert.deepEqual(view.notices(), []);
});
