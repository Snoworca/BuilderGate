import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  TOUCH_HOLD_MENU_MS,
  TOUCH_HOLD_SLOP_PX,
  createTouchHoldTracker,
  type TouchHoldScheduler,
} from '../../src/hooks/touchHoldMenu.ts';

// FR-UIDS-029 (#313): iOS Safari raises no contextmenu on a long press, so a workspace or tab
// held still opens its menu by a timer of our own, and the phone lists get a "more" button.

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

/** A clock the test moves by hand. */
function manualScheduler(): TouchHoldScheduler & { advance: (ms: number) => void; pending: () => number } {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    set(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clear(handle) {
      timers.delete(handle as number);
    },
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.fn();
        }
      }
    },
    pending: () => timers.size,
  };
}

function tracker() {
  const scheduler = manualScheduler();
  const holds: Array<{ x: number; y: number }> = [];
  const hold = createTouchHoldTracker((point) => holds.push(point), { scheduler });
  return { scheduler, holds, hold };
}

test('FR-UIDS-029 AC-1: the hold opens after about half a second and the slop is a few pixels', () => {
  assert.equal(TOUCH_HOLD_MENU_MS, 500);
  assert.equal(TOUCH_HOLD_SLOP_PX, 8);
});

test('FR-UIDS-029 AC-1: a touch held still for 500 ms fires once, at the touch point, and swallows the release', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 40, y: 60 });
  scheduler.advance(499);
  assert.equal(holds.length, 0, 'not before 500 ms');
  scheduler.advance(1);
  assert.deepEqual(holds, [{ x: 40, y: 60 }]);
  assert.equal(hold.isHeld(), true);
  assert.equal(hold.end(), true, 'the release after a hold must not select');
  assert.equal(hold.isHeld(), false);
});

test('FR-UIDS-029 AC-1: a short tap fires nothing and lets the release through', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 0, y: 0 });
  scheduler.advance(200);
  assert.equal(hold.end(), false);
  scheduler.advance(1000);
  assert.equal(holds.length, 0);
  assert.equal(scheduler.pending(), 0, 'the timer is cleared on release');
});

test('FR-UIDS-029 AC-2: moving past the slop before the hold cancels it, so a drag or scroll goes on', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 100, y: 100 });
  scheduler.advance(350);
  hold.move({ x: 100, y: 109 });
  scheduler.advance(500);
  assert.equal(holds.length, 0);
  assert.equal(hold.end(), false);
});

test('FR-UIDS-029 AC-2: a wobble within the slop still opens the menu', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 100, y: 100 });
  hold.move({ x: 105, y: 106 });
  scheduler.advance(500);
  assert.equal(holds.length, 1);
});

test('FR-UIDS-029 AC-2: a second finger is a pinch, not a hold', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 0, y: 0 }, 2);
  scheduler.advance(600);
  assert.equal(holds.length, 0);
  hold.start({ x: 0, y: 0 });
  hold.move({ x: 0, y: 0 }, 2);
  scheduler.advance(600);
  assert.equal(holds.length, 0);
});

test('FR-UIDS-029 AC-2: a new touch restarts the clock', () => {
  const { scheduler, holds, hold } = tracker();
  hold.start({ x: 0, y: 0 });
  scheduler.advance(400);
  hold.start({ x: 5, y: 5 });
  scheduler.advance(400);
  assert.equal(holds.length, 0);
  scheduler.advance(100);
  assert.deepEqual(holds, [{ x: 5, y: 5 }]);
});

test('FR-UIDS-029 AC-1: the workspace row and the tab bar take the hold, release first, then the double tap', () => {
  for (const [path, name] of [
    ['components/Workspace/WorkspaceItem.tsx', 'itemHold'],
    ['components/Workspace/WorkspaceTabBar.tsx', 'tabHold'],
  ] as const) {
    const source = read(path);
    assert.match(source, /useTouchHoldMenu\(/, path);
    // Movement comes from touch pointers, so the scrolling strip keeps no touchmove (FR-ARCH-011 AC-5).
    assert.match(source, new RegExp(`onPointerMove=\\{${name}\\.onPointerMove\\}`), path);
    assert.match(source, new RegExp(`onPointerCancel=\\{${name}\\.onPointerCancel\\}`), path);
    assert.doesNotMatch(source, /onTouchMove/, path);
    assert.match(source, new RegExp(`onTouchCancel=\\{${name}\\.onTouchCancel\\}`), path);
    assert.match(source, new RegExp(`if \\(!${name}\\.onTouchEnd\\(event\\)\\) [a-zA-Z]+DoubleTap\\.onTouchEnd\\(event\\)`), path);
    assert.match(source, /@req FR-UIDS-029 AC-1/, path);
  }
  const hook = read('hooks/useTouchHoldMenu.ts');
  assert.match(hook, /if \(held\) e\.preventDefault\(\)/, 'the release after a hold raises no click');
});

test('FR-UIDS-029 AC-2: the hold disarms a drag the reorder hook already picked up', () => {
  const drag = read('hooks/useDragReorder.ts');
  assert.match(drag, /cancel: \(\) => void;/);
  assert.match(read('components/Workspace/WorkspaceTabBar.tsx'), /drag\.cancel\(\);/);
  assert.match(read('components/Workspace/WorkspaceItem.tsx'), /onCancelDrag\?\.\(\);/);
  assert.match(read('components/Workspace/WorkspaceSidebar.tsx'), /onCancelDrag=\{drag\.cancel\}/);
});

test('FR-UIDS-029 AC-6: a mouse right click still opens the menu where it was clicked', () => {
  assert.match(read('components/Workspace/WorkspaceItem.tsx'), /onContextMenu=\{\(e\) => \{ e\.preventDefault\(\); ctx\.open\(e\.clientX, e\.clientY, workspace\.id\); \}\}/);
  assert.match(read('components/Workspace/WorkspaceTabBar.tsx'), /onContextMenu=\{\(e\) => \{ e\.preventDefault\(\); ctx\.open\(e\.clientX, e\.clientY, tab\.id\); \}\}/);
});

/** The declarations of `selector` inside the `(pointer: coarse)` media blocks of `css`. */
function coarseRule(css: string, selector: string): string {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  const head = /@media([^{]*)\{/g;
  let match: RegExpExecArray | null;
  while ((match = head.exec(plain)) !== null) {
    let depth = 1;
    let i = head.lastIndex;
    while (i < plain.length && depth > 0) {
      if (plain[i] === '{') depth += 1;
      else if (plain[i] === '}') depth -= 1;
      i += 1;
    }
    if (!/pointer:\s*coarse/.test(match[1])) continue;
    const body = plain.slice(head.lastIndex, i - 1);
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    for (const rule of body.matchAll(new RegExp(`(?<=^|[},])\\s*[^{}]*${escaped}[^{}]*\\{([^}]*)\\}`, 'g'))) out.push(rule[1]);
  }
  return out.join(';');
}

test('FR-UIDS-029 AC-5: on a touch screen the rows and tabs raise no iOS selection, magnifier or callout', () => {
  const rows = coarseRule(read('components/Workspace/Workspace.css'), '.workspace-item');
  const tabs = coarseRule(read('components/Workspace/WorkspaceTabBar.css'), '.workspace-tab');
  for (const [name, rule] of [['row', rows], ['tab', tabs]] as const) {
    assert.match(rule, /-webkit-touch-callout:\s*none/, name);
    assert.match(rule, /-webkit-user-select:\s*none/, name);
    assert.match(rule, /(?:^|[;\s])user-select:\s*none/, name);
  }
});

test('FR-UIDS-029 AC-3 AC-4: the more buttons are at least a fingertip square', () => {
  const rows = read('components/Workspace/Workspace.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(rows, /\.workspace-item-more\s*\{[^}]*min-width:\s*var\(--ctl-touch\)[^}]*min-height:\s*var\(--ctl-touch\)/);
  const sheet = read('components/Workspace/TerminalListSheet.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(sheet, /\.terminal-list-sheet-more\s*\{[^}]*min-width:\s*var\(--ctl-touch\)[^}]*min-height:\s*var\(--ctl-touch\)/);
});

test('FR-UIDS-029 AC-3: only the phone drawer asks for the row buttons', () => {
  assert.match(read('App.tsx'), /rowMenuButtons=\{isMobile\}/);
  assert.match(read('components/Workspace/WorkspaceSidebar.tsx'), /moreButton=\{rowMenuButtons && !collapsed\}/);
});

test('FR-UIDS-029 AC-2: a finger that moves cancels the hold even when no pointermove reaches the item', () => {
  // Measured 2026-12-01: a touch dragged 48 px across a tab still opened its menu, because the drag-reorder
  // handling kept touch pointermove from reaching the tab. The hook also reads the finger from a passive
  // document touchmove (passive, so the strip still scrolls; FR-ARCH-011 AC-5) for the life of one press.
  const hook = read('hooks/useTouchHoldMenu.ts');
  assert.match(hook, /addEventListener\('touchmove',[^;]*\{ passive: true \}\)/);
  assert.match(hook, /removeEventListener\('touchmove'/);
});

test('FR-UIDS-029 AC-7: the phone sheet names the workspace or tab whose menu it is', () => {
  // Measured 2026-12-01: both sheets read the generic "Menu", so a held tab and a held workspace looked alike.
  const item = read('components/Workspace/WorkspaceItem.tsx');
  assert.match(item, /<ContextMenu[^>]*title=\{workspace\.name\}/s);
  const tabBar = read('components/Workspace/WorkspaceTabBar.tsx');
  assert.match(tabBar, /<ContextMenu[^>]*title=\{menuTab && \(compact \? mobileTabLabel\(menuTab, tabLabelMode\) : menuTab\.name\)\}/s);
});
