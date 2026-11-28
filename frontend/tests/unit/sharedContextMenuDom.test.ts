// FR-ARCH-001: the shared ContextMenu's child menus on a desktop viewport, rendered under jsdom. Run with tsx and the asset stub loader, as test:unit:git-viewer does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { React, act, cleanupAll, fire, keyDown, render, settle, view } from './msgrDomHarness.ts';

const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');

test.afterEach(cleanupAll);

const rootMenu = () => document.querySelector('.context-menu:not(.context-submenu)');
const childMenu = () => document.querySelector('.context-submenu');
const labelsOf = (menu: Element | null) => Array.from(menu?.querySelectorAll(':scope > [role="menuitem"] > .context-menu-label') ?? []).map((label) => label.textContent);
const row = (label: string) => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]')).find((item) => item.querySelector('.context-menu-label')?.textContent === label)!;

async function openMenu() {
  const picked: string[] = [];
  await render(React.createElement(ContextMenu, {
    position: { x: 20, y: 20 },
    onClose: () => picked.push('closed'),
    items: [
      { label: 'Move to', children: [{ label: "kim's PC", onClick: () => picked.push('kim') }, { label: "park's PC", onClick: () => picked.push('park') }] },
      { label: 'Copy name', onClick: () => picked.push('copy') },
    ],
  }));
  return picked;
}

// @req FR-ARCH-001 AC-1
test('FR-ARCH-001 AC-1: hovering a parent item opens its child menu while the parent menu stays visible', async () => {
  await openMenu();
  assert.equal(view().matchMedia('(max-width: 640px)').matches, false, 'a desktop viewport');
  assert.deepEqual(labelsOf(rootMenu()), ['Move to', 'Copy name']);
  assert.equal(childMenu(), null);

  await fire(row('Move to'), new (view().MouseEvent)('mouseover', { bubbles: true, relatedTarget: document.body }));
  await settle(350);
  assert.deepEqual(labelsOf(childMenu()), ["kim's PC", "park's PC"], 'the child menu opened');
  assert.deepEqual(labelsOf(rootMenu()), ['Move to', 'Copy name'], 'the parent menu is still shown');
  assert.equal(row('Move to').getAttribute('aria-expanded'), 'true');
});

// @req FR-ARCH-001 AC-1
test('FR-ARCH-001 AC-1: activating a parent item by click, Enter or Right opens its child menu and keeps the parent', async () => {
  const picked = await openMenu();
  await act(async () => { row('Move to').click(); });
  await settle(20);
  assert.deepEqual(labelsOf(childMenu()), ["kim's PC", "park's PC"]);
  assert.ok(rootMenu(), 'the parent menu is still shown');
  assert.deepEqual(picked, [], 'opening a child menu runs nothing and closes nothing');

  await keyDown(row("kim's PC"), 'ArrowLeft');
  assert.equal(childMenu(), null, 'Left goes back to the parent');
  for (const key of ['Enter', 'ArrowRight']) {
    await keyDown(row('Move to'), key);
    await settle(20);
    assert.deepEqual(labelsOf(childMenu()), ["kim's PC", "park's PC"], `${key} opens the child menu`);
    assert.ok(rootMenu(), `${key}: the parent menu is still shown`);
    assert.equal(document.activeElement, row("kim's PC"), `${key}: the child menu takes the focus`);
    await keyDown(row("kim's PC"), 'ArrowLeft');
  }

  await act(async () => { row('Move to').click(); });
  await settle(20);
  await act(async () => { row("park's PC").click(); });
  assert.deepEqual(picked, ['park', 'closed'], 'a child item runs and closes the menu');
});

// B-FND-003
// @req FR-ARCH-001 AC-5
test('FR-ARCH-001 AC-5: a disabled leaf without an action is shown dimmed with its reason and cannot be activated', async () => {
  const picked: string[] = [];
  await render(React.createElement(ContextMenu, {
    position: { x: 20, y: 20 },
    onClose: () => picked.push('closed'),
    items: [
      { label: 'No changes', disabled: true, description: 'Nothing to commit' },
      { label: 'Run', onClick: () => picked.push('run') },
    ],
  }));
  const disabled = Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'))
    .find((item) => item.querySelector('.context-menu-label-main')?.textContent === 'No changes');
  assert.equal(disabled !== undefined, true, 'the disabled item is listed');
  assert.equal(disabled!.getAttribute('aria-disabled'), 'true');
  assert.equal(disabled!.classList.contains('disabled'), true, 'drawn dimmed');
  assert.equal(disabled!.querySelector('.context-menu-description')?.textContent, 'Nothing to commit', 'with its reason');

  await act(async () => { disabled!.click(); });
  await keyDown(disabled!, 'Enter');
  await keyDown(disabled!, ' ');
  await settle(20);
  assert.deepEqual(picked, [], 'click, Enter and Space run nothing and close nothing');
  assert.equal(rootMenu() !== null, true, 'the menu stays open');
});
