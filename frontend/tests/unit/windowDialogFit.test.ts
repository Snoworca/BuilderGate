import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fitDialogPlacement, FIT_DIALOG_MARGIN } from '../../src/components/dialog/windowDialogModel.ts';

// FR-UIDS-021: management dialogs size to their content instead of opening at a fixed size.

const M = FIT_DIALOG_MARGIN;

test('FR-UIDS-021 AC-1 AC-2: first placement centres the measured height', () => {
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 1000, contentHeight: 400, y: 80, placed: false }), { y: 300, maxHeight: 1000 - 300 - M });
});

test('FR-UIDS-021 AC-1: content taller than the screen is capped and starts at the top margin', () => {
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 800, contentHeight: 1200, y: 80, placed: false }), { y: M, maxHeight: 800 - 2 * M });
});

test('FR-UIDS-021 AC-2: once placed, the top stays put while the height changes', () => {
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 1000, contentHeight: 200, y: 300, placed: true }), { y: 300, maxHeight: 1000 - 300 - M });
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 1000, contentHeight: 600, y: 300, placed: true }), { y: 300, maxHeight: 1000 - 300 - M });
});

test('FR-UIDS-021 AC-2: content that would run off the bottom moves the window up only as far as needed', () => {
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 1000, contentHeight: 800, y: 300, placed: true }), { y: 1000 - M - 800, maxHeight: 800 });
  assert.deepEqual(fitDialogPlacement({ viewportHeight: 1000, contentHeight: 2000, y: 300, placed: true }), { y: M, maxHeight: 1000 - 2 * M });
});

const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');

test('FR-UIDS-021 AC-4: management dialogs open with fitContent, workspace windows keep their fixed size', () => {
  for (const file of [
    'components/CommandPresetManager/CommandPresetDialog.tsx',
    'components/TerminalShortcutManager/TerminalShortcutDialog.tsx',
    'components/AgentAlias/AgentAliasDialog.tsx',
    'components/McpControlManager/McpControlDialog.tsx',
    'components/Loop/LoopDialog.tsx',
    'components/UsageLimits/UsageLimitsPanel.tsx',
    'components/Messenger/ContactsDialog.tsx',
    'components/Messenger/JoinContactsDialog.tsx',
    'components/Messenger/JoinDialog.tsx',
    'components/Messenger/RoomFormDialog.tsx',
    'components/Messenger/LabelDialog.tsx',
    'components/Workspace/WorkspaceMoveDialog.tsx',
    'components/dialog/MessageBox.tsx',
  ]) {
    const source = read(file);
    const dialogs = source.match(/<WindowDialog\b[\s\S]*?>/g) ?? [];
    assert.ok(dialogs.length > 0, file);
    for (const tag of dialogs) assert.match(tag, /\bfitContent\b/, `${file} opens a WindowDialog without fitContent`);
  }
  for (const file of [
    'components/editor/EditorWindow.tsx',
    'components/fileExplorer/FileExplorerWindow.tsx',
    'components/Git/GitWindow.tsx',
    'components/Messenger/MessengerWindow.tsx',
  ]) {
    assert.doesNotMatch(read(file), /\bfitContent\b/, file);
  }
});

test('FR-UIDS-021 AC-5: the MCP security grid aligns its cells at the top and gives the switch a full row', () => {
  const css = read('components/McpControlManager/McpControlDialog.css');
  const formGrid = css.match(/\.mcp-control-form-grid\s*\{[^}]*\}/g)?.join('\n') ?? '';
  assert.match(formGrid, /align-items:\s*start/);
  assert.doesNotMatch(formGrid, /align-items:\s*end/);
  assert.match(css, /\.mcp-control-checkbox-field\s*\{[^}]*grid-column:\s*1\s*\/\s*-1/);
});

test('FR-UIDS-021 AC-6: the prompt form stacks label, prompt and register button vertically', () => {
  const css = read('components/CommandPresetManager/CommandPresetDialog.css');
  const prompt = css.match(/\.command-preset-form-prompt\s*\{[^}]*\}/g)?.join('\n') ?? '';
  assert.match(prompt, /grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.command-preset-form-prompt \.command-preset-form-actions\s*\{[^}]*justify-self:\s*end/);
});

test('FR-UIDS-021 AC-7: MCP multi-line inputs stack in one column and the profile checkboxes share a row', () => {
  const css = read('components/McpControlManager/McpControlDialog.css');
  assert.match(css, /\.mcp-control-textarea-grid\s*\{[^}]*grid-template-columns:\s*minmax\(0,\s*1fr\)/);
  assert.match(css, /\.mcp-control-checkbox-row\s*\{[^}]*display:\s*flex/);
  const tsx = read('components/McpControlManager/McpControlDialog.tsx');
  assert.match(tsx, /className="mcp-control-checkbox-row"[\s\S]{0,400}mcp\.agent\.enabled[\s\S]{0,400}mcp\.agent\.default/);
});
