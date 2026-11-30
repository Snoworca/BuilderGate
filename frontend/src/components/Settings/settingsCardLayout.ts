// @req FR-UIDS-021 AC-8
// The settings grid puts two cards on a row and stretches both to the taller one, so a short card
// beside a long one leaves a large empty block. Cards are paired here by similar height and nearby
// topic; the grid places them with CSS `order`, so the JSX keeps its own grouping. Resource limit
// groups are named by their title key.
export const SETTINGS_CARD_PAIRS = [
  ['language', 'theme'],
  ['auth', 'twoFactor'],
  ['passkey', 'cors'],
  ['pty', 'settings.resourceGroup.snapshots'],
  ['grid', 'redraw'],
  ['mobileScroll', 'settings.resourceGroup.hiddenOutput'],
  ['settings.resourceGroup.serverOutput', 'settings.resourceGroup.browserQueue'],
  ['sessionSave', 'settings.resourceGroup.runtimeLimits'],
  ['sessionRoles', 'memory'],
  ['sessionFiles', 'usage'],
] as const;

const ORDER = new Map<string, number>(
  SETTINGS_CARD_PAIRS.flatMap(([left, right], row) => [[left, row * 2 + 1], [right, row * 2 + 2]] as Array<[string, number]>),
);

/** A card not in the table goes last rather than breaking the layout. */
export function settingsCardOrder(id: string): number {
  return ORDER.get(id) ?? 99;
}
