import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ICON_GLYPHS, isIconName } from '../../src/components/common/iconGlyphs.ts';

// FR-UIDS-022 AC-6: icons across the app stay crisp at 14-18px.

test('FR-UIDS-022 AC-6: no glyph draws a dot as a zero-length stroke (it renders about 1px wide)', () => {
  for (const [name, glyph] of Object.entries(ICON_GLYPHS)) {
    for (const d of glyph.paths) assert.doesNotMatch(d, /[hv]\.01\b/, `${name}: ${d}`);
  }
});

test('FR-UIDS-022 AC-6: straight-line glyphs keep their details on whole grid units', () => {
  for (const name of ['keyboard', 'archive', 'folder-upload', 'edit', 'more', 'chevron-left'] as const) {
    assert.equal(isIconName(name), true, name);
    for (const d of ICON_GLYPHS[name].paths) {
      // arcs (a/A) may land on fractions; straight segments may not
      if (/[aA]/.test(d)) continue;
      assert.doesNotMatch(d, /\d\.\d/, `${name}: ${d}`);
    }
  }
});

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

test('FR-UIDS-022 AC-6: buttons draw shared icons, not text characters standing in for them', () => {
  const cases: Array<[string, RegExp]> = [
    ['components/Loop/LoopDialog.tsx', />✕</],
    ['components/Git/GitWindow.tsx', />[↻×‹]</],
    ['components/fileExplorer/FileInfoModal.tsx', />⧉</],
  ];
  for (const [file, pattern] of cases) assert.doesNotMatch(read(file), pattern, file);
  assert.doesNotMatch(read('components/Messenger/RoomList.tsx'), /strokeWidth="2"/);
});
