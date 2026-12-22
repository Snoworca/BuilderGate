// FR-MEM-030/031/033: the memory window's rules without React: reading answers, paging, the stored filter,
// the export file and the version an edit has to name.
import test from 'node:test';
import assert from 'node:assert/strict';
import './i18nTestSetup.ts';
import {
  exportFile, newestTheirs, readFilter, readMemoryAnswer, readPages, writeFilter,
  type BrowseRequest, type MemoryItem, type MemoryPage,
} from '../../src/components/MemoryViewer/memoryViewerModel.ts';

const item = (id: number, over: Partial<MemoryItem> = {}): MemoryItem => ({
  id, content: `note ${id}`, scope: 'global', workspaceId: null,
  author: { kind: 'session', sessionKey: 'k', alias: 'Alpha', tabOpen: true },
  updatedBy: { kind: 'session', sessionKey: 'k', alias: 'Alpha', tabOpen: true },
  createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', ...over,
});
const page = (ids: number[], nextCursor: string | null): MemoryPage => ({
  items: ids.map((id) => item(id)), total: 5, nextCursor, search: null, usage: { limitChars: 100_000, scopes: [] },
});

function pagesOf(...pages: MemoryPage[]) {
  const asked: BrowseRequest[] = [];
  return {
    asked,
    browse: async (request: BrowseRequest) => {
      asked.push(request);
      return { ok: true as const, value: pages[asked.length - 1] };
    },
  };
}

test('FR-MEM-033 AC-1: reading pages follows the cursor to the end and keeps an item that moved between pages once', async () => {
  const client = pagesOf(page([1, 2], 'c1'), page([2, 3], 'c2'), page([4], null));
  const all = await readPages(client, { scope: 'global', workspaceId: '', query: 'port' }, Infinity);
  assert.equal(all.ok && all.value.items.map(({ id }) => id).join(','), '1,2,3,4');
  assert.equal(client.asked.map(({ cursor }) => cursor ?? '-').join(','), '-,c1,c2');
  assert.equal(client.asked.every((request) => request.query === 'port' && request.scope === 'global'), true);
});

test('FR-MEM-030 AC-5: a re-read asks for as many items as were loaded, no more', async () => {
  const client = pagesOf(page([1, 2], 'c1'), page([3, 4], 'c2'), page([5], null));
  const some = await readPages(client, { scope: 'all', workspaceId: '', query: '' }, 3);
  assert.equal(some.ok && some.value.items.length, 4);
  assert.equal(some.ok && some.value.nextCursor, 'c2');
});

test('FR-MEM-030 AC-2: the last scope filter is stored and read back; anything else reads as every scope', () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  assert.equal(JSON.stringify(readFilter(storage)), JSON.stringify({ scope: 'all', workspaceId: '' }));
  writeFilter(storage, { scope: 'workspace', workspaceId: 'w1' });
  assert.equal(JSON.stringify(readFilter(storage)), JSON.stringify({ scope: 'workspace', workspaceId: 'w1' }));
  for (const key of kept.keys()) kept.set(key, '{broken');
  assert.equal(readFilter(storage).scope, 'all');
});

test('FR-MEM-033 AC-2: each exported item holds its id, scope, Workspace, content, author and times', () => {
  const user = item(2, { scope: 'workspace', workspaceId: 'w1', author: { kind: 'user', sessionKey: null, alias: null, tabOpen: false } });
  const gone = item(3, { scope: 'workspace', workspaceId: 'w9' });
  const file = exportFile([item(1), user, gone], new Map([['w1', 'One']]), new Date('2026-12-22T03:00:00.000Z'));
  assert.match(file.fileName, /^agent-memory-2026-12-22\.json$/);
  const { items } = JSON.parse(file.text) as { items: unknown[] };
  assert.equal(JSON.stringify(items[1]), JSON.stringify({
    id: 2, scope: 'workspace', workspaceId: 'w1', workspaceName: 'One', content: 'note 2',
    author: { kind: 'user', sessionKey: null, alias: null },
    createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
  }));
  assert.equal(items.length, 3);
  assert.equal((items[2] as { workspaceName: unknown }).workspaceName, null);
});

test('FR-MEM-031 AC-2 AC-3: a refusal keeps the code, a readable line and the memory it names', () => {
  const refused = readMemoryAnswer(409, { error: { code: 'MEMORY_DUPLICATE', message: 'x', existing: item(7) } }, (data) => data);
  assert.equal(!refused.ok && refused.refusal.existing?.id, 7);
  assert.equal(!refused.ok && refused.refusal.message !== '' && refused.refusal.message !== 'x', true, 'a catalog line, not the server text');
  const mine = item(1);
  const theirs = item(1, { updatedAt: '2026-12-22T00:00:05.000Z' });
  const newest = item(1, { updatedAt: '2026-12-22T00:00:09.000Z' });
  assert.equal(newestTheirs(mine, mine, null), null);
  assert.equal(newestTheirs(mine, theirs, null)?.updatedAt, theirs.updatedAt);
  assert.equal(newestTheirs(mine, theirs, newest)?.updatedAt, newest.updatedAt);
});
