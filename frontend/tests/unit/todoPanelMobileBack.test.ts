import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createHistoryBackClose, type HistoryBackCloseEnv } from '../../src/components/Todo/todoPanelBack.ts';
import { createTodoPanelStore, TODO_PANEL_STORAGE_KEY, type TodoPanelStorage } from '../../src/components/Todo/todoPanelStore.ts';

// FR-UIDS-026 AC-1 AC-2: on a phone the to-do panel is a full-screen page with a Back button that the
// browser's back gesture also drives, and a reload starts with it closed.

function fakeBrowser() {
  const entries: unknown[] = [null];
  let index = 0;
  const listeners = new Set<() => void>();
  const timers: Array<() => void> = [];
  const env: HistoryBackCloseEnv = {
    history: {
      get state() { return entries[index]; },
      pushState(state: unknown) { entries.splice(index + 1); entries.push(state); index += 1; },
      // The real back() is asynchronous; run it when the timers flush.
      back() { timers.push(() => { if (index > 0) { index -= 1; for (const fn of [...listeners]) fn(); } }); },
    },
    addEventListener: (_type, fn) => { listeners.add(fn); },
    removeEventListener: (_type, fn) => { listeners.delete(fn); },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { timers[(id as number) - 1] = () => {}; },
  };
  const flush = () => { while (timers.length) timers.shift()!(); };
  const userBack = () => { index -= 1; for (const fn of [...listeners]) fn(); };
  return { env, flush, userBack, depth: () => index, entries };
}

test('FR-UIDS-026 AC-1: the back gesture closes the panel and leaves history where it was before opening', () => {
  const browser = fakeBrowser();
  const backClose = createHistoryBackClose(browser.env);
  let closed = 0;
  const detach = backClose.attach(() => { closed += 1; });
  assert.equal(browser.depth(), 1, 'opening pushes one entry');
  browser.userBack();
  assert.equal(closed, 1);
  detach();
  browser.flush();
  assert.equal(browser.depth(), 0, 'no extra back after a back gesture');
});

test('FR-UIDS-026 AC-1: closing with the Back button pops the pushed entry so history stays balanced', () => {
  const browser = fakeBrowser();
  const backClose = createHistoryBackClose(browser.env);
  let closed = 0;
  const detach = backClose.attach(() => { closed += 1; });
  detach();
  browser.flush();
  assert.equal(browser.depth(), 0);
  assert.equal(closed, 0, 'the pop caused by our own back() does not call close again');
});

test('FR-UIDS-026 AC-1: a detach immediately followed by a re-attach (StrictMode) reuses the entry', () => {
  const browser = fakeBrowser();
  const backClose = createHistoryBackClose(browser.env);
  let closed = 0;
  backClose.attach(() => { closed += 1; })();
  const detach = backClose.attach(() => { closed += 1; });
  browser.flush();
  assert.equal(browser.depth(), 1, 'still exactly one entry');
  assert.equal(closed, 0, 'the panel stays open');
  browser.userBack();
  assert.equal(closed, 1);
  detach();
  browser.flush();
  assert.equal(browser.depth(), 0);
});

test('FR-UIDS-026 AC-1: a pop back onto our own entry (from something pushed above it) does not close', () => {
  const browser = fakeBrowser();
  const backClose = createHistoryBackClose(browser.env);
  let closed = 0;
  backClose.attach(() => { closed += 1; });
  browser.env.history.pushState({ menu: true }, '');
  browser.userBack();
  assert.equal(closed, 0);
});

test('FR-UIDS-026 AC-1: after a reload with the page open, the entry the old page left does not keep the new one open', () => {
  const browser = fakeBrowser();
  createHistoryBackClose(browser.env).attach(() => {}); // The page that was reloaded; its entry stays in the history.
  const reloaded = fakeBrowser();
  reloaded.env.history.pushState(browser.env.history.state, '');
  let closed = 0;
  createHistoryBackClose(reloaded.env).attach(() => { closed += 1; });
  reloaded.userBack();
  assert.equal(closed, 1);
});

function memoryStorage(): TodoPanelStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

test('FR-UIDS-026 AC-2: on a phone a stored open panel starts closed; the desktop still restores it', () => {
  const storage = memoryStorage();
  storage.setItem(TODO_PANEL_STORAGE_KEY, JSON.stringify({ open: true, width: 400 }));
  const phone = createTodoPanelStore(storage, { restoreOpen: false });
  assert.equal(phone.getState().open, false);
  assert.equal(phone.getState().width, 400, 'the other view settings are still restored');
  const desktop = createTodoPanelStore(storage);
  assert.equal(desktop.getState().open, true);
});

test('FR-UIDS-026 AC-1 AC-2: the panel has a mobile Back button, wires the back gesture, and the store skips open on a phone', () => {
  const panel = readFileSync(new URL('../../src/components/Todo/TodoPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /todo-panel__back/);
  assert.match(panel, /t\('todo\.back'\)/);
  assert.match(panel, /todoPanelBackClose\.attach\(/);
  assert.match(panel, /@req FR-UIDS-026 AC-1/);
  const store = readFileSync(new URL('../../src/components/Todo/todoPanelStore.ts', import.meta.url), 'utf8');
  assert.match(store, /MOBILE_LAYOUT_QUERY/);
  assert.match(store, /@req FR-UIDS-026 AC-2/);
  const css = readFileSync(new URL('../../src/components/Todo/TodoPanel.css', import.meta.url), 'utf8');
  assert.match(css, /\.todo-panel__back\s*\{[^}]*min-height:\s*44px/);
});
