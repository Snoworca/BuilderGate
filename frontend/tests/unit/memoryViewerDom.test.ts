// FR-MEM-030..033: the "Agent memory" window under jsdom, over a fake server that pages, refuses and
// changes under the reader. The socket is faked. Runs through test:unit:memory-index (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';
import type { MemoryItem, MemoryViewerClient, RoleHistoryItem } from '../../src/components/MemoryViewer/memoryViewerModel.ts';

installJsdomEnvironment();

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
let status = 'connected';
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status, clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        handlers.set(type, (handlers.get(type) ?? new Set<Handler>()).add(handler));
        return () => { handlers.get(type)?.delete(handler); };
      },
    }),
  },
});
const downloads: Array<{ blob: Blob; fileName: string }> = [];
mock.module('../../src/utils/downloadBlob.ts', { namedExports: { downloadBlob: (blob: Blob, fileName: string) => { downloads.push({ blob, fileName }); } } });

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog, t } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { MemoryViewerWindow } = await import('../../src/components/MemoryViewer/MemoryViewerWindow.tsx');
const { createMemorySearchStore } = await import('../../src/components/MemoryIndex/memorySearchStore.ts');
const { Header } = await import('../../src/components/Header/Header.tsx');
const h = React.createElement;

const at = (minute: number) => new Date(Date.UTC(2026, 11, 22, 0, minute)).toISOString();
const alpha = { kind: 'session' as const, sessionKey: 'A', alias: 'Alpha', tabOpen: true };
const user = { kind: 'user' as const, sessionKey: null, alias: null, tabOpen: false };
const item = (id: number, over: Partial<MemoryItem> = {}): MemoryItem => ({
  id, content: `note ${id}`, scope: 'global', workspaceId: null, author: alpha, updatedBy: alpha, createdAt: at(id), updatedAt: at(id), ...over,
});

/** A server in memory: newest first, 50 at a time, substring search, one forced refusal per write. */
function fakeServer(start: MemoryItem[]) {
  let items = [...start];
  const calls: string[] = [];
  let refuse: Record<string, unknown> | null = null;
  let down: Record<string, unknown> | null = null;
  let mode = 'bm25';
  const refusal = (error: Record<string, unknown>) => ({ code: undefined, message: 'refused', existing: null, current: null, reason: null, ...error }) as never;
  const sorted = () => [...items].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
  const client: MemoryViewerClient = {
    browse: async ({ scope, workspaceId, query, cursor }) => {
      calls.push(`browse ${scope} ${workspaceId} ${query} ${cursor ?? '-'}`);
      if (down) return { ok: false, refusal: refusal(down) };
      const found = sorted().filter((one) => (scope === 'all' || one.scope === scope) && (!workspaceId || one.workspaceId === workspaceId) && one.content.includes(query));
      const from = Number(cursor ?? 0);
      return { ok: true, value: {
        items: found.slice(from, from + 50), total: found.length, nextCursor: found.length > from + 50 ? String(from + 50) : null,
        search: query ? { mode } : null,
        usage: { limitChars: 100_000, scopes: items.some((one) => one.workspaceId === 'gone-1') ? [{ scope: 'workspace', workspaceId: 'gone-1', usedChars: 4, items: 1 }] : [] },
      } };
    },
    add: async (input) => {
      calls.push(`add ${input.scope} ${input.workspaceId ?? '-'} ${input.content}`);
      if (refuse) return { ok: false, refusal: refusal(refuse) };
      const added = item(900 + items.length, { ...input, workspaceId: input.workspaceId ?? null, author: user, updatedBy: user, updatedAt: at(900) });
      items = [added, ...items];
      return { ok: true, value: added };
    },
    replace: async (id, input) => {
      calls.push(`replace ${id} ${input.expectedUpdatedAt} ${input.content}`);
      if (refuse) return { ok: false, refusal: refusal(refuse) };
      const stored = items.find((one) => one.id === id);
      if (!stored) return { ok: false, refusal: refusal({ code: 'TARGET_NOT_FOUND' }) };
      if (stored.updatedAt !== input.expectedUpdatedAt) return { ok: false, refusal: refusal({ code: 'MEMORY_CHANGED', current: stored }) };
      const next = { ...stored, content: input.content, updatedBy: user, updatedAt: at(901) };
      items = items.map((one) => (one.id === id ? next : one));
      return { ok: true, value: next };
    },
    remove: async (ids) => {
      calls.push(`remove ${ids.join(',')}`);
      items = items.filter((one) => !ids.includes(one.id));
      return { ok: true, value: ids };
    },
    removeAll: async () => { throw new Error('not used by the window'); },
    roleHistory: async (cursor) => {
      calls.push(`history ${cursor ?? '-'}`);
      return { ok: true, value: cursor ? { items: [event(1)], nextCursor: null } : { items: [event(3), event(2, 'demoted')], nextCursor: '2' } };
    },
  };
  return {
    client, calls,
    set: (next: MemoryItem[]) => { items = next; },
    get: () => items,
    refuseWith: (error: Record<string, unknown> | null) => { refuse = error; },
    downWith: (error: Record<string, unknown> | null) => { down = error; },
    searchBy: (next: string) => { mode = next; },
  };
}
const event = (id: number, name = 'registered'): RoleHistoryItem => ({
  id, at: at(id), event: name, role: 'coordinator', session: { sessionKey: 'A', alias: 'Alpha' }, actor: { kind: 'user', sessionKey: null, alias: null },
});

const role = (sessionKey: string, alias: string, kind: 'lead' | 'coordinator') => ({
  sessionKey, alias, role: kind, currentSessionId: null, workspaceId: 'w1', workspaceName: 'One', tabOpen: true,
  registeredBy: { kind: 'user' as const, sessionKey: null, alias: null }, registeredAt: at(1),
});
const ROLES = { lead: role('L', 'Boss', 'lead'), coordinators: [role('C1', 'Cora', 'coordinator'), role('C2', 'Cody', 'coordinator')], serverTime: at(1) };

let root: ReturnType<typeof createRoot> | null = null;
let closed = 0;
const store = createMemorySearchStore();
const settle = (ms = 5) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
let draw: () => Promise<void> = async () => undefined;

async function open(server: ReturnType<typeof fakeServer>, props: { surface?: 'window' | 'mobile' } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  draw = async () => {
    await act(async () => {
      root!.render(h(MemoryViewerWindow, {
        surface: props.surface ?? 'window', client: server.client, onClose: () => { closed += 1; },
        workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }], tabs: [], activeWorkspaceId: 'w1', memorySearch: store, roles: ROLES,
      }));
    });
    await settle();
  };
  await draw();
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  await settle();
  root = null;
  status = 'connected';
  closed = 0;
  downloads.length = 0;
  localStorage.clear();
  store.set({ connected: true, received: null });
  document.body.replaceChildren();
});

const $ = <T extends HTMLElement = HTMLElement>(selector: string) => document.querySelector<T>(selector);
const $$ = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)];
const text = (selector: string) => $(selector)?.textContent ?? '';
const rows = () => $$('[data-memory-id]');
const rowIds = () => rows().map((row) => row.dataset.memoryId).join(',');
const button = (label: string, within = 'body') => $$(`${within} button`).find((one) => (one.getAttribute('aria-label') ?? one.textContent) === label && !one.closest('[hidden]'));
async function press(label: string, within?: string) {
  const found = button(label, within);
  assert.equal(found !== undefined, true, `no button "${label}"`);
  await act(async () => { found!.click(); });
  await settle();
}
async function openRow(id: number) {
  await act(async () => { $(`[data-memory-id="${id}"] .memory-row-open`)!.click(); });
  await settle();
}
async function check(id: number) {
  await act(async () => { $<HTMLInputElement>(`[data-memory-id="${id}"] input`)!.click(); });
}
async function type(selector: string, value: string) {
  const field = $<HTMLTextAreaElement>(selector)!;
  const proto = field.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : (window as unknown as { HTMLInputElement: typeof HTMLInputElement }).HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new window.Event('input', { bubbles: true }));
  });
}
async function choose(selector: string, value: string) {
  const field = $<HTMLSelectElement>(selector)!;
  await act(async () => { field.value = value; field.dispatchEvent(new window.Event('change', { bubbles: true })); });
  await settle();
}
const emit = async (type: string, data: unknown) => {
  await act(async () => { for (const handler of handlers.get(type) ?? []) handler(data); });
  await settle();
};
const many = (count: number) => Array.from({ length: count }, (_v, n) => item(n + 1));

test('FR-MEM-030 AC-2: opening lists the newest first with the first item in full, and the end of the list loads the next 50', async () => {
  const server = fakeServer(many(60));
  await open(server);
  assert.equal(rows().length, 50);
  assert.equal(rows()[0].dataset.memoryId, '60');
  assert.equal(text('.memory-detail-content'), 'note 60');
  const list = $('.memory-list')!;
  await act(async () => { list.dispatchEvent(new window.Event('scroll')); });
  await settle();
  assert.equal(rows().length, 60);
  assert.equal(server.calls.filter((call) => call.startsWith('browse')).join('|'), 'browse all   -|browse all   50', 'one read on opening, one at the end');
});

test('FR-MEM-030 AC-2: the scope filter last chosen comes back on the next opening', async () => {
  const server = fakeServer([item(1), item(2, { scope: 'workspace', workspaceId: 'w1' }), item(3, { scope: 'workspace', workspaceId: 'w2' })]);
  await open(server);
  await press(en['memoryViewer.scope.workspace'], '.memory-toolbar');
  assert.equal(rowIds(), '3,2');
  await choose('.memory-workspace-filter', 'w1');
  assert.equal(rowIds(), '2');
  await act(async () => { root!.unmount(); });
  document.body.replaceChildren();
  await open(server);
  assert.equal(rowIds(), '2');
  assert.equal($<HTMLSelectElement>('.memory-workspace-filter')?.value, 'w1');
});

test('FR-MEM-030 AC-3 AC-8: a row names scope, Workspace, preview, author and time; scope is words in a bordered chip, never a left strip', async () => {
  await open(fakeServer([
    item(1, { author: user }), item(2, { scope: 'workspace', workspaceId: 'w1' }), item(3, { scope: 'workspace', workspaceId: 'gone-1' }),
  ]));
  const [gone, one, byUser] = rows().map((row) => row.textContent ?? '');
  assert.equal(gone.includes(en['memoryViewer.workspace.deleted']) && gone.includes('gone-1'), true, gone);
  assert.equal(one.includes('One') && one.includes('Alpha') && one.includes('note 2'), true, one);
  assert.equal(byUser.includes(en['memoryViewer.author.user']) && byUser.includes(en['memoryViewer.scope.global']), true, byUser);
  assert.equal(rows().every((row) => row.querySelector('time')?.dateTime !== ''), true);
  assert.equal($$('.memory-row .memory-scope-chip').length, 3);
  const css = readText('../../src/components/MemoryViewer/MemoryViewer.css').replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(css, /\.memory-scope-chip[^{]*\{[^}]*border:\s*1px solid/u);
  assert.doesNotMatch(css, /border-(?:left|inline-start)(?!-radius)|inset\s+\d|::before/u);
});

test('FR-MEM-030 AC-4: a search runs once, 250 ms after the typing stops, and says when it matched plain text', async () => {
  const server = fakeServer([item(1, { content: 'port 2222' }), item(2)]);
  await open(server);
  const before = server.calls.length;
  await type('.memory-search', 'po');
  await settle(100);
  await type('.memory-search', 'port');
  await settle(150);
  assert.equal(server.calls.length, before, 'not yet');
  await settle(200);
  assert.equal(server.calls.slice(before).join('|'), 'browse all  port -');
  assert.equal(rowIds(), '1');
  assert.equal(text('.memory-list-head').includes(en['memoryViewer.order.relevance']), true);
  assert.equal($('.memory-substring'), null);
  server.searchBy('substring');
  await type('.memory-search', 'port 2');
  await settle(300);
  assert.equal(text('.memory-substring').includes(en['memoryViewer.substring']), true);
});

test('FR-MEM-030 AC-5: a change or a reconnect re-reads the loaded list and keeps the choice and the place in the list', async () => {
  const server = fakeServer(many(60));
  await open(server);
  const list = $('.memory-list')!;
  await act(async () => { list.dispatchEvent(new window.Event('scroll')); });
  await settle();
  await openRow(30);
  // jsdom lays nothing out: every row is 10 px high here.
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', { configurable: true, get(this: HTMLElement) { return rows().indexOf(this) * 10; } });
  try {
    Object.defineProperty(list, 'scrollHeight', { configurable: true, value: 600 });
    list.scrollTop = 300;
    await act(async () => { list.dispatchEvent(new window.Event('scroll')); });
    server.set([item(70), ...server.get()]);
    await emit('memory:changed', { kind: 'added', ids: [70] });
    assert.equal(rows()[0].dataset.memoryId, '70');
    assert.equal(rows().length >= 60, true, 'as many as were loaded');
    assert.equal(list.scrollTop, 310, 'the same rows stay in view');
    assert.equal(text('.memory-detail-content'), 'note 30');
    assert.equal(rows()[0].textContent?.includes(en['memoryViewer.new']), true);
  } finally {
    delete (HTMLElement.prototype as unknown as Record<string, unknown>).offsetTop;
  }
  server.set([item(71), ...server.get()]);
  status = 'disconnected';
  await draw();
  status = 'connected';
  await draw();
  assert.equal(rows()[0].dataset.memoryId, '71');
  assert.equal(text('.memory-detail-content'), 'note 30');
});

test('FR-MEM-030 AC-6: on a phone the list and the detail take turns, and Back or the back gesture returns to the list', async () => {
  await open(fakeServer(many(3)), { surface: 'mobile' });
  const shown = () => `${$('.memory-list-pane')?.hidden === false ? 'list' : ''}${$('.memory-detail')?.hidden === false ? 'detail' : ''}`;
  assert.equal($('[data-memory-surface="mobile"]') !== null, true);
  assert.equal(shown(), 'list');
  await openRow(2);
  assert.equal(shown(), 'detail');
  assert.equal(text('.memory-detail-content'), 'note 2');
  await press(en['memoryViewer.backToList']);
  assert.equal(shown(), 'list');
  await openRow(1);
  await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
  await settle();
  assert.equal(shown(), 'list');
  assert.equal(closed, 0);
  await act(async () => { window.history.back(); await new Promise((resolve) => setTimeout(resolve, 50)); });
  assert.equal(closed, 1);
});

test('FR-MEM-030 AC-7: with memory off a banner says so and the list stays; without the store the reason replaces the list', async () => {
  const server = fakeServer(many(2));
  store.set({ connected: true, received: { receivedAt: 0, status: { state: 'disabled', analyzer: null, progress: null, since: at(0), busySince: null, busyElapsedMs: null, reason: null } } });
  await open(server);
  assert.equal(text('.memory-off').includes(en['memoryViewer.off.title']), true);
  assert.equal(rows().length, 2);
  await act(async () => { root!.unmount(); });
  document.body.replaceChildren();
  server.downWith({ code: 'MEMORY_STORE_UNAVAILABLE', reason: 'schema 9 is newer' });
  await open(server);
  assert.equal(rows().length, 0);
  assert.equal($('.memory-list'), null);
  assert.equal(text('.memory-unavailable').includes('schema 9 is newer'), true);
});

const EDITOR = '.memory-editor textarea';
const saveButton = () => button(en['memoryViewer.save']) as HTMLButtonElement;

test('FR-MEM-031 AC-1: Edit and Save replace the whole content; over 2,000 characters Save is off', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'x'.repeat(2001));
  assert.equal(saveButton().disabled, true);
  await type(EDITOR, 'x'.repeat(2000));
  assert.equal(saveButton().disabled, false);
  await type(EDITOR, 'rewritten');
  await press(en['memoryViewer.save']);
  assert.equal(server.calls.includes(`replace 2 ${at(2)} rewritten`), true);
  assert.equal($(EDITOR), null);
  assert.equal(text('.memory-detail-content'), 'rewritten');
});

test('FR-MEM-031 AC-2: a refusal keeps the text and says why above it; a duplicate offers the memory that exists', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  server.refuseWith({ code: 'MEMORY_FULL', message: 'The scope is full' });
  await press(en['memoryViewer.save']);
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'mine');
  assert.equal(text('.memory-editor [role="alert"]').includes('The scope is full'), true);
  const editor = $('.memory-editor')!.innerHTML;
  assert.equal(editor.indexOf('role="alert"') < editor.indexOf('<textarea'), true, 'above the box');
  assert.equal(button(en['memoryViewer.goToExisting']), undefined);
  server.refuseWith({ code: 'MEMORY_DUPLICATE', message: 'There already is one', existing: item(500, { content: 'mine' }) });
  await press(en['memoryViewer.save']);
  await press(en['memoryViewer.goToExisting']);
  await press(en['memoryViewer.discard.confirm']);
  assert.equal(text('.memory-detail').includes('#500'), true, 'also when the list has not loaded it');
});

test('FR-MEM-031 AC-3: when someone else changes the memory being edited, only the named button overwrites', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  server.set([item(1), item(2, { content: 'theirs', updatedAt: at(50) })]);
  await emit('memory:changed', { kind: 'updated', ids: [2] });
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'mine');
  assert.equal(saveButton(), undefined, 'the plain Save is gone');
  await press(en['memoryViewer.conflict.view']);
  assert.equal(text('.memory-conflict-content'), 'theirs');
  await press(en['memoryViewer.conflict.overwrite']);
  assert.equal(server.calls.includes(`replace 2 ${at(50)} mine`), true);
  assert.equal(text('.memory-detail-content'), 'mine');
});

test('FR-MEM-031 AC-3: a change the window had not heard of comes back as the refusal and is shown the same way', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  server.set([item(1), item(2, { content: 'theirs', updatedAt: at(50) })]);
  await press(en['memoryViewer.save']);
  assert.equal(server.get().find((one) => one.id === 2)?.content, 'theirs', 'nothing overwritten');
  assert.equal(button(en['memoryViewer.conflict.overwrite']) !== undefined, true);
});

test('FR-MEM-031 AC-2 AC-3: a memory deleted under the editor keeps the text and offers to save it as a new one', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  server.set([item(1)]);
  await emit('memory:changed', { kind: 'removed', ids: [2] });
  assert.equal(text('.memory-detail').includes(en['memoryViewer.gone']), true);
  await press(en['memoryViewer.saveAsNew']);
  assert.equal(server.calls.includes('add global - mine'), true);
});

test('FR-MEM-034 AC-4: when all memories are deleted elsewhere the open window empties its list and keeps the text being written', async () => {
  const server = fakeServer(many(60));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  await check(50);
  server.set([]);
  await emit('memory:changed', { kind: 'removed', ids: many(60).map(({ id }) => id) });
  assert.equal(rows().length, 0);
  assert.equal(text('.memory-empty'), en['memoryViewer.empty.list']);
  assert.equal($('.memory-selection'), null);
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'mine');
  assert.equal(button(en['memoryViewer.saveAsNew']) !== undefined, true);
});

test('FR-MEM-034 AC-2: App hands the settings card the memory calls and the Workspace names for the export', () => {
  assert.match(readText('../../src/App.tsx'), /<SettingsPage[\s\S]{0,400}memoryClient=\{memoryViewerApi\}\s+workspaces=\{wm\.workspaces\}/);
});

test('FR-MEM-031 AC-3 AC-5: deleting the memory being edited from the list keeps the text too', async () => {
  const server = fakeServer(many(2));
  await open(server);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'mine');
  await check(2);
  await press(en['memoryViewer.delete'], '.memory-selection');
  await act(async () => { $('[role="alertdialog"] .btn-submit')!.click(); });
  await settle();
  assert.equal(server.get().length, 1);
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'mine');
  assert.equal(button(en['memoryViewer.saveAsNew']) !== undefined, true);
});

test('FR-MEM-031 AC-4: a new memory starts in the current Workspace and Global has to be chosen', async () => {
  const server = fakeServer(many(1));
  await open(server);
  await press(en['memoryViewer.add']);
  assert.equal(text('.memory-editor').includes(en['memoryViewer.globalNotice']), false);
  await type(EDITOR, 'first');
  await press(en['memoryViewer.save']);
  assert.equal(server.calls.includes('add workspace w1 first'), true);
  await press(en['memoryViewer.add']);
  await press(en['memoryViewer.scope.global'], '.memory-editor');
  assert.equal(text('.memory-editor').includes(en['memoryViewer.globalNotice']), true);
  await type(EDITOR, 'second');
  await press(en['memoryViewer.save']);
  assert.equal(server.calls.includes('add global - second'), true);
});

test('FR-MEM-031 AC-5 / FR-MEM-033 AC-3: deleting asks first with Cancel focused, and the question can export the items', async () => {
  const server = fakeServer(many(4));
  await open(server);
  await check(1);
  await check(3);
  await press(en['memoryViewer.delete'], '.memory-selection');
  assert.equal($('[role="alertdialog"]') !== null, true);
  assert.equal(document.activeElement?.textContent, en['common.cancel']);
  assert.equal(server.calls.some((call) => call.startsWith('remove')), false);
  await press(en['memoryViewer.delete.exportFirst'], '[role="alertdialog"]');
  assert.equal(downloads.length, 1);
  assert.equal(JSON.parse(await downloads[0].blob.text()).items.length, 2);
  await act(async () => { $('[role="alertdialog"] .btn-submit')!.click(); });
  await settle();
  assert.equal(server.calls.includes('remove 1,3') || server.calls.includes('remove 3,1'), true);
  assert.equal(rowIds(), '4,2');
  assert.equal($('.memory-selection'), null);
});

test('FR-MEM-031 AC-5: one memory is deleted from its detail; more than 100 selected cannot be', async () => {
  const server = fakeServer(many(120));
  await open(server);
  await press(en['memoryViewer.delete'], '.memory-detail');
  await press(en['common.cancel'], '[role="alertdialog"]');
  assert.equal(server.get().length, 120);
  const list = $('.memory-list')!;
  for (let n = 0; n < 2; n += 1) {
    await act(async () => { list.dispatchEvent(new window.Event('scroll')); });
    await settle();
  }
  await check(1);
  await press(en['memoryViewer.selectShown'], '.memory-selection');
  assert.equal((button(en['memoryViewer.delete'], '.memory-selection') as HTMLButtonElement).disabled, true);
});

test('FR-MEM-031 AC-6: unsaved text is asked about before another memory opens or the window closes', async () => {
  await open(fakeServer(many(3)));
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'unsaved');
  await openRow(1);
  assert.equal(document.activeElement?.textContent, en['memoryViewer.discard.keep']);
  await press(en['memoryViewer.discard.keep']);
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'unsaved');
  let reached = 0;
  const count = () => { reached += 1; };
  document.addEventListener('keydown', count);
  await act(async () => { $(EDITOR)!.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  document.removeEventListener('keydown', count);
  await settle();
  assert.equal($('[role="alertdialog"]') !== null, true);
  assert.equal(reached, 0, 'the Escape that asks must not reach the question, which would take it as Cancel');
  await press(en['memoryViewer.discard.keep']);
  await press(en['common.close']);
  assert.equal(closed, 0);
  await press(en['memoryViewer.discard.keep']);
  await openRow(1);
  await press(en['memoryViewer.discard.confirm']);
  assert.equal(text('.memory-detail-content'), 'note 1');
  await press(en['common.close']);
  assert.equal(closed, 1, 'nothing unsaved: closes at once');
});

test('FR-MEM-032 AC-2 AC-4: the roles tab shows the lead, every coordinator and the history, and no button that changes a role', async () => {
  const server = fakeServer(many(1));
  await open(server);
  assert.equal(server.calls.includes('history -'), false, 'read when the tab is first shown');
  await press(en['memoryViewer.tab.roles']);
  const current = $$('.memory-role-card').map((card) => card.textContent ?? '');
  assert.equal(current.length, 3);
  assert.equal(current[0].includes('Boss') && current[1].includes('Cora') && current[2].includes('Cody'), true);
  assert.equal($$('.memory-role-event').length, 2);
  const line = text('.memory-role-event');
  assert.equal([en['memoryViewer.role.event.registered'], en['sessionRole.coordinator.label'], 'Alpha', en['memoryViewer.author.user']].every((word) => line.includes(word)), true, line);
  // DR-MEM-002 AC-10: a row of an older server still reads as what it was.
  assert.equal(($$('.memory-role-event')[1].textContent ?? '').includes(en['memoryViewer.role.event.demoted']), true);
  assert.equal($('.memory-role-event time') !== null, true);
  assert.equal($$('.memory-roles button').map((one) => one.textContent).join('|'), en['memoryViewer.role.more']);
  await press(en['memoryViewer.role.more']);
  assert.equal($$('.memory-role-event').length, 3);
  assert.equal($$('.memory-roles button').length, 0);
});

test('FR-MEM-032 AC-3: roles:changed reads the history again', async () => {
  const server = fakeServer(many(1));
  await open(server);
  await press(en['memoryViewer.tab.roles']);
  const before = server.calls.filter((call) => call === 'history -').length;
  await emit('roles:changed', ROLES);
  assert.equal(server.calls.filter((call) => call === 'history -').length, before + 1);
});

test('FR-MEM-033 AC-1: export takes the checked items, or else everything the filter holds, loaded or not', async () => {
  await open(fakeServer(many(60)));
  await press(en['memoryViewer.export']);
  assert.equal(rows().length, 50);
  assert.equal(JSON.parse(await downloads[0].blob.text()).items.length, 60);
  await check(60);
  await press(en['memoryViewer.export'], '.memory-selection');
  assert.equal(JSON.parse(await downloads[1].blob.text()).items.map((one: { id: number }) => one.id).join(), '60');
});

test('FR-MEM-030 AC-1: the header Tools menu opens the window', async () => {
  let opened = 0;
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(h(Header, { isMobile: false, onLogout: () => {}, onOpenSettings: () => {}, onOpenMemoryViewer: () => { opened += 1; } } as never)); });
  await press(en['header.tools']);
  const entry = $$('[role="menuitem"]').find((one) => (one.textContent ?? '').includes(en['memoryViewer.title']));
  await act(async () => { entry?.click(); });
  assert.equal(opened, 1);
});

test('FR-MEM-030 AC-1: App opens one lazy window from Tools, the drawer, the settings card and the indicator', () => {
  const app = readText('../../src/App.tsx');
  assert.equal(app.match(/onOpenMemoryViewer=\{openMemoryViewer\}/g)?.length, 3, 'header, drawer and settings');
  assert.match(app, /<MemoryIndexIndicator store=\{memorySearch\} onOpen=\{openMemoryViewer\} \/>/);
  assert.match(app, /lazy\(\(\) => import\('\.\/components\/MemoryViewer\/MemoryViewerWindow'\)/);
  assert.equal(t('memoryViewer.title'), 'Agent memory');
});

test('FR-MEM-031 AC-7: a narrower screen or another pointer while the window is open keeps the text being written', async () => {
  const props: { surface: 'window' | 'mobile' } = { surface: 'window' };
  await open(fakeServer(many(3)), props);
  await press(en['memoryViewer.edit']);
  await type(EDITOR, 'unsaved');
  props.surface = 'mobile';
  await draw();
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'unsaved');
  props.surface = 'window';
  await draw();
  assert.equal($<HTMLTextAreaElement>(EDITOR)?.value, 'unsaved');
});

test('FR-MEM-033 AC-4: a checked memory that changed elsewhere is exported with the text on screen', async () => {
  const server = fakeServer(many(3));
  await open(server);
  await check(1);
  await check(2);
  const changed = (content: string) => {
    server.set(server.get().map((one) => (one.id === 1 ? { ...one, content, updatedAt: at(500) } : one)));
    return emit('memory:changed', { kind: 'updated', ids: [1] });
  };
  const exported = async (index: number) => JSON.parse(await downloads[index].blob.text()).items.map((one: { content: string }) => one.content).join();
  await changed('second text');
  await press(en['memoryViewer.export'], '.memory-selection');
  assert.equal(await exported(0), 'second text,note 2');
  await press(en['memoryViewer.delete'], '.memory-selection');
  await changed('third text');
  await press(en['memoryViewer.delete.exportFirst'], '[role="alertdialog"]');
  assert.equal(await exported(1), 'third text,note 2');
});
