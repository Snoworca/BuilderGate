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

test('FR-ARCH-001 AC-2: a level-5 parent whose only children sit at level 6 loses them, is omitted, and the cut stays observable', () => {
  const diagnostics: string[] = [];
  const items = normalizeContextMenuItems([
    action('L1', [
      action('L2', [
        action('L3', [
          { label: 'L4 category', children: [
            { label: 'L5 category', children: [action('L6a'), { separator: true }, action('L6b', [action('L7')])] },
          ] },
          action('L4 kept'),
        ]),
      ]),
    ]),
  ], {
    onDepthExceeded: (diagnostic) => {
      diagnostics.push(`${diagnostic.strippedLevel}:${diagnostic.strippedLabel}:${diagnostic.path.join('/')}`);
    },
  });

  const childrenOf = (item: ContextMenuItem) => (item.separator ? [] : item.children ?? []);
  const level3 = childrenOf(childrenOf(items[0])[0])[0];
  assert.ok(!level3.separator);
  assert.deepEqual(labelsOf(level3.children!), ['L4 kept'], 'the actionless L4 → L5 chain with nothing left under it is omitted');
  assert.deepEqual(diagnostics, [
    '6:L6a:L1/L2/L3/L4 category/L5 category/L6a',
    '6:L6b:L1/L2/L3/L4 category/L5 category/L6b',
  ]);
});

test('FR-ARCH-001 AC-2: without a depth callback, stripping below level 5 still renders the allowed levels', () => {
  const items = normalizeContextMenuItems([
    action('L1', [action('L2', [action('L3', [action('L4', [action('L5', [action('L6', [action('L7')])])])])])]),
  ]);

  let current = items[0];
  const labels = [current.separator ? '' : current.label];
  while (!current.separator && current.children) {
    current = current.children[0];
    labels.push(current.separator ? '' : current.label);
  }
  assert.deepEqual(labels, ['L1', 'L2', 'L3', 'L4', 'L5']);
});

test('FR-ARCH-001 AC-4: separators next to omitted items are never leading, trailing, doubled, or left around an empty group', () => {
  const omitted: ContextMenuItem = { label: 'empty category', children: [{ separator: true }] };
  const items = normalizeContextMenuItems([
    omitted,
    { separator: true },
    action('A'),
    { separator: true },
    { label: 'inert leaf' },
    { separator: true },
    omitted,
    { separator: true },
    action('B'),
    { separator: true },
    omitted,
  ]);

  assert.deepEqual(labelsOf(items), ['A', 'separator', 'B']);
});

test('FR-ARCH-001 AC-4: the same separator rules hold inside a child menu', () => {
  const items = normalizeContextMenuItems([
    action('Parent', [
      { separator: true },
      { label: 'inert' },
      { separator: true },
      action('X'),
      { separator: true },
      { label: 'gone', children: [] },
      { separator: true },
    ]),
  ]);

  const parent = items[0];
  assert.ok(!parent.separator);
  assert.deepEqual(labelsOf(parent.children!), ['X']);
});

test('FR-TODO-010 AC-4: a heading stays at the start and after a line, and goes when nothing follows it', () => {
  const shape = (items: ContextMenuItem[]) => normalizeContextMenuItems(items).map((item) => (item.separator ? item.heading ?? '---' : item.label));
  assert.deepEqual(shape([{ separator: true, heading: 'Status' }, action('A'), { separator: true }, { separator: true, heading: 'More' }, action('B')]), ['Status', 'A', '---', 'More', 'B']);
  assert.deepEqual(shape([{ separator: true, heading: 'Empty' }, { separator: true, heading: 'Status' }, action('A'), { separator: true }, { separator: true, heading: 'Last' }]), ['Status', 'A']);
});
