// @req FR-UIDS-021 AC-8
// The settings grid puts two cards on a row and stretches both to the taller one, so a short card
// beside a long one leaves a large empty block. Cards are paired here by similar height and nearby
// topic; the grid places them with CSS `order`, so the JSX keeps its own grouping. Resource limit
// groups are named by their title key. With an odd number of cards the shortest one ends the grid
// alone: a lone card leaves the empty half beside it, and the shortest card leaves the least.
// FR-SBOARD-024 AC-9: the session board card, one check box like memory, sits beside it.
// FR-MSG-026 AC-5: the Messenger card, one switch like memory, ends the grid.
// SEC-DEC-004 AC-8: the decision card, one switch like memory, ends the grid beside it.
export const SETTINGS_CARD_PAIRS = [
  ['language', 'theme'],
  // @req FR-WG-001 AC-1: remote access sits beside sign-in, the other long card about getting in.
  ['auth', 'remoteAccess'],
  ['twoFactor', 'passkey'],
  ['pty', 'settings.resourceGroup.snapshots'],
  ['grid', 'redraw'],
  ['mobileScroll', 'settings.resourceGroup.hiddenOutput'],
  ['settings.resourceGroup.serverOutput', 'settings.resourceGroup.browserQueue'],
  ['sessionSave', 'settings.resourceGroup.runtimeLimits'],
  ['sessionFiles', 'usage'],
  ['memory', 'sessionBoard'],
  ['messenger', 'decision'],
] as const;

/** Cards with no partner of similar height and topic: they end the grid after the pairs, two on a row. */
export const SETTINGS_CARD_SINGLES = ['cors', 'diagnostics'] as const;

const ORDER = new Map<string, number>([
  ...SETTINGS_CARD_PAIRS.flatMap(([left, right], row) => [[left, row * 2 + 1], [right, row * 2 + 2]] as Array<[string, number]>),
  ...SETTINGS_CARD_SINGLES.map((id, index) => [id, (SETTINGS_CARD_PAIRS.length + index) * 2 + 1] as [string, number]),
]);

/** A card not in the table goes last rather than breaking the layout. */
export function settingsCardOrder(id: string): number {
  return ORDER.get(id) ?? 99;
}
