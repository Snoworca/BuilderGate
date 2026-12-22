// FR-MEM-034: the button of the memory settings card that deletes every memory, under jsdom over a fake server.
// The socket is faked. Runs through test:unit:memory-index (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';
import type { MemoryItem, MemoryRefusal, MemoryViewerClient } from '../../src/components/MemoryViewer/memoryViewerModel.ts';

installJsdomEnvironment();

const handlers = new Set<(data: unknown) => void>();
const actions = {
  registerAppEventHandler: (type: string, handler: (data: unknown) => void) => {
    if (type === 'memory:changed') handlers.add(handler);
    return () => { handlers.delete(handler); };
  },
};
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: { useWebSocketState: () => ({ status: 'connected', clientId: null }), useWebSocketActions: () => actions },
});
const downloads: Blob[] = [];
mock.module('../../src/utils/downloadBlob.ts', { namedExports: { downloadBlob: (blob: Blob) => { downloads.push(blob); } } });

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog, tn } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DeleteAllMemories } = await import('../../src/components/Settings/DeleteAllMemories.tsx');
const { memoryViewerApi } = await import('../../src/services/api.ts');

const writer = { kind: 'user' as const, sessionKey: null, alias: null, tabOpen: false };
const item = (id: number, workspaceId: string | null = null): MemoryItem => ({
  id, content: `note ${id}`, scope: workspaceId === null ? 'global' : 'workspace', workspaceId, author: writer, updatedBy: writer, createdAt: 'x', updatedAt: 'x',
});
const many = (count: number) => Array.from({ length: count }, (_v, n) => item(n + 1));
const refusal = (code: string): MemoryRefusal => ({ code, message: `refused: ${code}`, existing: null, current: null, reason: null });

/** A server in memory, 50 items a page; `hold` makes the next answer wait for release(). */
function fakeServer(start: MemoryItem[]) {
  const server = { items: start, down: null as string | null, refuse: null as string | null, deletions: 0, hold: false, release: () => {} };
  const answered = () => (server.hold ? new Promise<void>((resolve) => { server.release = () => { server.hold = false; resolve(); }; }) : Promise.resolve());
  const client: Pick<MemoryViewerClient, 'browse' | 'removeAll'> = {
    browse: async ({ cursor }) => {
      await answered();
      if (server.down) return { ok: false, refusal: refusal(server.down) };
      const from = Number(cursor ?? 0);
      const scopes = [null, ...new Set(server.items.flatMap(({ workspaceId }) => workspaceId ?? []))].map((workspaceId) => ({
        scope: workspaceId === null ? 'global' as const : 'workspace' as const, workspaceId, usedChars: 1,
        items: server.items.filter((one) => one.workspaceId === workspaceId).length,
      }));
      return { ok: true, value: {
        items: server.items.slice(from, from + 50), total: server.items.length, nextCursor: server.items.length > from + 50 ? String(from + 50) : null,
        search: null, usage: { limitChars: 100_000, scopes },
      } };
    },
    removeAll: async () => {
      server.deletions += 1;
      await answered();
      if (server.refuse) return { ok: false, refusal: refusal(server.refuse) };
      const count = server.items.length;
      server.items = [];
      return { ok: true, value: count };
    },
  };
  return { server, client };
}

let root: ReturnType<typeof createRoot> | null = null;
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
async function open(client: Pick<MemoryViewerClient, 'browse' | 'removeAll'>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(React.createElement(DeleteAllMemories, { client, workspaces: [{ id: 'w1', name: 'One' }] })); });
  await settle();
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); });
  document.body.replaceChildren();
  downloads.length = 0;
});

const DIALOG = '[role="alertdialog"]';
const text = (selector: string) => document.querySelector(selector)?.textContent ?? '';
const dialogOpen = () => document.querySelector(DIALOG) !== null;
const button = (label: string) => [...document.querySelectorAll('button')].find((one) => one.textContent === label);
async function press(label: string) {
  assert.equal(button(label) !== undefined, true, `no button "${label}"`);
  await act(async () => { button(label)!.click(); });
  await settle();
}
/** The label of a busy button is drawn twice, so it is found by its class. */
async function confirm() {
  await act(async () => { document.querySelector<HTMLButtonElement>(`${DIALOG} .btn-submit`)!.click(); });
  await settle();
}
const changed = async () => {
  await act(async () => { for (const handler of handlers) handler({ kind: 'added', ids: [1] }); });
  await settle();
};
const ASK = en['settings.memory.deleteAll'];
const EXPORT = en['settings.memory.deleteAll.exportFirst'];
const message = (count: number) => tn('settings.memory.deleteAll.message', count);

test('FR-MEM-034 AC-1: the button is off with no memory and without the store, and follows memory:changed', async () => {
  const { server, client } = fakeServer([]);
  await open(client);
  assert.equal(button(ASK)?.disabled, true);
  server.items = [item(1, 'gone-1')];
  await changed();
  assert.equal(button(ASK)?.disabled, false);
  server.down = 'MEMORY_STORE_UNAVAILABLE';
  await changed();
  assert.equal(button(ASK)?.disabled, true);
});

test('FR-MEM-034 AC-2: the question names the present count and that it cannot be undone, starts on Cancel, and Cancel deletes nothing', async () => {
  const { server, client } = fakeServer([item(1), item(2, 'w1'), item(3, 'gone-1')]);
  await open(client);
  await press(ASK);
  assert.equal(text(`${DIALOG} h2`), en['settings.memory.deleteAll.title']);
  assert.equal(text(`${DIALOG} .confirm-message`), message(3));
  assert.equal(message(3).includes('3') && message(3).includes('cannot be undone'), true);
  assert.equal(document.activeElement?.textContent, en['common.cancel']);
  assert.equal(text(`${DIALOG} .btn-submit`).includes(en['settings.memory.deleteAll.confirm']), true);
  server.items = [...server.items, item(4)];
  await changed();
  assert.equal(text(`${DIALOG} .confirm-message`), message(4));
  await press(en['common.cancel']);
  assert.equal(dialogOpen(), false);
  assert.equal(server.deletions, 0);
});

test('FR-MEM-034 AC-2: Export first saves every memory, not only the first page, and deleting waits for it', async () => {
  const { server, client } = fakeServer([...many(119), item(120, 'w1')]);
  await open(client);
  await press(ASK);
  server.hold = true;
  await press(EXPORT);
  await confirm();
  assert.equal(server.deletions, 0);
  server.release();
  await settle();
  const exported = JSON.parse(await downloads[0].text()).items as Array<{ workspaceName: string | null }>;
  assert.equal(exported.length, 120);
  assert.equal(exported[119].workspaceName, 'One');
  assert.equal(dialogOpen(), true, 'the question stays');
  assert.equal(server.deletions, 0);
});

test('FR-MEM-034 AC-2: an export that fails says why in the question and saves no file', async () => {
  const { server, client } = fakeServer([item(1)]);
  await open(client);
  await press(ASK);
  server.down = 'INTERNAL_ERROR';
  await press(EXPORT);
  assert.equal(text(`${DIALOG} [role="alert"]`), 'refused: INTERNAL_ERROR');
  assert.equal(downloads.length, 0);
});

test('FR-MEM-034 AC-2: an export of memories that keep changing saves no file and says why in the question', async () => {
  const { server, client } = fakeServer(many(60));
  let changes = 0;
  await open({ ...client, browse: async (request) => {
    const answer = await client.browse(request);
    server.items = [{ ...server.items[59], updatedAt: String(changes += 1) }, ...server.items.slice(0, 59)];
    return answer;
  } });
  await press(ASK);
  await press(EXPORT);
  assert.equal(downloads.length, 0);
  assert.equal(text(`${DIALOG} [role="alert"]`), en['memoryViewer.export.changing']);
});

test('FR-MEM-034 AC-2: the question closes when no memory is left or the store is gone, and stays closed', async () => {
  const { server, client } = fakeServer(many(2));
  await open(client);
  await press(ASK);
  server.items = [];
  await changed();
  assert.equal(dialogOpen(), false, 'none left');
  server.items = many(2);
  await changed();
  assert.equal(dialogOpen(), false, 'not opened again by itself');
  await press(ASK);
  server.down = 'MEMORY_STORE_UNAVAILABLE';
  await changed();
  assert.equal(dialogOpen(), false, 'store gone');
});

test('FR-MEM-034 AC-3: the question stays while the deletion runs, also when the count is 0 before its answer', async () => {
  const { server, client } = fakeServer(many(2));
  await open(client);
  await press(ASK);
  server.hold = true;
  await confirm();
  const { items } = server;
  server.hold = false;
  server.items = [];
  await changed();
  assert.equal(dialogOpen(), true);
  server.items = items;
  server.release();
  await settle();
  assert.equal(dialogOpen(), false);
  assert.equal(text('[role="status"]'), tn('settings.memory.deleteAll.done', 2));
});

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

test('FR-MEM-034 AC-1: a count that could not be read is read again by itself, a few times only', async () => {
  const { server, client } = fakeServer(many(2));
  let reads = 0;
  const counted = { ...client, browse: (request: Parameters<typeof client.browse>[0]) => { reads += 1; return client.browse(request); } };
  server.down = 'INTERNAL_ERROR';
  await open(counted);
  assert.equal(button(ASK)?.disabled, true);
  server.down = null;
  await wait(1200);
  assert.equal(button(ASK)?.disabled, false);
  reads = 0;
  server.down = 'INTERNAL_ERROR';
  await changed();
  await wait(5000);
  assert.equal(reads, 4, 'one read and three more');
});

test('FR-MEM-034 AC-1: leaving the settings stops the repeated reads', async () => {
  const { server, client } = fakeServer(many(2));
  let reads = 0;
  server.down = 'INTERNAL_ERROR';
  await open({ ...client, browse: (request) => { reads += 1; return client.browse(request); } });
  await act(async () => { root?.unmount(); });
  root = null;
  await wait(1200);
  assert.equal(reads, 1);
});

test('FR-MEM-034 AC-3: confirming deletes once, closes the question and tells the count the server deleted', async () => {
  const { server, client } = fakeServer(many(3));
  await open(client);
  await press(ASK);
  // One more came in that this page has not heard of.
  server.items = many(4);
  server.hold = true;
  await confirm();
  await confirm();
  assert.equal(server.deletions, 1);
  server.release();
  await settle();
  assert.equal(dialogOpen(), false);
  assert.equal(text('[role="status"]'), tn('settings.memory.deleteAll.done', 4));
  assert.equal(button(ASK)?.disabled, true, 'counted again without waiting for the broadcast');
});

test('FR-MEM-034 AC-6: a refused deletion keeps the question open with the reason, and it can be tried again', async () => {
  const { server, client } = fakeServer(many(2));
  await open(client);
  await press(ASK);
  server.refuse = 'INTERNAL_ERROR';
  await confirm();
  assert.equal(text(`${DIALOG} [role="alert"]`), 'refused: INTERNAL_ERROR');
  assert.equal(text('[role="status"]'), '');
  server.refuse = null;
  await confirm();
  assert.equal(dialogOpen(), false);
});

test('FR-MEM-034 AC-5: the browser asks for DELETE /api/memory/items with {all: true} and reads the count', async () => {
  const asked: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    asked.push(`${init.method} ${url} ${init.body}`);
    return new Response(JSON.stringify({ removedCount: 7 }), { status: 200 });
  }) as typeof fetch;
  try {
    const answer = await memoryViewerApi.removeAll();
    assert.equal(answer.ok && answer.value, 7);
    assert.equal(asked.join(), 'DELETE /api/memory/items {"all":true}');
  } finally {
    globalThis.fetch = realFetch;
  }
});
