// FR-DEC-011: the decision window's own light or dark choice. The stored choice (decisionTheme.ts) and the
// hook every decision surface reads it through (useDecisionTheme.ts), rendered under jsdom. Runs in
// verify.sh through the decision*.test.ts glob (tsx + module mocks + the asset stub loader).
import test from 'node:test';
import assert from 'node:assert/strict';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const appTheme = await import('../../src/theme/appTheme.ts');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadTheme = () => import('../../src/components/decision/decisionTheme.ts');
const loadHook = () => import('../../src/components/decision/useDecisionTheme.ts');

const h = React.createElement;
type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const KEY = 'buildergate.decision.theme';

/** A storage that keeps what it is given, readable by the test. */
function memoryStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return { map, getItem: (key: string) => map.get(key) ?? null, setItem: (key: string, value: string) => { map.set(key, value); } };
}

/** Storage a private window or a sandbox refuses: every call throws. */
const blocked = {
  getItem(): string | null { throw new Error('storage blocked'); },
  setItem(): void { throw new Error('storage blocked'); },
};

/** A root element as appTheme reads it. */
const rootWith = (theme: 'light' | 'dark') => ({ dataset: { theme } as DOMStringMap });

const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  view().localStorage.clear();
  appTheme.applyTheme('dark');
});

/** Surfaces that each show the decision theme they read and toggle it on a click. */
async function renderProbes(count: number) {
  const { useDecisionTheme } = await loadHook();
  function Probe({ index }: { index: number }) {
    const [theme, toggle] = useDecisionTheme();
    return h('button', { type: 'button', 'data-probe': String(index), onClick: toggle }, theme);
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h('div', null, ...Array.from({ length: count }, (_unused, index) => h(Probe, { key: index, index })))); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return container;
}

/** The theme each probe shows, as strings: never a node, which node:assert would print without bound. */
const shown = (container: ParentNode) => [...container.querySelectorAll('[data-probe]')].map((probe) => probe.textContent ?? '');

async function click(container: ParentNode, selector: string) {
  const target = container.querySelector(selector);
  assert.ok(target !== null, 'nothing matches ' + selector);
  await act(async () => { target.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
}

// ---- AC-2: stored per device ---------------------------------------------------------------------

test('FR-DEC-011 AC-2: a chosen theme is stored as light or dark under buildergate.decision.theme and read back', async () => {
  const theme = await loadTheme();
  assert.equal(theme.DECISION_THEME_KEY, KEY);
  const storage = memoryStorage();
  theme.writeDecisionTheme('light', storage);
  assert.equal(storage.map.get(KEY), 'light');
  assert.equal(theme.readStoredDecisionTheme(storage), 'light');
  theme.writeDecisionTheme('dark', storage);
  assert.equal(storage.map.get(KEY), 'dark');
  assert.equal(theme.readStoredDecisionTheme(storage), 'dark');
});

test('FR-DEC-011 AC-2 AC-4: choosing a theme stores it and announces it on buildergate:decision-theme-change', async () => {
  const theme = await loadTheme();
  assert.equal(theme.DECISION_THEME_CHANGE_EVENT, 'buildergate:decision-theme-change');
  const heard: string[] = [];
  const listener = (event: Event) => { heard.push(String((event as CustomEvent).detail)); };
  view().addEventListener('buildergate:decision-theme-change', listener);
  try {
    theme.chooseDecisionTheme('light');
  } finally {
    view().removeEventListener('buildergate:decision-theme-change', listener);
  }
  assert.equal(view().localStorage.getItem(KEY), 'light');
  assert.deepEqual(heard, ['light']);
});

// ---- AC-3: no choice follows the app theme -------------------------------------------------------

test('FR-DEC-011 AC-3: with nothing stored, or a value that is neither light nor dark, the decision theme is the app theme', async () => {
  const theme = await loadTheme();
  assert.equal(theme.readStoredDecisionTheme(memoryStorage()), null);
  assert.equal(theme.readStoredDecisionTheme(memoryStorage({ [KEY]: 'blue' })), null);
  assert.equal(theme.currentDecisionTheme(memoryStorage(), rootWith('light')), 'light');
  assert.equal(theme.currentDecisionTheme(memoryStorage(), rootWith('dark')), 'dark');
  assert.equal(theme.currentDecisionTheme(memoryStorage({ [KEY]: 'blue' }), rootWith('light')), 'light');
  assert.equal(theme.currentDecisionTheme(memoryStorage({ [KEY]: 'dark' }), rootWith('light')), 'dark', 'a stored choice wins over the app theme');
});

test('FR-DEC-011 AC-3: blocked storage reads as nothing stored, so the app theme applies, and a write to it is lost without an error', async () => {
  const theme = await loadTheme();
  assert.equal(theme.readStoredDecisionTheme(blocked), null);
  assert.equal(theme.currentDecisionTheme(blocked, rootWith('light')), 'light');
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    assert.doesNotThrow(() => theme.writeDecisionTheme('light', blocked));
  } finally {
    console.warn = warn;
  }
});

test('FR-DEC-011 AC-3 AC-4 FR-UIDS-020 AC-6: with nothing stored a surface follows the app theme live', async () => {
  appTheme.applyTheme('dark');
  const container = await renderProbes(1);
  assert.deepEqual(shown(container), ['dark']);
  await act(async () => { appTheme.applyTheme('light'); });
  await settle();
  assert.deepEqual(shown(container), ['light'], 'subscribeAppliedTheme carried the app change');
});

// ---- AC-4: every surface and every tab follows a change -------------------------------------------

test('FR-DEC-011 AC-2 AC-4: a toggle in one surface is stored and reaches every other surface of the tab', async () => {
  appTheme.applyTheme('dark');
  const container = await renderProbes(2);
  assert.deepEqual(shown(container), ['dark', 'dark']);
  await click(container, '[data-probe="0"]');
  assert.deepEqual(shown(container), ['light', 'light']);
  assert.equal(view().localStorage.getItem(KEY), 'light');
  await click(container, '[data-probe="1"]');
  assert.deepEqual(shown(container), ['dark', 'dark']);
  assert.equal(view().localStorage.getItem(KEY), 'dark');
});

test('FR-DEC-011 AC-4: a choice made in another tab arrives through the storage event', async () => {
  appTheme.applyTheme('dark');
  const container = await renderProbes(1);
  assert.deepEqual(shown(container), ['dark']);
  view().localStorage.setItem(KEY, 'light');
  await dispatchStorage(KEY, 'light');
  assert.deepEqual(shown(container), ['light']);
  view().localStorage.removeItem(KEY);
  await dispatchStorage(KEY, null);
  assert.deepEqual(shown(container), ['dark'], 'a choice cleared in another tab falls back to the app theme');
});

test('FR-DEC-011 AC-3 AC-4: another tab clearing the whole storage (a storage event with no key) brings back the app theme', async () => {
  view().localStorage.setItem(KEY, 'light');
  appTheme.applyTheme('dark');
  const container = await renderProbes(1);
  assert.deepEqual(shown(container), ['light']);
  view().localStorage.clear();
  await dispatchStorage(null, null);
  assert.deepEqual(shown(container), ['dark']);
});

test('FR-DEC-011 AC-2: a surface that mounts after a reload starts in the stored choice, not the app theme', async () => {
  view().localStorage.setItem(KEY, 'light');
  appTheme.applyTheme('dark');
  const container = await renderProbes(1);
  assert.deepEqual(shown(container), ['light']);
});

test('FR-DEC-011 AC-2 AC-4 FR-UIDS-020 AC-6: a stored choice holds when the app theme changes later', async () => {
  view().localStorage.setItem(KEY, 'dark');
  appTheme.applyTheme('dark');
  const container = await renderProbes(1);
  await act(async () => { appTheme.applyTheme('light'); });
  await settle();
  assert.deepEqual(shown(container), ['dark']);
});

test('FR-DEC-011 AC-3 AC-4: an app theme change between the first render and the subscription still reaches the surface', async () => {
  const { useDecisionTheme } = await loadHook();
  appTheme.applyTheme('dark');
  function Probe() {
    return h('span', { 'data-probe': '0' }, useDecisionTheme()[0]);
  }
  function ChangeInGap() {
    React.useLayoutEffect(() => { appTheme.applyTheme('light'); }, []);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const flags = globalThis as unknown as Record<string, unknown>;
  flags.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    root.render(h('div', null, h(Probe), h(ChangeInGap)));
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    flags.IS_REACT_ACT_ENVIRONMENT = true;
  }
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  assert.equal(document.documentElement.dataset.theme ?? '', 'light', 'the app theme changed in the gap');
  assert.deepEqual(shown(container), ['light'], 'the surface shows the theme applied in the gap');
});

/** Storage that still reads an older stored dark choice but refuses every write (a full quota). */
const fullOfDark = {
  getItem(key: string): string | null { return key === KEY ? 'dark' : null; },
  setItem(): void { throw new Error('QuotaExceededError'); },
};

test('FR-DEC-011 AC-1 AC-2 AC-3: a choice the storage refused wins over an older stored choice on this page', async () => {
  const theme = await loadTheme();
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    theme.chooseDecisionTheme('light', fullOfDark);
    assert.equal(theme.currentDecisionTheme(fullOfDark, rootWith('dark')), 'light');
  } finally {
    console.warn = warn;
    theme.chooseDecisionTheme('dark', memoryStorage());
  }
});

test('FR-DEC-011 AC-1 AC-2 AC-3: the toggle switches although the storage refuses the write and still holds an older dark', async () => {
  const storageProto = view().Storage.prototype as unknown as Record<string, unknown>;
  const { getItem, setItem } = { getItem: storageProto.getItem, setItem: storageProto.setItem };
  storageProto.getItem = (key: string) => fullOfDark.getItem(key);
  storageProto.setItem = () => { throw new Error('QuotaExceededError'); };
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    appTheme.applyTheme('dark');
    const container = await renderProbes(1);
    assert.deepEqual(shown(container), ['dark']);
    await click(container, '[data-probe="0"]');
    assert.deepEqual(shown(container), ['light'], 'the choice made on this page wins over the stored dark');
    await click(container, '[data-probe="0"]');
    assert.deepEqual(shown(container), ['dark']);
  } finally {
    storageProto.getItem = getItem;
    storageProto.setItem = setItem;
    console.warn = warn;
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark', memoryStorage());
  }
});

/** Makes every write to the page's storage throw, as a full quota does; returns the restore. */
function refuseWrites(): () => void {
  const storageProto = view().Storage.prototype as unknown as Record<string, unknown>;
  const setItem = storageProto.setItem;
  storageProto.setItem = () => { throw new Error('QuotaExceededError'); };
  return () => { storageProto.setItem = setItem; };
}

/** Clicks the probe while the storage refuses the write, so the choice holds on this page only. */
async function clickRefused(container: ParentNode) {
  const restore = refuseWrites();
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    await click(container, '[data-probe="0"]');
  } finally {
    restore();
    console.warn = warn;
  }
}

async function dispatchStorage(key: string | null, newValue: string | null) {
  await act(async () => { view().dispatchEvent(new (view().StorageEvent)('storage', { key, newValue, storageArea: view().localStorage })); });
  await settle();
}

test('FR-DEC-011 AC-4: after a refused write here, a newer choice another tab stores and then a storage clear still reach this tab', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'dark');
    const container = await renderProbes(1);
    assert.deepEqual(shown(container), ['dark']);
    await clickRefused(container);
    assert.deepEqual(shown(container), ['light'], 'the refused choice holds on this page');
    view().localStorage.setItem(KEY, 'dark');
    await dispatchStorage(KEY, 'dark');
    assert.deepEqual(shown(container), ['dark'], 'the choice another tab stored is newer than the refused one');
    await act(async () => { appTheme.applyTheme('light'); });
    await settle();
    assert.deepEqual(shown(container), ['dark'], 'the stored choice wins over the app theme');
    view().localStorage.clear();
    await dispatchStorage(null, null);
    assert.deepEqual(shown(container), ['light'], 'a cleared storage follows the app theme');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark', memoryStorage());
  }
});

test('FR-DEC-011 AC-3 AC-4: after a refused write here, another tab clearing the whole storage brings back the app theme', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'light');
    const container = await renderProbes(1);
    assert.deepEqual(shown(container), ['light']);
    await clickRefused(container);
    assert.deepEqual(shown(container), ['dark'], 'the refused choice holds on this page');
    await act(async () => { appTheme.applyTheme('light'); });
    await settle();
    assert.deepEqual(shown(container), ['dark'], 'the refused choice still wins over the app theme');
    view().localStorage.clear();
    await dispatchStorage(null, null);
    assert.deepEqual(shown(container), ['light'], 'a cleared storage follows the app theme');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark', memoryStorage());
  }
});

/** Unmounts every probe, so no decision surface is on the page. */
async function unmountAll() {
  for (const cleanup of [...mounted]) await cleanup();
}

test('FR-DEC-011 AC-4: a newer choice another tab stores while no surface is mounted ends a choice refused here', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'dark');
    const first = await renderProbes(1);
    assert.deepEqual(shown(first), ['dark']);
    await clickRefused(first);
    assert.deepEqual(shown(first), ['light'], 'the refused choice holds on this page');
    await unmountAll();
    view().localStorage.setItem(KEY, 'dark');
    await dispatchStorage(KEY, 'dark');
    const second = await renderProbes(1);
    assert.deepEqual(shown(second), ['dark'], 'the choice another tab stored is newer than the refused one');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark', memoryStorage());
  }
});

test('FR-DEC-011 AC-3 AC-4: another tab clearing the whole storage while no surface is mounted ends a choice refused here', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'light');
    const first = await renderProbes(1);
    assert.deepEqual(shown(first), ['light']);
    await clickRefused(first);
    assert.deepEqual(shown(first), ['dark'], 'the refused choice holds on this page');
    await unmountAll();
    view().localStorage.clear();
    await dispatchStorage(null, null);
    appTheme.applyTheme('light');
    const second = await renderProbes(1);
    assert.deepEqual(shown(second), ['light'], 'a cleared storage follows the app theme');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark', memoryStorage());
  }
});

test('FR-DEC-011 AC-4: a storage event for another key does not end a choice refused here while a surface is mounted', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'dark');
    const container = await renderProbes(1);
    assert.deepEqual(shown(container), ['dark']);
    await clickRefused(container);
    assert.deepEqual(shown(container), ['light'], 'the refused choice holds on this page');
    view().localStorage.setItem('buildergate.theme', 'light');
    await dispatchStorage('buildergate.theme', 'light');
    assert.deepEqual(shown(container), ['light'], 'only a storage event for the decision key or a cleared storage is newer');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    await act(async () => { chooseDecisionTheme('dark', memoryStorage()); });
  }
});

test('FR-DEC-011 AC-4: a storage event for another key while no surface is mounted does not end a choice refused here', async () => {
  try {
    appTheme.applyTheme('dark');
    view().localStorage.setItem(KEY, 'dark');
    const first = await renderProbes(1);
    assert.deepEqual(shown(first), ['dark']);
    await clickRefused(first);
    assert.deepEqual(shown(first), ['light'], 'the refused choice holds on this page');
    await unmountAll();
    view().localStorage.setItem('buildergate.theme', 'light');
    await dispatchStorage('buildergate.theme', 'light');
    const second = await renderProbes(1);
    assert.deepEqual(shown(second), ['light'], 'only a storage event for the decision key or a cleared storage is newer');
  } finally {
    const { chooseDecisionTheme } = await loadTheme();
    await act(async () => { chooseDecisionTheme('dark', memoryStorage()); });
  }
});

test('FR-DEC-011 AC-4: calling one unsubscribe twice does not stop a later subscriber from hearing another tab', async () => {
  const theme = await loadTheme();
  appTheme.applyTheme('dark');
  const unsubscribeFirst = theme.subscribeDecisionTheme(() => undefined);
  unsubscribeFirst();
  unsubscribeFirst();
  let heard = 0;
  const unsubscribeLater = theme.subscribeDecisionTheme(() => { heard += 1; });
  try {
    view().localStorage.setItem(KEY, 'light');
    await dispatchStorage(KEY, 'light');
    assert.equal(heard, 1, 'the storage event from another tab reached the later subscriber');
  } finally {
    unsubscribeLater();
  }
});

test('FR-DEC-011 AC-4: unsubscribing one of two subscriptions of the same callback leaves the other hearing an in-tab choice and the app theme', async () => {
  const theme = await loadTheme();
  appTheme.applyTheme('dark');
  let heard = 0;
  const onChange = () => { heard += 1; };
  const unsubscribeFirst = theme.subscribeDecisionTheme(onChange);
  const unsubscribeSecond = theme.subscribeDecisionTheme(onChange);
  unsubscribeFirst();
  try {
    theme.chooseDecisionTheme('light', memoryStorage());
    assert.equal(heard, 1, 'the in-tab choice reached the remaining subscription');
    appTheme.applyTheme('light');
    assert.equal(heard, 2, 'the app theme change reached the remaining subscription');
  } finally {
    unsubscribeSecond();
  }
});

// Last in the file: a refused write leaves a page-wide choice, which the finally below replaces with a stored one.
test('FR-DEC-011 AC-2 AC-3: with blocked storage a surface follows the app theme live, and a choice still holds for every surface of the page', async () => {
  const storageProto = view().Storage.prototype as unknown as Record<string, unknown>;
  const { getItem, setItem } = { getItem: storageProto.getItem, setItem: storageProto.setItem };
  storageProto.getItem = () => { throw new Error('storage blocked'); };
  storageProto.setItem = () => { throw new Error('storage blocked'); };
  const warn = console.warn;
  console.warn = () => undefined;
  try {
    appTheme.applyTheme('dark');
    const first = await renderProbes(1);
    assert.deepEqual(shown(first), ['dark']);
    await act(async () => { appTheme.applyTheme('light'); });
    await settle();
    assert.deepEqual(shown(first), ['light'], 'nothing chosen: the app theme, live');
    await click(first, '[data-probe="0"]');
    assert.deepEqual(shown(first), ['dark'], 'the toggle works although the storage refused it');
    const second = await renderProbes(1);
    assert.deepEqual(shown(second), ['dark'], 'a surface opened later on the page takes the choice');
  } finally {
    storageProto.getItem = getItem;
    storageProto.setItem = setItem;
    console.warn = warn;
    const { chooseDecisionTheme } = await loadTheme();
    chooseDecisionTheme('dark');
  }
});
