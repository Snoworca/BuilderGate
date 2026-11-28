import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isContextMenuKey,
  MAX_CONTEXT_MENU_DEPTH,
  normalizeContextMenuItems,
} from '../../src/components/ContextMenu/contextMenuModel.ts';
import type { ContextMenuItem } from '../../src/components/ContextMenu/ContextMenu.tsx';

function action(label: string, children?: ContextMenuItem[]): ContextMenuItem {
  return {
    label,
    onClick: () => undefined,
    children,
  };
}

test('normalizeContextMenuItems keeps level 5 and strips level 6 children with diagnostics', () => {
  const diagnostics: string[] = [];
  const items = normalizeContextMenuItems([
    action('L1', [
      action('L2', [
        action('L3', [
          action('L4', [
            action('L5', [
              action('L6'),
            ]),
          ]),
        ]),
      ]),
    ]),
  ], {
    onDepthExceeded: (diagnostic) => {
      diagnostics.push(`${diagnostic.strippedLevel}:${diagnostic.path.join('/')}`);
    },
  });

  let current = items[0];
  for (let level = 1; level < MAX_CONTEXT_MENU_DEPTH; level += 1) {
    assert.equal(current.separator, undefined);
    current = current.children![0];
  }

  assert.equal(current.separator, undefined);
  assert.equal(current.label, 'L5');
  assert.equal(current.children, undefined);
  assert.deepEqual(diagnostics, ['6:L1/L2/L3/L4/L5/L6']);
});

test('normalizeContextMenuItems removes empty categories and trims separators', () => {
  const items = normalizeContextMenuItems([
    { separator: true },
    { label: 'empty category', children: [] },
    { separator: true },
    action('A'),
    { separator: true },
    { separator: true },
    action('B'),
    { separator: true },
  ]);

  assert.deepEqual(
    items.map(item => item.separator ? 'separator' : item.label),
    ['A', 'separator', 'B'],
  );
});

test('normalizeContextMenuItems preserves disabled action items with handlers', () => {
  const items = normalizeContextMenuItems([
    {
      label: '복사',
      disabled: true,
      onClick: () => undefined,
    },
  ]);

  assert.equal(items.length, 1);
  assert.equal(items[0].separator, undefined);
  assert.equal(items[0].label, '복사');
  assert.equal(items[0].disabled, true);
});

function labelsOf(items: ContextMenuItem[]): string[] {
  return items.map(item => item.separator ? 'separator' : item.label);
}

test('FR-ARCH-001 AC-5 keeps a disabled leaf without an action, with its description', () => {
  const items = normalizeContextMenuItems([
    action('A'),
    { label: 'No changes', disabled: true, description: 'Nothing to show' },
  ]);

  assert.deepEqual(labelsOf(items), ['A', 'No changes']);
  const kept = items[1];
  assert.ok(!kept.separator);
  assert.equal(kept.disabled, true);
  assert.equal(kept.description, 'Nothing to show');
  assert.equal(kept.onClick, undefined);
  assert.equal(kept.children, undefined);
});

test('FR-ARCH-001 AC-5 still drops an actionless leaf that is not disabled', () => {
  const items = normalizeContextMenuItems([
    action('A'),
    { label: 'inert', description: 'no action' },
  ]);

  assert.deepEqual(labelsOf(items), ['A']);
});

test('FR-ARCH-001 AC-5 still drops a disabled parent whose children were all dropped', () => {
  const items = normalizeContextMenuItems([
    action('A'),
    {
      label: 'disabled emptied parent',
      disabled: true,
      children: [{ separator: true }, { label: 'inert child' }],
    },
  ]);

  assert.deepEqual(labelsOf(items), ['A']);
});

test('FR-ARCH-001 AC-5 still drops a disabled parent whose children were stripped by the depth limit', () => {
  const items = normalizeContextMenuItems([
    action('A'),
    { label: 'disabled deep parent', disabled: true, children: [action('child')] },
  ], { maxDepth: 1 });

  assert.deepEqual(labelsOf(items), ['A']);
});

test('FR-ARCH-001 AC-5 AC-3 drops a disabled item given an empty children list', () => {
  const items = normalizeContextMenuItems([
    action('A'),
    { label: 'disabled empty category', disabled: true, children: [] },
  ]);

  assert.deepEqual(labelsOf(items), ['A']);
});

test('FR-MSG-019 AC-1 AC-7: Shift+F10 and the menu key open a context menu; other keys do not', () => {
  assert.equal(isContextMenuKey({ key: 'F10', shiftKey: true }), true);
  assert.equal(isContextMenuKey({ key: 'ContextMenu', shiftKey: false }), true);
  assert.equal(isContextMenuKey({ key: 'F10', shiftKey: false }), false);
  assert.equal(isContextMenuKey({ key: 'ArrowDown', shiftKey: true }), false);
  assert.equal(isContextMenuKey({ key: 'Enter', shiftKey: false }), false);
});
