// @req FR-UIDS-021 AC-8
// The settings grid puts two cards on a row and stretches both to the taller one, so a short card
// beside a long one leaves a large empty block. Cards are paired here by similar height and nearby
// topic; the grid places them with CSS `order`, so the JSX keeps its own grouping. Resource limit
// groups are named by their title key. With an odd number of cards the shortest one ends the grid
// alone: a lone card leaves the empty half beside it, and the shortest card leaves the least.
// OBS-BGSTAB-012 AC-8: diagnostics, one check box like memory, ends the grid beside it.
// FR-MSG-026 AC-5: the Messenger card, one switch like memory, ends the grid.
// SEC-DEC-004 AC-8: the decision card, one switch like memory, ends the grid beside it.
export const SETTINGS_CARD_PAIRS = [
  ['language', 'theme'],
  ['auth', 'twoFactor'],
  ['passkey', 'cors'],
  ['pty', 'settings.resourceGroup.snapshots'],
  ['grid', 'redraw'],
  ['mobileScroll', 'settings.resourceGroup.hiddenOutput'],
  ['settings.resourceGroup.serverOutput', 'settings.resourceGroup.browserQueue'],
  ['sessionSave', 'settings.resourceGroup.runtimeLimits'],
  ['sessionFiles', 'usage'],
  ['memory', 'diagnostics'],
  ['messenger', 'decision'],
] as const;

const ORDER = new Map<string, number>(
  SETTINGS_CARD_PAIRS.flatMap((cards, row) => cards.map((id, column): [string, number] => [id, row * 2 + column + 1])),
);

/** A card not in the table goes last rather than breaking the layout. */
export function settingsCardOrder(id: string): number {
  return ORDER.get(id) ?? 99;
}
