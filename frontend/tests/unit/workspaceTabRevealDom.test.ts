// FR-UIDS-024 AC-2: the active tab stays in view when a tab's name changes, rendered under jsdom with a made-up layout.
// Runs through test:unit:side-dock (tsx + asset stubs).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');

const STRIP_WIDTH = 300;
const WIDTH_PER_LETTER = 10;

/** A strip 300px wide whose tabs are 10px per letter of their name. `arrive` false: a smooth scroll that has not moved yet. */
async function openStrip(names: string[], firstActive: number) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  let shown = names;
  let active = firstActive;
  const scroll = { left: 0, target: 0, calls: 0, arrive: true };
  const isStrip = (el: Element) => el.classList.contains('workspace-tabbar');
  const width = (index: number) => shown[index].length * WIDTH_PER_LETTER;
  const proto = window.HTMLElement.prototype;
  const saved = ['clientWidth', 'scrollLeft', 'scrollTo', 'getBoundingClientRect'].map((key) => [key, Object.getOwnPropertyDescriptor(proto, key)] as const);
  Object.defineProperty(proto, 'clientWidth', { configurable: true, get(this: HTMLElement) { return isStrip(this) ? STRIP_WIDTH : 0; } });
  Object.defineProperty(proto, 'scrollLeft', { configurable: true, get(this: HTMLElement) { return isStrip(this) ? scroll.left : 0; }, set(value: number) { scroll.left = value; } });
  Object.defineProperty(proto, 'scrollTo', { configurable: true, value(options: { left: number }) { scroll.calls += 1; scroll.target = options.left; if (scroll.arrive) scroll.left = options.left; } });
  Object.defineProperty(proto, 'getBoundingClientRect', { configurable: true, value(this: HTMLElement) {
    const index = this.dataset.tabId === undefined ? -1 : Number(this.dataset.tabId);
    const left = index < 0 ? 0 : shown.slice(0, index).reduce((sum, _, i) => sum + width(i), 0) - scroll.left;
    const size = index < 0 ? STRIP_WIDTH : width(index);
    return { left, right: left + size, width: size, top: 0, bottom: 36, height: 36, x: left, y: 0, toJSON: () => ({}) };
  } });
  const draw = () => act(async () => {
    root.render(React.createElement(WorkspaceTabBar, {
      tabs: shown.map((name, sortOrder) => ({
        id: String(sortOrder), sessionId: `s${sortOrder}`, name, colorIndex: 0, cwd: '/work', status: 'idle',
        createdAt: '2026-12-01T00:00:00.000Z', sortOrder, workspaceId: 'w1', shellType: 'bash',
      })) as never[],
      activeTabId: String(active), maxTabs: 8, compact: true,
      onSelectTab: () => {}, onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
    }));
  });
  await draw();
  return {
    scroll,
    rename: async (index: number, name: string) => { shown = shown.map((old, i) => (i === index ? name : old)); await draw(); },
    pick: async (index: number) => { active = index; await draw(); },
    /** What the browser reports when the user moves the strip, and where the strip then is. */
    moveByUser: (input: 'swipe' | 'wheel' | 'scrollbar', left: number) => {
      const bar = container.querySelector('.workspace-tabbar')!;
      if (input === 'swipe') bar.querySelector('[data-tab-id]')!.dispatchEvent(new window.Event('touchmove', { bubbles: true }));
      else if (input === 'wheel') bar.dispatchEvent(new window.WheelEvent('wheel', { bubbles: true, deltaX: -50 }));
      else bar.dispatchEvent(new window.Event('pointerdown', { bubbles: true }));
      scroll.left = left;
      scroll.target = left;
      bar.dispatchEvent(new window.Event('scroll'));
    },
    find: (selector: string) => Array.from(container.ownerDocument.querySelectorAll<HTMLElement>(selector)),
    hiddenPart: () => {
      const left = shown.slice(0, active).reduce((sum, _, i) => sum + width(i), 0);
      return Math.max(0, left + width(active) - (scroll.target + STRIP_WIDTH), scroll.target - left);
    },
    cleanup: async () => {
      await act(async () => { root.unmount(); container.remove(); });
      for (const [key, descriptor] of saved) { if (descriptor) Object.defineProperty(proto, key, descriptor); else delete (proto as unknown as Record<string, unknown>)[key]; }
    },
  };
}

test('FR-UIDS-024 AC-2: a tab in front that grows when its title arrives is shown whole again', async () => {
  const strip = await openStrip(['one-long-name', 'two-long-name', 'new'], 2);
  await strip.rename(2, 'user@host:~/work');
  assert.equal(strip.hiddenPart(), 0);
  await strip.cleanup();
});

test('FR-UIDS-024 AC-2: a tab in front that a neighbour pushes out is shown whole again', async () => {
  const strip = await openStrip(['one', 'two', 'three'], 2);
  await strip.rename(0, 'a-name-of-twenty-eight-chars');
  assert.equal(strip.hiddenPart(), 0);
  await strip.cleanup();
});

test('FR-UIDS-024 AC-2: a title that arrives while the strip is still moving to the tab is followed too', async () => {
  const strip = await openStrip(['one-long-name', 'two-long-name', 'new-tab'], 2);
  strip.scroll.left = 0;
  strip.scroll.arrive = false;
  await strip.rename(2, 'user@host:~/work');
  assert.equal(strip.hiddenPart(), 0);
  await strip.cleanup();
});

test('FR-UIDS-024 AC-2: a tab cut off after its rename, when the narrow input had pulled the strip back, is shown whole again', async () => {
  const strip = await openStrip(['one-long-name', 'two-long-name', 'three-long-name'], 2);
  strip.scroll.left = 0;
  strip.scroll.target = 0;
  await strip.rename(2, 'three-other-name');
  assert.equal(strip.hiddenPart(), 0);
  await strip.cleanup();
});

test('FR-UIDS-024 AC-2: with the first tab in front, titles that keep changing never move the strip', async () => {
  const strip = await openStrip(['first', 'two-long-name', 'three-long-name', 'four-long-name'], 0);
  const calls = strip.scroll.calls;
  await strip.rename(0, 'first-a');
  assert.equal(strip.scroll.calls, calls);
  await strip.cleanup();
});

for (const input of ['swipe', 'wheel', 'scrollbar'] as const) {
  test(`FR-UIDS-024 AC-2: a strip the user moved by ${input} stays there while names change, until a tab is picked`, async () => {
    const strip = await openStrip(['one-long-name', 'two-long-name', 'three-long-name', 'four-long-name'], 3);
    strip.moveByUser(input, 0);
    const calls = strip.scroll.calls;
    await strip.rename(3, 'four-longer-name');
    await strip.rename(0, 'one-longer-name');
    assert.equal(strip.scroll.left, 0);
    assert.equal(strip.scroll.calls, calls);
    await strip.pick(2);
    assert.equal(strip.hiddenPart(), 0);
    await strip.rename(2, 'three-much-longer-name');
    assert.equal(strip.hiddenPart(), 0);
    await strip.cleanup();
  });
}

test('FR-UIDS-024 AC-2: a strip the user moved and brought back to the tab in front follows it again', async () => {
  const strip = await openStrip(['one-long-name', 'two-long-name', 'three-long-name'], 2);
  const home = strip.scroll.left;
  strip.moveByUser('swipe', 0);
  strip.moveByUser('swipe', home);
  await strip.rename(2, 'three-much-longer-name');
  assert.equal(strip.hiddenPart(), 0);
  await strip.cleanup();
});

for (const place of ['the strip', 'the terminal list'] as const) {
  test(`FR-UIDS-024 AC-7: picking the tab already in front from ${place} brings the strip back to it`, async () => {
    const strip = await openStrip(['one-long-name', 'two-long-name', 'three-long-name', 'four-long-name'], 3);
    strip.moveByUser('swipe', 0);
    if (place === 'the terminal list') await act(async () => { strip.find('.workspace-tabbar-list')[0].click(); });
    const target = place === 'the strip'
      ? strip.find('[data-tab-id="3"]')[0]
      : strip.find('.terminal-list-sheet-items button').find((button) => button.textContent?.includes('four-long-name'))!;
    await act(async () => { target.click(); });
    assert.equal(strip.hiddenPart(), 0);
    await strip.cleanup();
  });
}

test('FR-UIDS-029 AC-2: a finger that moves scrolls the strip, and once the hold picked the tab up it drags', async () => {
  const strip = await openStrip(['one', 'two', 'three'], 0);
  const tab = strip.find('[data-tab-id="0"]')[0];
  const move = () => { const event = new window.Event('touchmove', { bubbles: true, cancelable: true }); tab.dispatchEvent(event); return event.defaultPrevented; };
  await act(async () => { tab.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, button: 0, clientX: 5, clientY: 5 })); });
  assert.equal(move(), false);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 350)); });
  assert.equal(move(), true);
  await act(async () => { window.dispatchEvent(new window.MouseEvent('pointerup', { clientX: 5, clientY: 5 })); });
  assert.equal(move(), false);
  await strip.cleanup();
});
