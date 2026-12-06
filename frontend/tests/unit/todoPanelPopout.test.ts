import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createTodoPanelStore, todoPanelMenuOption, todoPanelStore, TODO_PANEL_STORAGE_KEY, type TodoPanelStorage } from '../../src/components/Todo/todoPanelStore.ts';
import { buildTerminalContextMenuItems, type BuildTerminalMenuOptions } from '../../src/utils/contextMenuBuilder.ts';
import { koCatalog } from './i18nTestSetup.ts';

// FR-TODO-009: where the to-do list is -- the right-hand panel or a separate browser window -- kept
// beside the panel's other view state, and what the header button, the shortcut and the terminal
// menu do with it. The rendered behaviour is in todoPanelPopoutDom.test.ts.

function memoryStorage(): TodoPanelStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: (key) => { values.delete(key); },
  };
}

test('FR-TODO-009 AC-1: an open panel goes out into a window; a closed one stays where it is', () => {
  const store = createTodoPanelStore(memoryStorage());
  assert.equal(store.getState().placement, 'panel');
  store.popOut();
  assert.equal(store.getState().placement, 'panel', 'nothing to take out while the list is closed');
  store.setOpen(true);
  store.popOut();
  assert.equal(store.getState().placement, 'window');
  assert.equal(store.getState().open, true);
});

test('FR-TODO-009 AC-3: the header button and the shortcut bring the list back to the panel, open', () => {
  const store = createTodoPanelStore(memoryStorage());
  store.setOpen(true);
  store.popOut();
  store.toggle();
  assert.deepEqual([store.getState().open, store.getState().placement], [true, 'panel'], 'docked, not closed');
  store.toggle();
  assert.deepEqual([store.getState().open, store.getState().placement], [false, 'panel'], 'in the panel the button closes as before');
});

test('FR-TODO-009 AC-3: docking keeps the list open; closing the window closes the list and the next open is the panel', () => {
  const store = createTodoPanelStore(memoryStorage());
  store.setOpen(true);
  store.setWidth(420);
  store.changeFontSize(2);
  store.setCollapsed(7, true);
  store.popOut();
  store.dock();
  assert.deepEqual([store.getState().open, store.getState().placement], [true, 'panel']);
  assert.deepEqual([store.getState().width, store.getState().fontSize, store.getState().collapsed], [420, 15, { 7: true }], 'width, text size and folds are kept');
  store.popOut();
  store.setOpen(false);
  assert.deepEqual([store.getState().open, store.getState().placement], [false, 'panel']);
  store.setOpen(true);
  assert.equal(store.getState().placement, 'panel');
});

test('FR-TODO-009 AC-5: being out is not stored, so a reload starts in the panel', () => {
  const storage = memoryStorage();
  const store = createTodoPanelStore(storage);
  store.setOpen(true);
  store.popOut();
  const stored = JSON.parse(storage.getItem(TODO_PANEL_STORAGE_KEY) ?? '{}') as Record<string, unknown>;
  assert.equal('placement' in stored, false, 'placement is not written');
  const reloaded = createTodoPanelStore(storage);
  assert.deepEqual([reloaded.getState().open, reloaded.getState().placement], [true, 'panel']);
});

function menuLabels(todoPanel: BuildTerminalMenuOptions['todoPanel']): string[] {
  return buildTerminalContextMenuItems({
    tab: undefined, tabs: [], maxTabs: 8, onAddTab: () => undefined, onCloseTab: () => undefined,
    onCopy: async () => undefined, onPaste: async () => undefined, hasSelection: false, todoPanel,
  }).flatMap((entry) => (entry.separator ? [] : [entry.label]));
}

test('FR-TODO-009 AC-3 AC-4: the terminal menu offers to bring the list back while it is out, and does so', () => {
  todoPanelStore.setOpen(true);
  todoPanelStore.popOut();
  const option = todoPanelMenuOption();
  assert.equal(option.poppedOut, true);
  assert.ok(menuLabels(option).includes(koCatalog['contextMenu.todo.dock']));
  assert.equal(menuLabels(option).includes(koCatalog['contextMenu.todo.hide']), false);
  option.onToggle();
  assert.deepEqual([todoPanelStore.getState().open, todoPanelStore.getState().placement], [true, 'panel']);
  const docked = todoPanelMenuOption();
  assert.equal(docked.poppedOut, false);
  assert.ok(menuLabels(docked).includes(koCatalog['contextMenu.todo.hide']));
  todoPanelStore.setOpen(false);
});

test('FR-TODO-009 AC-9: the new strings are in both catalogs under the same keys', () => {
  const read = (lang: string) => JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  const en = read('en');
  const ko = read('ko');
  for (const key of ['todo.buttonPoppedOut', 'contextMenu.todo.dock']) {
    assert.equal(typeof en[key], 'string', `en ${key}`);
    assert.equal(typeof ko[key], 'string', `ko ${key}`);
  }
});

test('FR-TODO-009 AC-4: the terminal menu entry reads as returning the list to the page', () => {
  const read = (lang: string) => JSON.parse(readFileSync(new URL(`../../public/locales/messages.${lang}.json`, import.meta.url), 'utf8')) as Record<string, string>;
  assert.equal(read('ko')['contextMenu.todo.dock'], '할 일 목록을 페이지로 되돌리기');
  assert.equal(read('en')['contextMenu.todo.dock'], 'Return the to-do list to the page');
});
