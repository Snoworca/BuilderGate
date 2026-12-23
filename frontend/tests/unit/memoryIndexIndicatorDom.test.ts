// FR-MEM-022: the memory index indicator at the left end of the header's right-hand icons, rendered
// under jsdom. Time is a fake clock passed to the component, so the 3-second and 0.2-second edges
// are tested exactly. docs/design/memory-search-indexing.html (recommended layout A).
// Runs through test:unit:memory-index (tsx + asset stubs).
// @req FR-MEM-022
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const css = readFileSync(new URL('../../src/components/MemoryIndex/MemoryIndexIndicator.css', import.meta.url), 'utf8');
const uiCss = readFileSync(new URL('../../src/components/ui/ui.css', import.meta.url), 'utf8');
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { MemoryIndexIndicator } = await import('../../src/components/MemoryIndex/MemoryIndexIndicator.tsx');
const { createMemorySearchStore } = await import('../../src/components/MemoryIndex/memorySearchStore.ts');
const { Header } = await import('../../src/components/Header/Header.tsx');
type Store = ReturnType<typeof createMemorySearchStore>;

/** A clock the test moves by hand; timers fire in order inside act(). */
function fakeClock(start = 10_000) {
  let now = start;
  const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
  return {
    now: () => now,
    after(ms: number, run: () => void) {
      const timer = { at: now + ms, run, live: true };
      timers.push(timer);
      return () => { timer.live = false; };
    },
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.live && t.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        now = due.at;
        due.live = false;
        await act(async () => { due.run(); });
      }
      now = end;
    },
  };
}
type Clock = ReturnType<typeof fakeClock>;

const statusOf = (state: string, busyElapsedMs: number | null, progress: { done: number; total: number } | null = null) => ({
  state, analyzer: 'kiwi', progress, since: '2026-11-30T00:00:00.000Z',
  busySince: busyElapsedMs === null ? null : '2026-11-30T00:00:00.000Z', busyElapsedMs, reason: null,
}) as never;

const mounted: Array<() => Promise<void>> = [];
test.afterEach(async () => { for (const cleanup of mounted.splice(0)) await cleanup(); });

async function render(clock: Clock = fakeClock(), onOpen: () => void = () => {}) {
  const store: Store = createMemorySearchStore();
  store.set({ received: null, connected: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(React.createElement(MemoryIndexIndicator, { store, clock, onOpen })); });
  mounted.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  /** The server's answer arriving now, on this screen's clock. */
  const receive = async (state: string, busyElapsedMs: number | null, progress: { done: number; total: number } | null = null) => {
    await act(async () => { store.set({ ...store.get(), received: { status: statusOf(state, busyElapsedMs, progress), receivedAt: clock.now() } }); });
  };
  const setConnected = async (connected: boolean) => { await act(async () => { store.set({ ...store.get(), connected }); }); };
  return {
    container, clock, receive, setConnected,
    pill: () => container.querySelector('.memory-index-pill') as HTMLElement | null,
    body: () => container.querySelector('.memory-index-body') as HTMLElement | null,
    live: () => container.querySelector('[role="status"]') as HTMLElement | null,
  };
}

// @req FR-MEM-022 AC-4 AC-7
test('FR-MEM-022 AC-4 AC-7: nothing is drawn when idle, ready, failed, unavailable, disabled or before the first read', async () => {
  const view = await render();
  await view.clock.advance(5000);
  assert.equal(view.pill(), null, 'before the first read');
  for (const state of ['idle', 'ready', 'failed', 'unavailable', 'disabled']) {
    await view.receive(state, null);
    await view.clock.advance(5000);
    assert.equal(view.pill(), null, state);
    assert.equal(view.live()?.textContent, '', 'the live region is there but empty');
  }
  assert.ok(view.live()?.classList.contains('ui-visually-hidden'), 'hidden from sight with the shared class');
  assert.match(uiCss, /\.ui-visually-hidden\s*\{[^}]*clip:/u);
});

// @req FR-MEM-022 AC-2 AC-5 AC-6
test('FR-MEM-022 AC-2 AC-5 AC-6: past 3 s it shows at once - a progress bar inside a button that opens the memory window and takes no focus by itself', async () => {
  let opened = 0;
  const view = await render(fakeClock(), () => { opened += 1; });
  const before = document.activeElement;
  await view.receive('starting', 3500);
  await view.clock.advance(0);
  const pill = view.pill();
  assert.ok(pill, 'shown');
  assert.equal(pill.tagName, 'SPAN');
  const button = pill.closest('button');
  assert.equal(document.activeElement === before, true, 'appearing moves no focus');
  assert.equal(button?.tabIndex, 0, 'in Tab order');
  assert.equal(button?.closest('[aria-modal]') === null, true);
  await act(async () => { button?.click(); });
  assert.equal(opened, 1);
  assert.equal(button?.getAttribute('aria-label'), en['memory.indexStatus.open']);
  assert.equal(pill.getAttribute('role'), 'progressbar');
  assert.equal(pill.getAttribute('aria-label'), en['memory.indexStatus.preparing']);
  assert.equal(pill.hasAttribute('aria-valuenow'), false, 'no progress: indeterminate');
  assert.equal(pill.querySelector('.memory-index-label')?.textContent, en['memory.indexStatus.preparing']);
  assert.equal(pill.querySelector('.memory-index-percent'), null);
  assert.ok(pill.querySelector('.ui-spinner'), 'a spinning ring');
  const described = document.getElementById(pill.getAttribute('aria-describedby') ?? '');
  assert.ok(described?.textContent?.includes(en['memory.indexStatus.explain']), 'described by the tooltip text');
  assert.equal(view.live()?.textContent, en['memory.indexStatus.preparing'], 'announced once');
  assert.equal(ko['memory.indexStatus.preparing'], '기억 색인을 준비하는 중');
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: under 3 s it shows exactly when busyElapsedMs plus the time since arrival reaches 3 s', async () => {
  const view = await render();
  await view.receive('loading', 2000);
  await view.clock.advance(999);
  assert.equal(view.pill(), null, '2999 ms');
  await view.clock.advance(1);
  assert.ok(view.pill(), '3000 ms');
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: moving from starting to indexing keeps counting from the server\'s busy period', async () => {
  const view = await render();
  await view.receive('starting', 0);
  await view.clock.advance(1500);
  await view.receive('indexing', 2500, { done: 0, total: 10 });
  await view.clock.advance(499);
  assert.equal(view.pill(), null);
  await view.clock.advance(1);
  assert.ok(view.pill());
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: a busy period that ends before 3 s never shows anything', async () => {
  const view = await render();
  await view.receive('starting', 0);
  let appeared = false;
  const observer = new (document.defaultView as Window & typeof globalThis).MutationObserver(() => { if (view.pill()) appeared = true; });
  observer.observe(view.container, { childList: true, subtree: true });
  await view.clock.advance(2999);
  await view.receive('ready', null);
  await view.clock.advance(10_000);
  observer.disconnect();
  assert.equal(appeared, false);
  assert.equal(view.live()?.textContent, '');
});

// @req FR-MEM-022 AC-3
test('FR-MEM-022 AC-3: while indexing the pill holds only the percent; the tooltip holds done / total', async () => {
  const view = await render();
  await view.receive('indexing', 5000, { done: 6200, total: 20_000 });
  await view.clock.advance(0);
  const pill = view.pill()!;
  assert.equal(pill.querySelector('.memory-index-percent')?.textContent, '31%');
  assert.equal(pill.getAttribute('aria-valuemin'), '0');
  assert.equal(pill.getAttribute('aria-valuemax'), '20000');
  assert.equal(pill.getAttribute('aria-valuenow'), '6200');
  const tip = view.container.querySelector('[role="tooltip"]')?.textContent ?? '';
  assert.ok(tip.includes('6,200 of 20,000 items analyzed'), tip);
  assert.equal(pill.textContent?.includes('20,000'), false, 'the count is not in the pill');
  await view.receive('indexing', 6000, { done: 12_400, total: 20_000 });
  await view.clock.advance(0);
  assert.equal(view.pill()?.querySelector('.memory-index-percent')?.textContent, '62%', 'each event updates it');
  assert.equal(view.body()?.classList.contains('is-fading'), false);
});

// @req FR-MEM-022 AC-4
test('FR-MEM-022 AC-4: on ready it fades for 0.2 s still showing what it showed, then is gone', async () => {
  const view = await render();
  await view.receive('indexing', 9000, { done: 31, total: 100 });
  await view.clock.advance(0);
  await view.receive('ready', null);
  await view.clock.advance(0);
  assert.equal(view.body()?.classList.contains('is-fading'), true, 'fading');
  assert.equal(view.pill()?.querySelector('.memory-index-percent')?.textContent, '31%', 'the last busy face, not a blank one');
  assert.ok(view.pill()?.querySelector('.memory-index-ring'));
  assert.ok(view.body()?.querySelector('[role="tooltip"]'), 'the tooltip fades with it');
  await view.clock.advance(199);
  assert.ok(view.pill(), 'still fading at 199 ms');
  await view.clock.advance(1);
  assert.equal(view.pill(), null, 'gone at 200 ms');
  assert.equal(view.live()?.textContent, '', 'leaving is not announced');
});

// @req FR-MEM-022 AC-2 AC-4
test('FR-MEM-022 AC-2 AC-4: busy again while fading comes back at once and stays', async () => {
  const view = await render();
  await view.receive('indexing', 9000, { done: 1, total: 2 });
  await view.clock.advance(0);
  await view.receive('ready', null);
  await view.clock.advance(100);
  assert.equal(view.body()?.classList.contains('is-fading'), true);
  await view.receive('starting', 4000);
  await view.clock.advance(0);
  assert.equal(view.body()?.classList.contains('is-fading'), false);
  await view.clock.advance(1000);
  assert.ok(view.pill(), 'it stays');
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: while the socket is down nothing is shown; back up, it shows again', async () => {
  const view = await render();
  await view.receive('indexing', 9000, { done: 1, total: 2 });
  await view.clock.advance(0);
  await view.setConnected(false);
  await view.clock.advance(200);
  assert.equal(view.pill(), null, 'hidden while disconnected');
  await view.clock.advance(60_000);
  assert.equal(view.pill(), null, 'no timer brings it back on old news');
  await view.setConnected(true);
  await view.clock.advance(0);
  assert.ok(view.pill());
});

// @req FR-MEM-022 AC-7
test('FR-MEM-022 AC-7: the header draws the indicator first on the right, and not at all in the mobile layout', async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  mounted.push(async () => { await act(async () => { root.unmount(); }); container.remove(); });
  const draw = async (isMobile: boolean) => {
    const marker = React.createElement('span', { 'data-testid': 'memory-marker' });
    await act(async () => {
      root.render(React.createElement(Header, { isMobile, onLogout: () => {}, onOpenSettings: () => {}, onOpenFileExplorer: () => {}, memoryIndexIndicator: marker }));
    });
  };
  await draw(false);
  const right = container.querySelector('.header-right')!;
  assert.equal(right.firstElementChild?.getAttribute('data-testid'), 'memory-marker');
  assert.equal(right.children[1]?.getAttribute('aria-label'), en['header.fileExplorer'], 'the file explorer button follows it');
  await draw(true);
  assert.equal(container.querySelector('[data-testid="memory-marker"]'), null, 'no room on a phone header (FR-UIDS-011)');
});

function mediaBlock(query: string): string {
  const start = css.indexOf(`@media ${query}`);
  assert.ok(start >= 0, `no @media ${query} block`);
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') { depth -= 1; if (depth === 0) return css.slice(start, i + 1); }
  }
  throw new Error('unclosed media block');
}
function rule(block: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, 'u').exec(block);
  assert.ok(match, `no rule for ${selector}`);
  return match[1];
}

// @req FR-MEM-022 AC-4 AC-5 AC-7
test('FR-MEM-022 AC-4 AC-5 AC-7: below 1200 px only the ring; it fades in over 0.16 s and out over 0.2 s, tooltip with it', () => {
  assert.match(rule(mediaBlock('(width < 1200px)'), '.memory-index-label, .memory-index-percent'), /display:\s*none/u);
  assert.equal(css.includes('340px'), false, 'the phone rule is the mobile layout, drawn by nobody');
  assert.match(rule(css, '.memory-index-open'), /cursor:\s*pointer/u);
  const body = rule(css, '.memory-index-body');
  assert.match(body, /transition:\s*opacity 0\.2s/u);
  assert.match(body, /animation:\s*memory-index-in 0\.16s/u);
  assert.match(rule(css, '.memory-index-body.is-fading'), /opacity:\s*0/u);
  const reduced = rule(mediaBlock('(prefers-reduced-motion: reduce)'), '.memory-index-body');
  assert.match(reduced, /transition:\s*none/u);
  assert.match(reduced, /animation:\s*none/u);
});
