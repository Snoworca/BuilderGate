import type { ContextMenuActionItem, ContextMenuItem } from './ContextMenu';

export const MAX_CONTEXT_MENU_DEPTH = 5;

export interface NormalizeContextMenuOptions {
  maxDepth?: number;
  onDepthExceeded?: (diagnostic: ContextMenuDepthDiagnostic) => void;
}

export interface ContextMenuDepthDiagnostic {
  path: string[];
  strippedLevel: number;
  strippedLabel: string;
}

export function normalizeContextMenuItems(
  items: ContextMenuItem[],
  options: NormalizeContextMenuOptions = {},
): ContextMenuItem[] {
  const maxDepth = Math.max(1, options.maxDepth ?? MAX_CONTEXT_MENU_DEPTH);
  return normalizeLevel(items, 1, [], maxDepth, options.onDepthExceeded);
}

export function hasRenderableContextMenuItems(items: ContextMenuItem[]): boolean {
  return normalizeContextMenuItems(items).length > 0;
}

function normalizeLevel(
  items: ContextMenuItem[],
  depth: number,
  path: string[],
  maxDepth: number,
  onDepthExceeded: NormalizeContextMenuOptions['onDepthExceeded'],
): ContextMenuItem[] {
  const output: ContextMenuItem[] = [];

  for (const item of items) {
    if (item.separator) {
      const last = output[output.length - 1];
      if (item.heading !== undefined) {
        // @req FR-TODO-010 AC-4: a heading may come first or follow a line; one with nothing under it goes.
        if (last?.separator && last.heading !== undefined) output.pop();
        output.push(item);
      } else if (last && !last.separator) {
        output.push(item);
      }
      continue;
    }

    const currentPath = [...path, item.label];
    const children = item.children ?? [];
    const normalizedChildren = depth < maxDepth
      ? normalizeLevel(children, depth + 1, currentPath, maxDepth, onDepthExceeded)
      : [];

    if (depth >= maxDepth && children.length > 0) {
      reportDepthExceeded(children, currentPath, depth + 1, onDepthExceeded);
    }

    const hasAction = typeof item.onClick === 'function';
    // @req FR-ARCH-001 AC-5
    const isDisabledLeaf = item.disabled === true && item.children === undefined;
    if (!hasAction && !isDisabledLeaf && normalizedChildren.length === 0) {
      continue;
    }

    const nextItem: ContextMenuActionItem = { ...item };
    if (normalizedChildren.length > 0) {
      nextItem.children = normalizedChildren;
    } else {
      delete nextItem.children;
    }
    output.push(nextItem);
  }

  while (output.length > 0 && output[output.length - 1].separator) {
    output.pop();
  }

  return output;
}

function reportDepthExceeded(
  children: ContextMenuItem[],
  parentPath: string[],
  strippedLevel: number,
  onDepthExceeded: NormalizeContextMenuOptions['onDepthExceeded'],
): void {
  for (const child of children) {
    if (child.separator) {
      continue;
    }
    onDepthExceeded?.({
      path: [...parentPath, child.label],
      strippedLevel,
      strippedLabel: child.label,
    });
  }
}

/**
 * FR-FEX-020 AC-2: whether a press released on the mobile menu's backdrop closes the menu. A long
 * press opens the menu while the finger is still down; lifting it must not close the menu that
 * has just appeared under the finger. Only a press that started on the backdrop after the menu
 * opened (its own pointerdown) and ends there closes it.
 */
export function shouldBackdropPressClose(input: { onBackdrop: boolean; pressStartedSinceOpen: boolean }): boolean {
  return input.onBackdrop && input.pressStartedSinceOpen;
}

// @req FR-MSG-019 AC-1 AC-7
/** Shift+F10 and the menu key open the context menu of the focused element, as a right click does. */
export function isContextMenuKey(event: { key: string; shiftKey: boolean }): boolean {
  return event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10');
}
