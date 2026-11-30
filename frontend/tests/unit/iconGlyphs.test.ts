import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ICON_GLYPHS,
  isIconName,
  resolveToggleIcon,
  type IconName,
} from '../../src/components/common/iconGlyphs.ts';

// The shared icon vocabulary the title bar and the header draw through, and the
// one rule a two-state button applies. Both are values rather than markup, so
// the vocabulary and the toggle can be judged without a DOM -- what is left for
// Playwright is that the button carries the glyph onto the screen.

const REQUIRED: IconName[] = ['save', 'terminal', 'maximize', 'restore', 'minimize', 'document'];

test('every button the editor title bar draws has a glyph', () => {
  for (const name of REQUIRED) {
    assert.equal(isIconName(name), true, `${name} is not a known icon`);
    const glyph = ICON_GLYPHS[name];
    assert.ok(glyph.paths.length > 0, `${name} carries no path`);
  }
});

test('glyph paths are SVG path data, not letters', () => {
  // The defect this replaces was a title bar of bare capitals. A path that does
  // not start with a move command is not a drawing.
  for (const [name, glyph] of Object.entries(ICON_GLYPHS)) {
    for (const d of glyph.paths) {
      assert.match(d, /^M/, `${name} has a path that does not begin with a move`);
    }
  }
});

test('maximize and restore are different drawings', () => {
  // A toggle whose two states drew the same thing would say nothing about which
  // state it is in, which is the whole point of the toggle.
  assert.notDeepEqual(ICON_GLYPHS.maximize.paths, ICON_GLYPHS.restore.paths);
});

test('a toggle draws the glyph of the state it is in', () => {
  // Pressed means maximized. The accessible name stays put and `aria-pressed`
  // carries the state, so the drawing is the only thing that moves.
  assert.equal(resolveToggleIcon(true, { on: 'restore', off: 'maximize' }), 'restore');
  assert.equal(resolveToggleIcon(false, { on: 'restore', off: 'maximize' }), 'maximize');
});

test('an unknown name is refused rather than drawn empty', () => {
  assert.equal(isIconName('floppy'), false);
  assert.equal(isIconName(''), false);
});

// FR-UIDS-008 — the grid tile toolbar icons say what the controls do.

test('FR-UIDS-008 AC-1: the move glyph is a plus with an arrowhead at each of its four ends', () => {
  const paths = ICON_GLYPHS.move.paths;
  assert.ok(paths.includes('M12 3v18'), 'vertical stroke');
  assert.ok(paths.includes('M3 12h18'), 'horizontal stroke');
  for (const head of ['M9 6l3-3 3 3', 'M9 18l3 3 3-3', 'M6 9l-3 3 3 3', 'M18 9l3 3-3 3']) {
    assert.ok(paths.includes(head), `arrowhead ${head}`);
  }
});

test('FR-UIDS-008 AC-2: the columns glyph is three vertical bars and nothing else', () => {
  assert.deepEqual(ICON_GLYPHS.columns.paths, ['M6 4v16', 'M12 4v16', 'M18 4v16']);
});

test('FR-UIDS-008 AC-3: the grid toolbar draws move and columns, not menu and sidebar', async () => {
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../../src/components/Grid/MosaicToolbar.tsx', import.meta.url), 'utf8');
  assert.match(source, /<Icon name="move"/);
  assert.match(source, /icon="columns"\s+label=\{t\('grid\.toolbar\.vertical'\)\}/);
  assert.doesNotMatch(source, /name="menu"|icon="sidebar"/);
  assert.notDeepEqual(ICON_GLYPHS.move.paths, ICON_GLYPHS.menu.paths);
  assert.notDeepEqual(ICON_GLYPHS.columns.paths, ICON_GLYPHS.sidebar.paths);
});

test('FR-UIDS-001: settings is a gear -- a toothed rim around a hub, not loose spokes', () => {
  // 2026-10-20 user report: the old drawing (a hub with eight separate spokes) read as a sun,
  // and nobody could tell it meant settings. A gear is one closed outline with teeth.
  const paths = ICON_GLYPHS.settings.paths;
  assert.equal(paths.length, 2, 'a rim and a hub');
  const rim = paths.find((d) => /z$/i.test(d.trim()));
  assert.ok(rim !== undefined, 'the rim is one closed outline');
  // Teeth: the outline turns many times, alternating between an outer and an inner radius.
  const points = [...rim.matchAll(/(-?\d+(?:\.\d+)?)[ ,](-?\d+(?:\.\d+)?)/g)].map((m) => Math.hypot(Number(m[1]) - 12, Number(m[2]) - 12));
  const outer = points.filter((r) => r > 8.5).length;
  const inner = points.filter((r) => r < 8).length;
  assert.ok(outer >= 12 && inner >= 12, `teeth: ${outer} outer and ${inner} inner corners`);
  assert.ok(points.every((r) => r <= 10.5), 'the gear stays inside the 24x24 grid with room for the stroke');
});

// FR-MEM-013 — the lead crown and the coordinator hierarchy (docs/design/lead-session-crown.html ①, ③).

test('FR-MEM-013 AC-1: the crown glyph is three peaks over a base line', () => {
  assert.equal(isIconName('crown'), true);
  assert.deepEqual(ICON_GLYPHS['crown' as IconName].paths, ['M3 7l5 4 4-6 4 6 5-4-2 10H5z', 'M5 21h14']);
});

test('FR-MEM-013 AC-3: the hierarchy glyph is one node branching into two', () => {
  assert.equal(isIconName('hierarchy'), true);
  assert.deepEqual(ICON_GLYPHS['hierarchy' as IconName].paths, [
    'M10 5a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
    'M12 7v4M6 11h12M6 11v4M18 11v4',
    'M4 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
    'M16 17a2 2 0 1 0 4 0a2 2 0 1 0 -4 0',
  ]);
  assert.notDeepEqual(ICON_GLYPHS['hierarchy' as IconName].paths, ICON_GLYPHS['crown' as IconName].paths);
});
