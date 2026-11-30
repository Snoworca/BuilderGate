import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildSessionMenuItems } from '../../src/components/SessionSave/sessionMenuModel.ts';
import { ICON_GLYPHS, isIconName } from '../../src/components/common/iconGlyphs.ts';

// FR-UIDS-022: one header session button opens a save/restore menu; clearer header icons.

const noop = () => {};

test('FR-UIDS-022 AC-2: save is disabled without AI sessions, restore is always available', () => {
  const calls: string[] = [];
  const idle = buildSessionMenuItems({ saveDisabled: true, onSave: () => calls.push('save'), onRestore: () => calls.push('restore') });
  assert.equal(idle.length, 2);
  assert.equal(idle[0].disabled, true);
  assert.notEqual(idle[1].disabled, true);
  idle[1].onClick?.();
  assert.deepEqual(calls, ['restore']);

  const busy = buildSessionMenuItems({ saveDisabled: false, onSave: () => calls.push('save'), onRestore: noop });
  assert.notEqual(busy[0].disabled, true);
  busy[0].onClick?.();
  assert.deepEqual(calls, ['restore', 'save']);
  assert.equal(busy[0].icon, 'save');
  assert.equal(busy[1].icon, 'history');
});

test('FR-UIDS-022 AC-3: the new glyphs exist in the shared icon set', () => {
  for (const name of ['history', 'checklist', 'toolbox']) {
    assert.equal(isIconName(name), true, name);
    for (const d of ICON_GLYPHS[name as keyof typeof ICON_GLYPHS].paths) assert.match(d, /^M/, name);
  }
});

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

test('FR-UIDS-022 AC-1 AC-3: the header has one session button and draws the new icons', () => {
  const header = read('components/Header/Header.tsx');
  assert.doesNotMatch(header, /header-session-restore-button/);
  assert.match(header, /icon="toolbox"/);
  assert.doesNotMatch(header, /icon="tools"/);
  const todo = read('components/Todo/TodoPanel.tsx');
  assert.match(todo, /<Icon name="checklist"/);
  const button = read('components/SessionSave/SessionSaveButton.tsx');
  assert.match(button, /name="history"/);
  // AC-2: the button itself never goes disabled; only the save entry in its menu does.
  assert.doesNotMatch(button, /disabled=\{state\.disabled\}/);
  assert.match(button, /aria-haspopup="menu"/);
});

test('FR-UIDS-022 AC-5: icons draw with a 1.75 stroke and the new glyphs keep their details on whole grid units', () => {
  assert.match(read('components/common/Icon.tsx'), /strokeWidth="1\.75"/);
  // A checklist tick drawn on half units smears into a blob at header size.
  for (const name of ['checklist', 'toolbox'] as const) {
    for (const d of ICON_GLYPHS[name].paths) assert.doesNotMatch(d, /\d\.\d/, `${name}: ${d}`);
  }
});

test('FR-UIDS-022 AC-7: the power button asks before logging out', () => {
  const header = read('components/Header/Header.tsx');
  const power = header.match(/<IconButton\s+icon="power"[\s\S]*?\/>/)?.[0] ?? '';
  assert.ok(power, 'power button not found');
  assert.doesNotMatch(power, /onClick=\{onLogout\}/);
  assert.match(header, /<ConfirmModal[\s\S]*?t\('header\.logoutConfirm\.title'\)[\s\S]*?initialFocus="cancel"[\s\S]*?onConfirm=\{[\s\S]*?onLogout/);
});
