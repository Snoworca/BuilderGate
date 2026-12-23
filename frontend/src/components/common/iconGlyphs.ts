// The one vocabulary of drawn icons the application shares.
//
// The glyphs are path data rather than components so that what an icon *is*
// stays a value: a button can be judged on which glyph it names without a DOM,
// and two call sites naming the same glyph cannot drift into two drawings.
//
// Every path is authored on the same 24x24 grid and is stroked with
// `currentColor`, which is what the header's existing icons already do -- a
// filled glyph among them would read as a different weight of control.

export type IconName =
  | 'save'
  | 'terminal'
  | 'maximize'
  | 'restore'
  | 'fit'
  | 'chevron'
  | 'minimize'
  | 'document'
  | 'close'
  | 'sidebar'
  | 'menu'
  | 'folder'
  | 'grid'
  | 'tabs'
  | 'bookmark'
  | 'bookmark-plus'
  | 'bookmark-check'
  | 'resume'
  | 'refresh'
  | 'check'
  | 'plus'
  | 'trash'
  | 'edit'
  | 'copy'
  | 'search'
  | 'filter'
  | 'chevron-down'
  | 'chevron-right'
  | 'more'
  | 'tools'
  | 'settings'
  | 'power'
  | 'alert'
  | 'info'
  | 'check-circle'
  | 'lock'
  | 'keyboard'
  | 'plug'
  | 'external'
  | 'dock'
  | 'download'
  | 'command'
  | 'swap'
  | 'clipboard'
  | 'move'
  | 'columns'
  | 'rows'
  | 'upload'
  | 'folder-upload'
  | 'archive'
  | 'cut'
  | 'chat'
  | 'chevron-left'
  | 'history'
  | 'checklist'
  | 'todo-open'
  | 'todo-doing'
  | 'todo-done'
  | 'toolbox'
  | 'add-sibling'
  | 'add-child'
  | 'text-larger'
  | 'text-smaller'
  | 'arrow-up'
  | 'arrow-down'
  | 'crown'
  | 'hierarchy'
  | 'sun'
  | 'moon';

export interface IconGlyph {
  /** SVG path data on the 24x24 viewBox, drawn in order. */
  readonly paths: readonly string[];
}

export const ICON_GLYPHS: Record<IconName, IconGlyph> = {
  // A floppy disk: the outline with its clipped corner, the label plate and the
  // shutter. Still the least ambiguous drawing of "write this to storage".
  save: {
    paths: [
      'M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z',
      'M17 21v-8H7v8',
      'M7 3v5h8',
    ],
  },
  // A shell prompt: the caret and the cursor rule.
  terminal: {
    paths: [
      'M4 17l6-5-6-5',
      'M12 19h8',
    ],
  },
  // Four corners pushed outward.
  maximize: {
    paths: [
      'M8 3H5a2 2 0 0 0-2 2v3',
      'M16 3h3a2 2 0 0 1 2 2v3',
      'M21 16v3a2 2 0 0 1-2 2h-3',
      'M3 16v3a2 2 0 0 0 2 2h3',
    ],
  },
  // The same four corners pulled inward. Deliberately the mirror of `maximize`
  // rather than an unrelated drawing, so the pair reads as one axis.
  restore: {
    paths: [
      'M8 3v3a2 2 0 0 1-2 2H3',
      'M21 8h-3a2 2 0 0 1-2-2V3',
      'M3 16h3a2 2 0 0 1 2 2v3',
      'M16 21v-3a2 2 0 0 1 2-2h3',
    ],
  },
  // A downward chevron: the open state of something that folds; turned when it is folded.
  chevron: {
    paths: [
      'M6 9l6 6 6-6',
    ],
  },
  // A smaller square centred in a frame: back to the size that fits. Kept apart from `maximize`.
  fit: {
    paths: [
      'M5 4h14a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1z',
      'M9 9h6v6H9z',
    ],
  },
  // The window collapses onto the bar it will sit in.
  minimize: {
    paths: [
      'M5 19h14',
    ],
  },
  // A page with a folded corner and two lines of text.
  document: {
    paths: [
      'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z',
      'M14 2v6h6',
      'M9 13h6',
      'M9 17h4',
    ],
  },
  // Two crossed strokes: dismiss the thing this sits on, not the window.
  close: {
    paths: [
      'M6 6l12 12',
      'M18 6L6 18',
    ],
  },
  // A window with a panel down its left side: the editor's file tree pane.
  sidebar: {
    paths: [
      'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z',
      'M9 3v18',
    ],
  },
  // FR-UIDS-008: a plus with an arrowhead at each end: move this in any direction.
  move: {
    paths: [
      'M12 3v18',
      'M3 12h18',
      'M9 6l3-3 3 3',
      'M9 18l3 3 3-3',
      'M6 9l-3 3 3 3',
      'M18 9l3 3-3 3',
    ],
  },
  // FR-UIDS-008: three vertical bars (|||): panes side by side in columns.
  columns: {
    paths: [
      'M6 4v16',
      'M12 4v16',
      'M18 4v16',
    ],
  },
  // FR-UIDS-017 AC-5: a frame cut into three horizontal bands: panes stacked in rows.
  // The frame keeps it apart from the menu glyph's three loose rules.
  rows: {
    paths: [
      'M4 3h16v18H4z',
      'M4 9h16',
      'M4 15h16',
    ],
  },
  // Three rules: the sidebar menu.
  menu: {
    paths: [
      'M4 6h16',
      'M4 12h16',
      'M4 18h16',
    ],
  },
  // A folder with its tab.
  folder: {
    paths: [
      'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
    ],
  },
  // Four panes: the grid view.
  grid: {
    paths: [
      'M5 4h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1z',
      'M14 4h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1z',
      'M5 13h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1z',
      'M14 13h5a1 1 0 0 1 1 1v5a1 1 0 0 1 -1 1h-5a1 1 0 0 1 -1 -1v-5a1 1 0 0 1 1 -1z',
    ],
  },
  // A window with a tab strip: the tab view.
  tabs: {
    paths: [
      'M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-10a2 2 0 0 1 2 -2z',
      'M3 9h18',
      'M9 5v4',
    ],
  },
  // A bookmark: keep your place to come back to.
  bookmark: {
    paths: [
      'M7 3h10a1 1 0 0 1 1 1v17l-6-4-6 4V4a1 1 0 0 1 1-1z',
    ],
  },
  // Bookmark with a plus: save the sessions to resume later.
  'bookmark-plus': {
    paths: [
      'M7 3h10a1 1 0 0 1 1 1v17l-6-4-6 4V4a1 1 0 0 1 1-1z',
      'M12 7v6',
      'M9 10h6',
    ],
  },
  // Bookmark with a tick: the sessions are saved.
  'bookmark-check': {
    paths: [
      'M7 3h10a1 1 0 0 1 1 1v17l-6-4-6 4V4a1 1 0 0 1 1-1z',
      'M9 10l2 2 4-4',
    ],
  },
  // An arrow turning back: pick up where it left off.
  resume: {
    paths: [
      'M3 12a9 9 0 1 0 3-6.7',
      'M3 4v5h5',
    ],
  },
  // An arrow closing its own circle: load again.
  refresh: {
    paths: [
      'M20 11a8 8 0 1 0-2.3 5.7',
      'M20 4v7h-7',
    ],
  },
  // A tick.
  check: {
    paths: [
      'M5 12l5 5 9-10',
    ],
  },
  // A plus: add.
  plus: {
    paths: [
      'M12 5v14',
      'M5 12h14',
    ],
  },
  // A line with a plus under it, flush left: another entry at the same level.
  'add-sibling': {
    paths: [
      'M4 6h16',
      'M4 12h8',
      'M17 14v6',
      'M14 17h6',
    ],
  },
  // A line with an indented plus under it: an entry one level below.
  'add-child': {
    paths: [
      'M4 6h16',
      'M8 6v8h4',
      'M17 11v6',
      'M14 14h6',
    ],
  },
  // Move up / down one place.
  'arrow-up': {
    paths: [
      'M12 19V5',
      'M6 11l6-6 6 6',
    ],
  },
  'arrow-down': {
    paths: [
      'M12 5v14',
      'M6 13l6 6 6-6',
    ],
  },
  // A capital A with a plus: larger text.
  'text-larger': {
    paths: [
      'M3 19l5-13 5 13',
      'M5 14h6',
      'M18 6v6',
      'M15 9h6',
    ],
  },
  // A capital A with a minus: smaller text.
  'text-smaller': {
    paths: [
      'M3 19l5-13 5 13',
      'M5 14h6',
      'M15 9h6',
    ],
  },
  // A bin: delete.
  trash: {
    paths: [
      'M4 7h16',
      'M10 11v6',
      'M14 11v6',
      'M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12',
      'M9 7V4h6v3',
    ],
  },
  // A pencil: rename or edit.
  edit: {
    paths: [
      'M4 20h4L19 9l-4-4L4 16z',
      'M13 7l4 4',
    ],
  },
  // Two sheets: copy.
  copy: {
    paths: [
      'M11 9h7a2 2 0 0 1 2 2v7a2 2 0 0 1 -2 2h-7a2 2 0 0 1 -2 -2v-7a2 2 0 0 1 2 -2z',
      'M5 15V6a2 2 0 0 1 2-2h8',
    ],
  },
  // A magnifier.
  search: {
    paths: [
      'M4 11a7 7 0 1 0 14 0a7 7 0 1 0 -14 0',
      'M20 20l-3.5-3.5',
    ],
  },
  // A funnel.
  filter: {
    paths: ['M4 5h16l-6.5 7.5V18l-3 2v-7.5z'],
  },
  // Opens downward.
  'chevron-down': {
    paths: [
      'M6 9l6 6 6-6',
    ],
  },
  // Opens to the right.
  'chevron-right': {
    paths: [
      'M9 6l6 6-6 6',
    ],
  },
  // Three dots: more actions.
  more: {
    paths: [
      'M4 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
      'M11 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
      'M18 12a1 1 0 1 0 2 0a1 1 0 1 0 -2 0',
    ],
  },
  // A wrench: the tools menu.
  tools: {
    paths: [
      'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.6-3.6a3.5 3.5 0 0 1-4.6 4.6L7.5 19.5a2.1 2.1 0 0 1-3-3l9.2-9.2a3.5 3.5 0 0 1 4.6-4.6z',
    ],
  },
  // A gear: settings. One toothed rim around a hub; the earlier hub with loose spokes
  // read as a sun (2026-10-20).
  settings: {
    paths: [
      'M10.21 4.82L10.61 2.1L13.39 2.1L13.79 4.82L15.81 5.66L18.02 4.01L19.99 5.98L18.34 8.19L19.18 10.21L21.9 10.61L21.9 13.39L19.18 13.79L18.34 15.81L19.99 18.02L18.02 19.99L15.81 18.34L13.79 19.18L13.39 21.9L10.61 21.9L10.21 19.18L8.19 18.34L5.98 19.99L4.01 18.02L5.66 15.81L4.82 13.79L2.1 13.39L2.1 10.61L4.82 10.21L5.66 8.19L4.01 5.98L5.98 4.01L8.19 5.66Z',
      'M9 12a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
    ],
  },
  // The power mark: sign out.
  power: {
    paths: [
      'M12 3v9',
      'M6.3 7a8 8 0 1 0 11.4 0',
    ],
  },
  // A warning triangle.
  alert: {
    paths: [
      'M12 3L2 20h20L12 3z',
      'M12 10v4',
      'M11.5 17a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0',
    ],
  },
  // An i in a circle.
  info: {
    paths: [
      'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
      'M12 11v5',
      'M11.5 8a0.5 0.5 0 1 0 1 0a0.5 0.5 0 1 0 -1 0',
    ],
  },
  // A tick in a circle: done.
  'check-circle': {
    paths: [
      'M3 12a9 9 0 1 0 18 0a9 9 0 1 0 -18 0',
      'M8 12l3 3 5-6',
    ],
  },
  // A padlock.
  lock: {
    paths: [
      'M7 11h10a2 2 0 0 1 2 2v6a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-6a2 2 0 0 1 2 -2z',
      'M8 11V7a4 4 0 0 1 8 0v4',
    ],
  },
  // A keyboard: shortcuts.
  keyboard: {
    paths: [
      'M5 6h14a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2z',
      'M7 10h1',
      'M11 10h2',
      'M16 10h1',
      'M8 14h8',
    ],
  },
  // A plug: MCP connections.
  plug: {
    paths: [
      'M9 3v5',
      'M15 3v5',
      'M7 8h10v3a5 5 0 0 1-10 0z',
      'M12 16v5',
    ],
  },
  // An arrow leaving a box: open elsewhere.
  external: {
    paths: [
      'M14 4h6v6',
      'M20 4l-9 9',
      'M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5',
    ],
  },
  // An arrow landing inside a frame: bring a window back into the page. The frame is whole, so it
  // reads as the page the window returns to, where `external` leaves its box open.
  // @req FR-UIDS-028 AC-4
  dock: {
    paths: [
      'M6 3h12a3 3 0 0 1 3 3v12a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3z',
      'M16 8l-8 8',
      'M8 10v6h6',
    ],
  },
  // An arrow into a tray: download a file. Not for saving sessions -- that reads as a download.
  download: {
    paths: [
      'M12 3v10',
      'M8 9l4 4 4-4',
      'M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
    ],
  },
  // A prompt caret over a line: command lines.
  command: {
    paths: [
      'M5 7l5 5-5 5',
      'M13 17h6',
    ],
  },
  // Two arrows passing each other: move something across to another place.
  swap: {
    paths: [
      'M4 8h14',
      'M15 5l3 3-3 3',
      'M20 16H6',
      'M9 13l-3 3 3 3',
    ],
  },
  // An arrow out of a tray: send files from the device (FR-FEX-022).
  upload: {
    paths: [
      'M12 15V4',
      'M8 8l4-4 4 4',
      'M4 15v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3',
    ],
  },
  // A folder with an arrow rising out of it: send a whole folder.
  'folder-upload': {
    paths: [
      'M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
      'M12 16v-6',
      'M9 13l3 -3l3 3',
    ],
  },
  // A page with a zipper down its middle: several items as one archive (FR-FEX-025).
  archive: {
    paths: [
      'M3 4h18v4H3z',
      'M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1 -1V8',
      'M10 12h4',
    ],
  },
  // Scissors: cut.
  cut: {
    paths: [
      'M8.5 18a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0',
      'M20.5 18a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0',
      'M8 16L19 4',
      'M16 16L5 4',
    ],
  },
  // A speech balloon with its tail at the lower left: the messenger (FR-MSG-013).
  // @req FR-UIDS-022 AC-6: back, the mirror of chevron-right.
  'chevron-left': {
    paths: ['M15 6l-6 6l6 6'],
  },
  chat: {
    paths: ['M4 5h16v11H9l-5 4z'],
  },
  // FR-MEM-013: three peaks over a base line: the lead session.
  crown: {
    paths: [
      'M3 7l5 4 4-6 4 6 5-4-2 10H5z',
      'M5 21h14',
    ],
  },
  // FR-MEM-013: one node branching into two: a coordinator session.
  hierarchy: {
    paths: [
      'M10 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
      'M12 7v4M6 11h12M6 11v4M18 11v4',
      'M4 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
      'M16 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
    ],
  },
  // @req FR-UIDS-022 AC-3: a clock with a turn-back arrow -- saved sessions and their restore.
  history: {
    paths: [
      'M3 12a9 9 0 1 0 3-6.7',
      'M3 4v5h5',
      'M12 8v4l3 2',
    ],
  },
  // The three states of a to-do entry: an empty box, a triangle in it, a check in it.
  // @req FR-TODO-010 AC-4
  'todo-open': {
    paths: ['M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1 -3 3h-10a3 3 0 0 1 -3 -3v-10a3 3 0 0 1 3 -3'],
  },
  'todo-doing': {
    paths: ['M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1 -3 3h-10a3 3 0 0 1 -3 -3v-10a3 3 0 0 1 3 -3', 'M10 8l6 4l-6 4z'],
  },
  'todo-done': {
    paths: ['M7 4h10a3 3 0 0 1 3 3v10a3 3 0 0 1 -3 3h-10a3 3 0 0 1 -3 -3v-10a3 3 0 0 1 3 -3', 'M8 12l3 3 5-6'],
  },
  // @req FR-UIDS-022 AC-3: three ticked rows -- the to-do list.
  checklist: {
    paths: [
      'M3 6l2 2l3 -3',
      'M3 16l2 2l3 -3',
      'M12 7h9',
      'M12 12h9',
      'M12 17h9',
    ],
  },
  // @req FR-UIDS-022 AC-3: a toolbox -- the tools menu.
  toolbox: {
    paths: [
      'M5 8h14a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2H5a2 2 0 0 1 -2 -2v-8a2 2 0 0 1 2 -2z',
      'M9 8V6a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v2',
      'M3 13h18',
    ],
  },
  // @req FR-DEC-011 AC-9: a sun, a disc with eight rays -- switch to light.
  sun: {
    paths: [
      'M8 12a4 4 0 1 0 8 0a4 4 0 1 0 -8 0',
      'M12 2v2',
      'M12 20v2',
      'M2 12h2',
      'M20 12h2',
      'M5 5l2 2',
      'M17 17l2 2',
      'M5 19l2 -2',
      'M17 7l2 -2',
    ],
  },
  // @req FR-DEC-011 AC-9: a crescent moon -- switch to dark.
  moon: {
    paths: [
      'M20 14.5a8.5 8.5 0 1 1 -10.5 -10.5a6.5 6.5 0 0 0 10.5 10.5z',
    ],
  },
  // A clipboard with its clip: paste.
  clipboard: {
    paths: [
      'M9 5H7a2 2 0 0 0 -2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2V7a2 2 0 0 0 -2 -2h-2',
      'M10 3h4a1 1 0 0 1 1 1v2a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1V4a1 1 0 0 1 1 -1z',
    ],
  },
};

/** Whether a string names a glyph this module can draw. */
export function isIconName(value: string): value is IconName {
  return Object.prototype.hasOwnProperty.call(ICON_GLYPHS, value);
}

/** The two glyphs a two-state button alternates between. */
export interface ToggleIconPair {
  /** Drawn while the button is pressed. */
  readonly on: IconName;
  /** Drawn while it is not. */
  readonly off: IconName;
}

/**
 * Which of the pair a two-state button draws.
 *
 * A value rather than a branch inside the component, so the rule the toggle
 * applies is readable and testable on its own.
 */
export function resolveToggleIcon(pressed: boolean, pair: ToggleIconPair): IconName {
  return pressed ? pair.on : pair.off;
}