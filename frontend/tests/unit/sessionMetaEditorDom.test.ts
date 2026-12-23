// FR-SBOARD-015: the session editor window and the two menu entries that lead to it, under jsdom over a fake fetch.
// Runs through test:unit:session-meta (tsx + module mocks).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog, t } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { NO_SESSION_META, sessionMetaStore } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');
const { SessionMetaDialog } = await import('../../src/components/SessionMeta/SessionMetaDialog.tsx');
const { useSessionMetaMenu } = await import('../../src/components/SessionMeta/useSessionMetaMenu.ts');
const { buildTerminalContextMenuItems } = await import('../../src/utils/contextMenuBuilder.ts');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');
type ContextMenuItem = import('../../src/components/ContextMenu/ContextMenu.tsx').ContextMenuItem;
const { SessionMetaMenuDialogs } = await import('../../src/components/SessionMeta/SessionMetaMenuDialogs.tsx');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');
const h = React.createElement;

let phone = false;
const plainMatchMedia = window.matchMedia;
window.matchMedia = ((query: string) => ({ ...plainMatchMedia(query), matches: phone && query === MOBILE_LAYOUT_QUERY })) as typeof window.matchMedia;

const meta = (over: Record<string, unknown> = {}) => ({
  sessionKey: 'A', tabId: 't-A', workspaceId: 'w1', project: { id: 1, name: 'Alpha' }, duty: 'Server API', goal: 'Ship it',
  progress: { state: 'in_progress', summary: 'half way', reportedAt: new Date().toISOString() }, agentNote: null, userMemo: 'look again',
  sources: { project: 'supervisor' }, supervisorSessionKey: null, cwd: null, createdAt: null, updatedAt: null, closedAt: null, ...over,
}) as never;
const project = (id: number, name: string) => ({ id, name, nameSource: 'user', rootPath: null, remoteUrl: null, openSessions: id, closedSessions: 0, createdAt: '', updatedAt: '' }) as never;
const stored = (one: never = meta()) => sessionMetaStore.update(() => ({ kind: 'ready', failed: false, sessions: new Map([['A', one]]), projects: [project(1, 'Alpha'), project(2, 'Beta')] }));

const requests: string[] = [];
/** Holds the answers back until it is resolved. */
let slow: Promise<void> | null = null;
let answer: { status: number; body: unknown } = { status: 200, body: {} };
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  requests.push(`${init?.method ?? 'GET'} ${String(input)} ${String(init?.body ?? '')}`);
  const { status, body } = answer;
  await slow;
  return new Response(JSON.stringify(body), { status });
}) as typeof fetch;

let root: ReturnType<typeof createRoot> | null = null;
let closed = 0;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
async function show(element: React.ReactElement) {
  if (root === null) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => { root!.render(element); });
  await settle();
}
const openEditor = () => show(h(SessionMetaDialog, { sessionKey: 'A', name: 'api-server', closed: false, onClose: () => { closed += 1; } }));
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  closed = 0;
  requests.length = 0;
  answer = { status: 200, body: {} };
  slow = null;
  phone = false;
  document.body.replaceChildren();
  sessionMetaStore.update(() => NO_SESSION_META);
});

const FIELD = { project: 'sessionMeta.field.project', duty: 'sessionMeta.field.duty', goal: 'sessionMeta.field.goal', userMemo: 'sessionMeta.field.userMemo' } as const;
/** The control a label names: what a screen reader would read the label for. */
const control = (field: keyof typeof FIELD) => {
  const label = [...document.querySelectorAll('label')].find((one) => one.textContent === en[FIELD[field]] && one.htmlFor !== '');
  return document.getElementById(label?.htmlFor ?? '-') as HTMLInputElement | null;
};
const radio = (label: string) => [...document.querySelectorAll('label')].find((one) => one.textContent === label)?.querySelector<HTMLInputElement>('input[type="radio"]') ?? null;
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find((one) => (one.getAttribute('aria-label') ?? one.textContent) === label);
async function press(label: string) {
  assert.equal(button(label) !== undefined, true, `no button "${label}"`);
  await act(async () => { button(label)!.click(); });
  await settle();
}
async function type(field: keyof typeof FIELD, value: string) {
  const input = control(field)!;
  const proto = input.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  await act(async () => {
    input.focus();
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(input, value);
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
const key = (field: keyof typeof FIELD, name: string, ctrlKey = false) => act(async () => {
  control(field)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, ctrlKey, bubbles: true, cancelable: true }));
});
const options = () => [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
const optionWords = () => options().map((one) => one.textContent).join('|');
const beside = (field: keyof typeof FIELD) => document.getElementById(control(field)?.getAttribute('aria-describedby') ?? '-')?.textContent ?? '';

const labels = (items: ContextMenuItem[]) => items.map((item) => ('label' in item ? item.label : '---'));
const EDIT = en['sessionMeta.menu.edit'];
const PROGRESS = en['sessionMeta.field.progress'];
const FOUR = ['in_progress', 'blocked', 'review', 'done'].map((state) => en[`sessionMeta.progress.${state}`]);

const tab = { id: 't-A', sessionId: 's-A', sessionKey: 'A', name: 'api-server', colorIndex: 0, cwd: '/work', status: 'idle', createdAt: '', sortOrder: 0, workspaceId: 'w1', shellType: 'bash' } as never;
let menu: ReturnType<typeof useSessionMetaMenu>;
function MenuHost() {
  menu = useSessionMetaMenu();
  return h('p', { id: 'host' }, `${menu.editing?.sessionKey ?? '-'} ${menu.refusal ?? '-'}`);
}
const terminalMenu = () => buildTerminalContextMenuItems({
  tab, tabs: [], maxTabs: 8, onAddTab: () => {}, onCloseTab: () => {}, onCopy: async () => {}, onPaste: async () => {}, hasSelection: false,
  moveWorkspace: { disabled: false, onRequest: () => {} }, sessionMetaItems: menu.itemsFor(tab),
});

test('FR-SBOARD-015 AC-1 the terminal menu offers both entries, the progress one with four states and clear, and neither while the board is off', async () => {
  stored();
  await show(h(MenuHost));
  const items = terminalMenu();
  const at = labels(items).indexOf(EDIT);
  assert.deepEqual(labels(items).slice(at, at + 3), [EDIT, PROGRESS, en['contextMenu.moveWorkspace']]);
  const progress = items[at + 1] as Extract<ContextMenuItem, { label: string }>;
  assert.deepEqual(labels(progress.children ?? []), [...FOUR, '---', en['sessionMeta.progress.clear']]);
  assert.deepEqual((progress.children ?? []).map((one) => 'checked' in one && one.checked), [true, false, false, false, false, false]);
  await act(async () => { (items[at] as { onClick: () => void }).onClick(); });
  assert.equal(document.getElementById('host')?.textContent, 'A -');

  sessionMetaStore.update(() => ({ ...NO_SESSION_META, kind: 'off' }));
  assert.deepEqual(labels(terminalMenu()).filter((label) => label === EDIT || label === PROGRESS), []);
});

test('FR-SBOARD-015 AC-1 the menu saves the chosen progress and keeps the reason of a refusal for the screen', async () => {
  stored();
  await show(h(MenuHost));
  const choose = async (index: number) => {
    const progress = menu.itemsFor(tab)[1] as { children: Array<{ onClick: () => void }> };
    await act(async () => { progress.children[index].onClick(); });
    await settle();
  };
  answer = { status: 200, body: { session: meta({ progress: null }) } };
  await choose(1);
  await choose(5);
  assert.deepEqual(requests, ['PATCH /api/session-meta/A {"progress":{"state":"blocked"}}', 'PATCH /api/session-meta/A {"progress":null}']);
  answer = { status: 404, body: { error: { code: 'SESSION_META_NOT_FOUND', message: 'x' } } };
  await choose(1);
  assert.equal(document.getElementById('host')?.textContent, `- ${en['apiError.SESSION_META_NOT_FOUND']}`);
});

test('FR-SBOARD-015 AC-1 the tab strip menu offers the same entries right under Rename', async () => {
  stored();
  await show(h(React.Fragment, null, h(MenuHost), h(WorkspaceTabBar, {
    tabs: [tab], activeTabId: 't-A', maxTabs: 8, onSelectTab: () => {}, onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
    sessionMetaItemsFor: (one: { sessionKey?: string; name: string }) => menu.itemsFor(one),
  })));
  await act(async () => { document.querySelector('[data-tab-id="t-A"]')!.dispatchEvent(new window.MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });
  const shown = [...document.querySelectorAll('.context-menu-item')].map((item) => item.querySelector('.context-menu-label')?.textContent ?? item.textContent);
  assert.deepEqual(shown.slice(0, 3), [en['common.rename'], EDIT, PROGRESS]);
});

test('FR-SBOARD-015 AC-1 App gives the entries to the tab strip, the terminal menu and the grid menu', () => {
  const app = readText('../../src/App.tsx');
  const mosaic = readText('../../src/components/Grid/MosaicContainer.tsx');
  assert.match(app, /<WorkspaceTabBar[\s\S]*?sessionMetaItemsFor=\{sessionMetaMenu\.itemsFor\}[\s\S]*?\/>/);
  assert.match(app, /<MosaicContainer[\s\S]*?sessionMetaItemsFor=\{sessionMetaMenu\.itemsFor\}[\s\S]*?\/>/);
  assert.match(app, /sessionMetaItems: sessionMetaMenu\.itemsFor\(targetTab\)/);
  assert.match(mosaic, /sessionMetaItems: tab \? sessionMetaItemsFor\?\.\(tab\) : undefined/);
});

test('FR-SBOARD-015 AC-2 the editor opens with the present values and saves only what was changed', async () => {
  stored();
  await openEditor();
  assert.deepEqual((['project', 'duty', 'goal', 'userMemo'] as const).map((field) => control(field)?.value), ['Alpha', 'Server API', 'Ship it', 'look again']);
  assert.equal(radio(FOUR[0])?.checked, true);
  assert.equal(document.body.textContent?.includes(en['sessionMeta.source.supervisor']), true, 'who set the project');
  assert.equal(button(en['common.save'])?.disabled, true, 'nothing changed yet');
  await type('duty', '  Database ');
  await act(async () => { radio(FOUR[2])!.click(); });
  answer = { status: 200, body: { session: meta({ duty: 'Database' }) } };
  await press(en['common.save']);
  assert.deepEqual(requests, ['PATCH /api/session-meta/A {"duty":"Database","progress":{"state":"review"}}']);
  assert.equal(closed, 1);
});

test('FR-SBOARD-015 AC-2 an emptied field is cleared, a field put back is not saved', async () => {
  stored();
  await openEditor();
  await type('goal', 'Other');
  await type('goal', 'Ship it');
  assert.equal(button(en['common.save'])?.disabled, true);
  await type('duty', ' ');
  await type('userMemo', '');
  await act(async () => { radio(en['sessionMeta.none'])!.click(); });
  answer = { status: 200, body: { session: meta() } };
  await press(en['common.save']);
  assert.deepEqual(requests, ['PATCH /api/session-meta/A {"duty":null,"progress":null,"userMemo":null}']);
});

test('FR-SBOARD-015 AC-2 a change from elsewhere shows in the fields nobody touched and leaves the typed one', async () => {
  stored();
  await openEditor();
  await type('duty', 'Database');
  await act(async () => { stored(meta({ duty: 'Theirs', goal: 'New goal' })); });
  assert.deepEqual([control('duty')?.value, control('goal')?.value], ['Database', 'New goal']);
});

test('FR-SBOARD-015 AC-3 the project field suggests what exists, by keyboard too, and offers to make a new one', async () => {
  stored();
  await openEditor();
  await act(async () => { control('project')!.focus(); });
  assert.equal(control('project')?.getAttribute('role'), 'combobox');
  assert.deepEqual(options().map((one) => one.firstElementChild?.textContent), ['Alpha', 'Beta'], 'all of them before anything is typed');
  await type('project', 'bE');
  assert.equal(options()[0].firstElementChild?.textContent, 'Beta');
  assert.equal(options().length, 2, 'the match and the new one');
  await type('project', 'beta');
  assert.equal(options().length, 1, 'an existing name in other letters is not new');
  await key('project', 'ArrowDown');
  assert.equal(document.getElementById(control('project')?.getAttribute('aria-activedescendant') ?? '-')?.getAttribute('aria-selected'), 'true');
  await key('project', 'Enter');
  assert.equal(control('project')?.value, 'Beta');
  assert.equal(options().length, 0);
  await type('project', 'bet');
  assert.equal(options().length, 2);
  await key('project', 'Escape');
  assert.equal(options().length, 0, 'Escape closes the list, also inside a modal window that keeps Escape for itself');
  await type('project', 'Billing');
  assert.equal(optionWords(), t('sessionMeta.project.create', { name: 'Billing' }));
  await act(async () => { options()[0].click(); });
  answer = { status: 200, body: { session: meta() } };
  await press(en['common.save']);
  assert.deepEqual(requests, ['PATCH /api/session-meta/A {"project":"Billing"}']);
});

test('FR-SBOARD-015 AC-4 the memo field says that agents do not see it, and is described by those words', async () => {
  stored();
  await openEditor();
  assert.equal(beside('userMemo').includes(en['sessionMeta.memoNotice']), true);
});

test('FR-SBOARD-015 AC-5 a refusal keeps the text and says why beside the field it is about', async () => {
  stored();
  await openEditor();
  await type('duty', 'Database');
  await type('goal', 'Other');
  answer = { status: 400, body: { error: { code: 'SESSION_META_INVALID', message: 'x', field: 'duty' } } };
  await press(en['common.save']);
  assert.equal(closed, 0);
  assert.deepEqual([control('duty')?.value, control('goal')?.value], ['Database', 'Other']);
  assert.equal(beside('duty').includes(en['apiError.SESSION_META_INVALID']), true);
  assert.equal(control('duty')?.getAttribute('aria-invalid'), 'true');
  assert.equal(control('goal')?.getAttribute('aria-invalid'), null);
  await type('duty', 'Data');
  assert.equal(control('duty')?.getAttribute('aria-invalid'), null, 'the reason was about the old text');
  answer = { status: 404, body: { error: { code: 'SESSION_META_NOT_FOUND', message: 'x' } } };
  await press(en['common.save']);
  assert.equal(document.querySelector('[role="alert"]')?.textContent, en['apiError.SESSION_META_NOT_FOUND']);
  assert.equal(control('duty')?.value, 'Data');
});

test('FR-SBOARD-015 AC-5 text over the limit is told beside its field, counted as the server counts, and cannot be sent', async () => {
  stored();
  await openEditor();
  await type('duty', '\u{1F600}'.repeat(40));
  assert.equal(control('duty')?.getAttribute('aria-invalid'), null, '40 characters, though 80 code units');
  await type('duty', 'x'.repeat(41));
  assert.equal(beside('duty').includes(t('sessionMeta.tooLong', { max: 40, count: 41 })), true);
  assert.equal(button(en['common.save'])?.disabled, true);
});

test('FR-SBOARD-015 AC-5 closing the editor with unsaved text asks first', async () => {
  stored();
  await openEditor();
  await type('duty', 'Database');
  await press(en['common.cancel']);
  assert.equal(closed, 0);
  await press(en['memoryViewer.discard.keep']);
  assert.equal(control('duty')?.value, 'Database');
  await press(en['common.cancel']);
  await press(en['memoryViewer.discard.confirm']);
  assert.equal(closed, 1);
});

test('FR-SBOARD-015 AC-6 Ctrl+Enter saves the project chosen in the list, not the letters typed to find it', async () => {
  stored();
  await openEditor();
  await type('project', 'bet');
  await key('project', 'ArrowDown');
  answer = { status: 200, body: { session: meta() } };
  await key('project', 'Enter', true);
  await settle();
  assert.equal(requests.join(), 'PATCH /api/session-meta/A {"project":"Beta"}');
  assert.equal(closed, 1);
});

test('FR-SBOARD-015 AC-6 Ctrl+Enter saves a project chosen without typing, and does not save the one the session has', async () => {
  stored();
  await openEditor();
  answer = { status: 200, body: { session: meta() } };
  await act(async () => { control('project')!.focus(); });
  await key('project', 'ArrowDown');
  await key('project', 'Enter', true);
  await settle();
  assert.equal(requests.join(), '', 'Alpha is the present one');
  await key('project', 'ArrowDown');
  await key('project', 'ArrowUp');
  await key('project', 'Enter', true);
  await settle();
  assert.equal(requests.join(), 'PATCH /api/session-meta/A {"project":"Beta"}');
});

let openTabs: Array<{ sessionKey: string }> = [];
/** The editor as App has it: opened from the menu, for one session after another. */
const menuEditor = () => show(h(React.Fragment, null, h(MenuHost), h(MenuDialogs)));
const MenuDialogs = () => h(SessionMetaMenuDialogs, { menu, tabs: openTabs });
async function openFromMenu(sessionKey: string) {
  await act(async () => { (menu.itemsFor({ sessionKey, name: sessionKey })[0] as { onClick: () => void }).onClick(); });
  await menuEditor();
}
async function startMenuEditor() {
  openTabs = [{ sessionKey: 'A' }, { sessionKey: 'B' }];
  stored();
  sessionMetaStore.update((view) => ({ ...view, sessions: new Map([...view.sessions, ['B', meta({ sessionKey: 'B', duty: 'Screens' })]]) }));
  await menuEditor();
}
const title = () => document.querySelector('.window-dialog-title')?.textContent ?? '';

test('FR-SBOARD-015 AC-7 a late answer for a closed editor leaves the editor of another session and its text', async () => {
  await startMenuEditor();
  await openFromMenu('A');
  await type('duty', 'Database');
  let arrive = () => {};
  slow = new Promise((resolve) => { arrive = resolve; });
  answer = { status: 200, body: { session: meta({ duty: 'Database' }) } };
  await press(en['common.save']);
  await press(en['common.cancel']);
  await press(en['memoryViewer.discard.confirm']);
  await menuEditor();
  assert.equal(title(), '');
  await openFromMenu('B');
  await type('duty', 'Reviews');
  await act(async () => { arrive(); });
  await settle();
  await menuEditor();
  assert.equal(title().includes(t('sessionMeta.dialog.title', { name: 'B' })), true, title());
  assert.equal(control('duty')?.value, 'Reviews');
});

test('FR-SBOARD-015 AC-8 a session that closes leaves its last values and the typed text in the editor, says so and cannot be saved', async () => {
  await startMenuEditor();
  await openFromMenu('A');
  await type('duty', 'Typing');
  assert.equal(document.body.textContent?.includes(en['sessionsTab.closedMeanwhile']), false);
  assert.equal(button(en['common.save'])?.disabled, false);
  await act(async () => { sessionMetaStore.update((view) => ({ ...view, sessions: new Map() })); });
  openTabs = [{ sessionKey: 'B' }];
  await menuEditor();
  assert.equal((['project', 'duty', 'goal', 'userMemo'] as const).map((field) => control(field)?.value).join('|'), 'Alpha|Typing|Ship it|look again');
  assert.equal(document.querySelector('[role="alert"]')?.textContent, en['sessionsTab.closedMeanwhile']);
  assert.equal(button(en['common.save'])?.disabled, true);
  await key('duty', 'Enter', true);
  await settle();
  assert.equal(requests.join(), '');
});

test('FR-SBOARD-015 AC-8 App tells the editor which tabs are open', () => {
  assert.match(readText('../../src/App.tsx'), /<SessionMetaMenuDialogs menu=\{sessionMetaMenu\} tabs=\{wm\.tabs\} \/>/);
});

async function goBack() {
  await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 40)); });
  await menuEditor();
}

test('FR-SBOARD-015 AC-9 Back on a phone closes only the editor, and asks first when there is unsaved text', async () => {
  phone = true;
  window.history.replaceState({ page: 'app' }, '');
  await startMenuEditor();
  await openFromMenu('A');
  await goBack();
  assert.equal(title(), '');
  assert.equal(JSON.stringify(window.history.state), '{"page":"app"}');

  await openFromMenu('A');
  await type('duty', 'Typing');
  await goBack();
  assert.equal(button(en['memoryViewer.discard.keep']) !== undefined, true, 'asked');
  await press(en['memoryViewer.discard.keep']);
  assert.equal(control('duty')?.value, 'Typing');
  await goBack();
  await press(en['memoryViewer.discard.confirm']);
  await menuEditor();
  await settle();
  assert.equal(title(), '');
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 40)); });
  assert.equal(JSON.stringify(window.history.state), '{"page":"app"}', 'no entry is left behind');
});

test('FR-SBOARD-015 AC-9 on a PC the editor adds nothing to the history', async () => {
  window.history.replaceState({ page: 'app' }, '');
  await startMenuEditor();
  await openFromMenu('A');
  assert.equal(JSON.stringify(window.history.state), '{"page":"app"}');
});

test('FR-SBOARD-024 AC-7 switched off, the menus lose their entries and an open editor closes for good', async () => {
  stored();
  let closes = 0;
  const dialogs = () => h(SessionMetaMenuDialogs, { menu: { itemsFor: () => [], editing: closes === 0 ? { sessionKey: 'A', name: 'api-server' } : null, closeEditor: () => { closes += 1; }, refusal: null, dismissRefusal: () => {} }, tabs: [tab] });
  await show(h(React.Fragment, null, h(MenuHost), dialogs()));
  assert.equal(`${menu.itemsFor(tab).length} ${control('goal') !== null}`, '2 true');
  await act(async () => { sessionMetaStore.update(() => ({ ...NO_SESSION_META, kind: 'disabled' })); });
  assert.equal(`${menu.itemsFor(tab).length} ${closes}`, '0 1');
});
