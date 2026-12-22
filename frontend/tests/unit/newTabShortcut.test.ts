// FR-ARCH-018: Alt+Shift+N opens a new tab like the tab bar + button.
import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { TerminalShortcutKeyDescriptor, TerminalShortcutState } from '../../src/types/terminalShortcut.ts';
import {
  appShortcutForWindowKey,
  isAppShortcutRepeat,
  resolveTerminalShortcut,
} from '../../src/utils/terminalShortcutBindings.ts';
import { actionLabel } from '../../src/components/TerminalShortcutManager/shortcutBindingViewModel.ts';
import { resolveNewTabRequest } from '../../src/hooks/newTabRequest.ts';
import { requestNewTab, subscribeNewTabRequests } from '../../src/utils/newTabRequests.ts';
import { koCatalog } from './i18nTestSetup.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const now = '2026-11-26T00:00:00.000Z';
const state: TerminalShortcutState = { version: 1, lastUpdated: now, profileSelections: [{ scope: 'global', profile: 'xterm-default', updatedAt: now }], bindings: [] };
const tuiState: TerminalShortcutState = { ...state, profileSelections: [{ scope: 'global', profile: 'ai-tui-compat', updatedAt: now }] };

function altShiftN(overrides: Partial<TerminalShortcutKeyDescriptor> = {}): TerminalShortcutKeyDescriptor {
  return { key: 'N', code: 'KeyN', ctrlKey: false, shiftKey: true, altKey: true, metaKey: false, location: 0, repeat: false, ...overrides };
}

function actionIn(event: TerminalShortcutKeyDescriptor, shortcutState: TerminalShortcutState | null = state, imeActive = false): string | null {
  const result = resolveTerminalShortcut({ event, state: shortcutState, workspaceId: 'ws', sessionId: 's', imeActive, hasSelection: false });
  return result.kind === 'matched' ? result.action.type : null;
}

test('FR-ARCH-018 AC-1: Alt+Shift+N in a terminal asks for a new tab in every profile, by the physical key', () => {
  assert.equal(actionIn(altShiftN()), 'new-tab');
  assert.equal(actionIn(altShiftN(), tuiState), 'new-tab');
  // Before the settings load, like the other built-ins.
  assert.equal(actionIn(altShiftN(), null), 'new-tab');
  // Hangul mode: the same key reports U+315C.
  assert.equal(actionIn(altShiftN({ key: String.fromCharCode(0x315C) })), 'new-tab');
  assert.equal(actionIn(altShiftN(), state, true), null);
});

test('FR-ARCH-018 AC-1: Alt+T and Alt+N keep their actions, and Alt+Shift+T and Ctrl+Alt+Shift+N are not the key', () => {
  assert.equal(actionIn(altShiftN({ key: 't', code: 'KeyT', shiftKey: false })), 'toggle-todo');
  assert.equal(actionIn(altShiftN({ ctrlKey: true })), null);
  assert.equal(actionIn(altShiftN({ key: 'n', shiftKey: false })), 'toggle-composer');
  assert.equal(actionIn(altShiftN({ key: 'T', code: 'KeyT' })), null);
});

test('FR-ARCH-018 AC-1: the terminal hands the new-tab key to the app and sends nothing to the program', () => {
  const view = readFileSync(new URL('../../src/components/Terminal/TerminalView.tsx', import.meta.url), 'utf8');
  assert.match(view, /shortcutResolution\.action\.type === 'new-tab'\) \{\s*ev\.preventDefault\(\);\s*requestNewTab\(\);\s*return false;/u);
});

function windowKey(target: { closest?: (selector: string) => unknown } | null, overrides: Partial<{ isComposing: boolean; defaultPrevented: boolean; repeat: boolean }> = {}, descriptor = altShiftN()) {
  return { ...descriptor, isComposing: false, defaultPrevented: false, repeat: false, target, ...overrides };
}
const sidebar = { closest: () => null };
const insideTerminal = { closest: (selector: string) => (selector === '.xterm' ? {} : null) };

test('FR-ARCH-018 AC-2: outside a terminal Alt+Shift+N asks for a new tab, by the same rule as the to-do key', () => {
  assert.equal(appShortcutForWindowKey(windowKey(sidebar), state), 'new-tab');
  assert.equal(appShortcutForWindowKey(windowKey(null), state), 'new-tab');
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, {}, altShiftN({ key: 't', code: 'KeyT', shiftKey: false })), state), 'toggle-todo');
  // Left to the terminal, which handles its own keys.
  assert.equal(appShortcutForWindowKey(windowKey(insideTerminal), state), null);
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, { isComposing: true }), state), null);
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, { repeat: true }), state), null);
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, { defaultPrevented: true }), state), null);
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, {}, altShiftN({ code: 'KeyY', key: 'Y' })), state), null);
});

test('FR-ARCH-018 AC-2: App routes window keys through appShortcutForWindowKey to the new-tab request', () => {
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /appShortcutForWindowKey\(event, terminalShortcutStateRef\.current\)/u);
  assert.match(app, /subscribeNewTabRequests\(/u);
});

test('FR-ARCH-018 AC-3: a user binding on Alt+Shift+N wins, and the action can be bound to another key', () => {
  const passThrough: TerminalShortcutState = {
    ...state,
    bindings: [{
      id: 'u1', scope: 'global', enabled: true, allowRepeat: false, matchByKeyFallback: false, sortOrder: 0, createdAt: now, updatedAt: now,
      key: 'N', code: 'KeyN', ctrlKey: false, shiftKey: true, altKey: true, metaKey: false, location: 0,
      action: { type: 'pass-through' }, description: 'mine',
    }],
  };
  assert.equal(actionIn(altShiftN(), passThrough), null);
  assert.equal(appShortcutForWindowKey(windowKey(sidebar), passThrough), null);

  const ctrlN: TerminalShortcutState = {
    ...state,
    bindings: [{
      id: 'u2', scope: 'global', enabled: true, allowRepeat: false, matchByKeyFallback: false, sortOrder: 0, createdAt: now, updatedAt: now,
      key: 'n', code: 'KeyN', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, location: 0,
      action: { type: 'new-tab' }, description: 'pwa',
    }],
  };
  const ctrlNKey = altShiftN({ key: 'n', code: 'KeyN', ctrlKey: true, shiftKey: false, altKey: false });
  assert.equal(actionIn(ctrlNKey, ctrlN), 'new-tab');
  assert.equal(appShortcutForWindowKey(windowKey(sidebar, {}, ctrlNKey), ctrlN), 'new-tab');
});

test('FR-ARCH-018 AC-3: the shortcut dialog offers and names the new-tab action', () => {
  assert.equal(actionLabel({ type: 'new-tab' }), koCatalog['shortcut.action.newTab']);
  const editor = readFileSync(new URL('../../src/components/TerminalShortcutManager/ShortcutActionEditor.tsx', import.meta.url), 'utf8');
  assert.match(editor, /<option value="new-tab">\{t\('shortcut\.action\.newTab'\)\}<\/option>/u);
});

test('FR-ARCH-018 AC-1: a new tab takes the active tab shell and folder, like the tab bar + button', () => {
  const active = { shellType: 'powershell', cwd: 'C:\\work\\repo' };
  assert.deepEqual(resolveNewTabRequest({ activeTab: active, tabCount: 2, maxTabs: 8 }), { shell: 'powershell', cwd: 'C:\\work\\repo' });
  // The + menu picks a shell: the folder carries over only within the same shell family.
  assert.deepEqual(resolveNewTabRequest({ activeTab: active, tabCount: 2, maxTabs: 8, shell: 'cmd' }), { shell: 'cmd', cwd: 'C:\\work\\repo' });
  assert.deepEqual(resolveNewTabRequest({ activeTab: active, tabCount: 2, maxTabs: 8, shell: 'bash' }), { shell: 'bash', cwd: undefined });
  // No tab yet: the server's defaults.
  assert.deepEqual(resolveNewTabRequest({ activeTab: undefined, tabCount: 0, maxTabs: 8 }), { shell: undefined, cwd: undefined });
});

test('FR-ARCH-018 AC-4: at the tab limit no tab is requested', () => {
  assert.equal(resolveNewTabRequest({ activeTab: { shellType: 'bash', cwd: '/w' }, tabCount: 8, maxTabs: 8 }), null);
  assert.equal(resolveNewTabRequest({ activeTab: { shellType: 'bash', cwd: '/w' }, tabCount: 9, maxTabs: 8 }), null);
});

test('FR-ARCH-018 AC-1: a new-tab request reaches every subscriber until it unsubscribes', () => {
  let calls = 0;
  const off = subscribeNewTabRequests(() => { calls += 1; });
  requestNewTab();
  off();
  requestNewTab();
  assert.equal(calls, 1);
});

test('FR-ARCH-018 AC-1: a held-down app key in a terminal is swallowed, not repeated into the program', () => {
  const held = resolveTerminalShortcut({ event: altShiftN({ repeat: true }), state, workspaceId: 'ws', sessionId: 's', imeActive: false, hasSelection: false });
  assert.equal(isAppShortcutRepeat(held), true);
  const heldTodo = resolveTerminalShortcut({ event: altShiftN({ key: 't', code: 'KeyT', shiftKey: false, repeat: true }), state, workspaceId: 'ws', sessionId: 's', imeActive: false, hasSelection: false });
  assert.equal(isAppShortcutRepeat(heldTodo), true);
  // Before the settings load (or when they fail to), a held key is still one press.
  const heldUnloaded = resolveTerminalShortcut({ event: altShiftN({ repeat: true }), state: null, workspaceId: 'ws', sessionId: 's', imeActive: false, hasSelection: false });
  assert.equal(isAppShortcutRepeat(heldUnloaded), true);
  // A send binding without repeat keeps its old pass-through.
  const send: TerminalShortcutState = { ...state, bindings: [{
    id: 'u1', scope: 'global', profile: 'xterm-default', enabled: true, allowRepeat: false, matchByKeyFallback: false, sortOrder: 0,
    key: 'J', code: 'KeyJ', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, location: 0,
    action: { type: 'send', data: 'x' }, createdAt: now, updatedAt: now,
  } as TerminalShortcutState['bindings'][number]] };
  const heldSend = resolveTerminalShortcut({ event: { key: 'j', code: 'KeyJ', ctrlKey: true, shiftKey: false, altKey: false, metaKey: false, location: 0, repeat: true }, state: send, workspaceId: 'ws', sessionId: 's', imeActive: false, hasSelection: false });
  assert.equal(heldSend.kind, 'skipped');
  assert.equal(isAppShortcutRepeat(heldSend), false);
  const view = read('../../src/components/Terminal/TerminalView.tsx');
  assert.match(view, /if \(isAppShortcutRepeat\(shortcutResolution\)\) \{\n\s*ev\.preventDefault\(\);\n\s*return false;/u);
});

test('FR-ARCH-018 AC-2: no tab is made behind a modal dialog or on the settings screen, from a terminal or not', () => {
  const app = read('../../src/App.tsx');
  // The guard sits on the request subscriber, which both the terminal and the window key reach.
  assert.match(app, /subscribeNewTabRequests\(\(\) => \{\n\s*if \(newTabKeyBlocked\(\)\) return;\n\s*handleTabBarAddTab\(\);/u);
  assert.match(app, /const newTabKeyBlocked = \(\) => screenRef\.current !== 'workspace' \|\| document\.querySelector\('\[aria-modal="true"\]'\) !== null;/u);
});
