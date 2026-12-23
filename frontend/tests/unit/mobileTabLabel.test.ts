import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mobileTabLabel, tabShortName } from '../../src/components/Workspace/terminalListModel.ts';
import {
  MOBILE_TAB_LABEL_STORAGE_KEY,
  createMobileTabLabelStore,
} from '../../src/components/Workspace/mobileTabLabelStore.ts';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
  };
}

const throwingStorage = {
  getItem(): string | null { throw new Error('blocked'); },
  setItem(): void { throw new Error('blocked'); },
};

const tab = { name: 'irae@mac:~/Workspace/irae/BuilderGate', cwd: '/Users/irae/Workspace/irae/BuilderGate' };

test('FR-UIDS-024 AC-1 AC-6: the folder mode is the short name, the title mode is the session title', () => {
  assert.equal(mobileTabLabel(tab, 'folder'), tabShortName(tab));
  assert.equal(mobileTabLabel(tab, 'folder'), 'BuilderGate');
  assert.equal(mobileTabLabel(tab, 'title'), tab.name);
});

test('FR-UIDS-024 AC-6: nothing stored, an unknown value or a blocked storage shows the session title', () => {
  assert.equal(createMobileTabLabelStore(memoryStorage()).getState(), 'title');
  assert.equal(createMobileTabLabelStore(memoryStorage({ [MOBILE_TAB_LABEL_STORAGE_KEY]: 'banana' })).getState(), 'title');
  assert.equal(createMobileTabLabelStore(throwingStorage).getState(), 'title');
  assert.equal(createMobileTabLabelStore(null).getState(), 'title');
});

test('FR-UIDS-024 AC-6: a stored mode is read back, so a browser that chose the folder name keeps it', () => {
  assert.equal(createMobileTabLabelStore(memoryStorage({ [MOBILE_TAB_LABEL_STORAGE_KEY]: 'folder' })).getState(), 'folder');
  assert.equal(createMobileTabLabelStore(memoryStorage({ [MOBILE_TAB_LABEL_STORAGE_KEY]: 'title' })).getState(), 'title');
});

test('FR-UIDS-024 AC-6: choosing a mode stores it in this browser and tells subscribers at once', () => {
  const storage = memoryStorage();
  const store = createMobileTabLabelStore(storage);
  let calls = 0;
  const unsubscribe = store.subscribe(() => { calls += 1; });
  store.setMode('folder');
  assert.equal(store.getState(), 'folder');
  assert.equal(storage.data.get(MOBILE_TAB_LABEL_STORAGE_KEY), 'folder');
  assert.equal(calls, 1);
  store.setMode('folder');
  assert.equal(calls, 1);
  unsubscribe();
  store.setMode('title');
  assert.equal(calls, 1);
  assert.equal(storage.data.get(MOBILE_TAB_LABEL_STORAGE_KEY), 'title');
});

test('FR-UIDS-024 AC-6: a blocked storage still switches the mode for this page', () => {
  const store = createMobileTabLabelStore(throwingStorage);
  store.setMode('folder');
  assert.equal(store.getState(), 'folder');
});

test('FR-UIDS-024 AC-6: the tab bar, its menu title and the terminal list follow the setting', () => {
  const bar = read('../../src/components/Workspace/WorkspaceTabBar.tsx');
  assert.match(bar, /useMobileTabLabelMode\(\)/);
  assert.match(bar, /compact \? mobileTabLabel\(tab, tabLabelMode\) : tab\.name/);
  assert.match(bar, /compact \? mobileTabLabel\(menuTab, tabLabelMode\) : menuTab\.name/);
  assert.doesNotMatch(bar, /tabShortName/);
  const sheet = read('../../src/components/Workspace/TerminalListSheet.tsx');
  assert.match(sheet, /useMobileTabLabelMode\(\)/);
  assert.match(sheet, /<span className="terminal-list-sheet-item-name">\{mobileTabLabel\(tab, tabLabelMode\)\}<\/span>/);
  assert.doesNotMatch(sheet, /tabShortName/);
});

test('FR-UIDS-024 AC-6: the mobile terminal settings card offers the tab name, the default session title first', () => {
  const page = read('../../src/components/Settings/SettingsPage.tsx');
  assert.match(page, /data-testid="settings-mobile-tab-label"/);
  assert.match(page, /t\('settings\.mobileScroll\.tabLabel'\)/);
  assert.match(page, /mobileTabLabelStore\.setMode\(/);
  const folder = page.indexOf("t('settings.mobileScroll.tabLabelFolder')");
  const title = page.indexOf("t('settings.mobileScroll.tabLabelTitle')");
  assert.ok(title > 0 && folder > title, 'the session title is listed first');
  const search = read('../../src/components/Settings/settingsSearch.ts');
  assert.match(search, /'settings\.mobileScroll\.tabLabel'/);
  const defaultMark = { en: '(default)', ko: '(기본값)' };
  for (const locale of ['en', 'ko'] as const) {
    const messages = JSON.parse(read(`../../public/locales/messages.${locale}.json`)) as Record<string, string>;
    for (const key of ['tabLabel', 'tabLabelHelp', 'tabLabelFolder', 'tabLabelTitle']) {
      assert.ok(messages[`settings.mobileScroll.${key}`], `${locale} has settings.mobileScroll.${key}`);
    }
    assert.ok(messages['settings.mobileScroll.tabLabelTitle'].includes(defaultMark[locale]), `${locale} marks the session title as the default`);
    assert.ok(!messages['settings.mobileScroll.tabLabelFolder'].includes(defaultMark[locale]), `${locale} does not mark the folder name`);
  }
});
