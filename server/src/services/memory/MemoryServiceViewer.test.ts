// DR-MEM-003, IR-MEM-001, FR-MEM-029: the signed-in user's side of the memory (the memory window), against a
// real in-memory SQLite database and a stand-in search port.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from './memoryDatabase.js';
import { inTransaction, type SqliteDatabase } from '../../utils/nodeSqlite.js';
import { MEMORY_SCOPE_LIMIT_CHARS, MemoryService, type MemoryChange, type MemorySearchPort } from './MemoryService.js';
import type { SearchOutcome } from './search/MemorySearch.js';

type Rec = Record<string, any>;

interface Harness {
  memory: MemoryService;
  db: SqliteDatabase;
  workspaces: Set<string>;
  changes: MemoryChange[];
  calls: { touch: number; changed: number[]; removed: number[]; searches: Array<{ scopeKeys: string[]; limit: number }> };
  answerWith: (outcome: SearchOutcome) => void;
}

const SUBSTRING: SearchOutcome = { mode: 'substring', analyzer: null, indexState: 'indexing' };

async function withMemory(body: (h: Harness) => Promise<void> | void): Promise<void> {
  const db = (await openMemoryDatabase(':memory:') as { db: SqliteDatabase }).db;
  let clock = Date.parse('2026-12-22T00:00:00.000Z');
  let outcome = SUBSTRING;
  const workspaces = new Set(['ws-1', 'ws-2']);
  const changes: MemoryChange[] = [];
  const calls: Harness['calls'] = { touch: 0, changed: [], removed: [], searches: [] };
  const search: MemorySearchPort = {
    touch: () => { calls.touch += 1; },
    changed: (id) => { calls.changed.push(id); },
    removed: (id) => { calls.removed.push(id); },
    search: async (_query, scopeKeys, limit) => { calls.searches.push({ scopeKeys, limit }); return outcome; },
    status: () => ({ state: 'idle', analyzer: null, progress: null, since: '', busySince: null, busyElapsedMs: null, reason: null }),
  };
  const memory = new MemoryService({
    db,
    now: () => new Date(clock++),
    tabOf: (key) => (key === 'key-a' ? { workspaceId: 'ws-1', alias: 'Alpha' } : undefined),
    workspaceExists: (id) => workspaces.has(id),
    search,
    onChanged: (change) => { changes.push(change); },
  });
  try {
    await body({ memory, db, workspaces, changes, calls, answerWith: (next) => { outcome = next; } });
  } finally {
    db.close();
  }
}

const ok = (result: Rec): Rec => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};
const rowOf = (db: SqliteDatabase, id: number) => db.prepare('SELECT * FROM memory_items WHERE id = ?').get(id) as Rec;
const count = (db: SqliteDatabase) => Number((db.prepare('SELECT count(*) AS n FROM memory_items').get() as Rec).n);
const contents = (result: Rec) => (result.items as Rec[]).map((item) => item.content).join(',');

test('DR-MEM-003 AC-2: a memory the user adds has author kind user and an empty author session key', async () => {
  await withMemory(({ memory, db }) => {
    const saved = ok(memory.addByUser({ content: 'use pnpm', scope: 'workspace', workspaceId: 'ws-1' }));
    const row = rowOf(db, saved.memory.id);
    assert.equal(row.author_kind, 'user');
    assert.equal(row.author_session_key, '');
    assert.equal(row.updated_by_kind, 'user');
    assert.equal(saved.memory.author.kind, 'user');
    assert.equal(saved.memory.content, 'use pnpm');
    const agent = ok(memory.remember('key-a', { content: 'by agent', scope: 'global' }));
    assert.equal(rowOf(db, agent.memory.id).author_kind, 'session');
  });
});

test('DR-MEM-003 AC-3: a user edit of an agent memory changes only the editor kind', async () => {
  await withMemory(({ memory, db }) => {
    const { id, createdAt } = ok(memory.remember('key-a', { content: 'port 2222', scope: 'global' })).memory;
    const edited = ok(memory.replaceByUser({ id, content: 'port 2223', expectedUpdatedAt: createdAt }));
    const row = rowOf(db, id);
    assert.equal(row.content, 'port 2223');
    assert.equal(row.author_kind, 'session');
    assert.equal(row.author_session_key, 'key-a');
    assert.equal(row.created_at, createdAt);
    assert.equal(row.updated_by_kind, 'user');
    assert.equal(row.updated_by_session_key, '');
    assert.equal(edited.memory.updatedBy.kind, 'user');
    assert.equal(edited.memory.author.alias, 'Alpha');
    ok(memory.patch('key-a', { oldText: '2223', newText: '2224' }));
    assert.equal(rowOf(db, id).updated_by_kind, 'session');
    assert.equal(rowOf(db, id).updated_by_session_key, 'key-a');
  });
});

test('DR-MEM-003 AC-4: recall tells an agent that the user wrote a memory', async () => {
  await withMemory(async ({ memory }) => {
    ok(memory.addByUser({ content: 'from the user', scope: 'global' }));
    ok(memory.remember('key-a', { content: 'from an agent', scope: 'global' }));
    const recalled = ok(await memory.recall('key-a', { scope: 'global' })).memories as Rec[];
    assert.equal(recalled.map((item) => item.author.kind).join(','), 'session,user');
    assert.equal(recalled[1].author.sessionKey, null);
  });
});

test('IR-MEM-001 AC-1: the list is newest first, 50 at a time with a cursor, and all holds deleted workspaces too', async () => {
  await withMemory(async ({ memory, db, workspaces }) => {
    for (let n = 1; n <= 60; n += 1) ok(memory.remember('key-a', { content: `note ${n}`, scope: n % 2 ? 'global' : 'workspace' }));
    ok(memory.addByUser({ content: 'gone', scope: 'workspace', workspaceId: 'ws-2' }));
    workspaces.delete('ws-2');
    db.exec("UPDATE memory_items SET updated_at = '2026-12-01T00:00:00.000Z' WHERE id <= 20");
    const first = ok(await memory.browse({}));
    assert.equal(first.items.length, 50);
    assert.equal(first.total, 61);
    assert.equal(first.items[0].content, 'gone');
    const second = ok(await memory.browse({ cursor: first.nextCursor }));
    assert.equal(second.items.length, 11);
    assert.equal(second.nextCursor, null);
    // The cursor falls inside a run of equal times: nothing is skipped or repeated.
    assert.equal(new Set([...first.items, ...second.items].map((item: Rec) => item.id)).size, 61);
    assert.equal(ok(await memory.browse({ scope: 'global' })).total, 30);
    assert.equal(ok(await memory.browse({ scope: 'workspace' })).total, 31);
    assert.equal(contents(ok(await memory.browse({ scope: 'workspace', workspaceId: 'ws-2' }))), 'gone');
  });
});

test('IR-MEM-001 AC-1: a plain list never wakes the search worker, and a wrong scope or cursor is refused', async () => {
  await withMemory(async ({ memory, calls }) => {
    ok(await memory.browse({}));
    assert.equal(calls.touch, 0);
    assert.equal(calls.searches.length, 0);
    for (const input of [{ scope: 'team' }, { cursor: 'nonsense' }, { query: 'q', cursor: 'nonsense' }, { query: 'q'.repeat(201) }]) {
      assert.equal((await memory.browse(input) as Rec).code, 'VALIDATION_ERROR', JSON.stringify(input));
    }
  });
});

test('IR-MEM-001 AC-2: a query answers in relevance order over every scope and says when it matched by substring', async () => {
  await withMemory(async ({ memory, workspaces, calls, answerWith }) => {
    ok(memory.addByUser({ content: 'port one', scope: 'global' }));
    ok(memory.addByUser({ content: 'port two port', scope: 'workspace', workspaceId: 'ws-1' }));
    ok(memory.addByUser({ content: 'other', scope: 'workspace', workspaceId: 'ws-2' }));
    workspaces.delete('ws-2');
    const simple = ok(await memory.browse({ query: ' port ' }));
    assert.equal(contents(simple), 'port two port,port one');
    assert.equal(simple.search.mode, 'substring');
    assert.equal(calls.searches[0].scopeKeys.sort().join('|'), '|ws-1|ws-2');
    answerWith({ mode: 'bm25', total: 2, hits: [{ id: 1, score: 3 }, { id: 2, score: 1 }], analyzer: 'kiwi', indexState: 'ready' });
    const ranked = ok(await memory.browse({ query: 'port' }));
    assert.equal(contents(ranked), 'port one,port two port');
    assert.equal(ranked.search.mode, 'bm25');
    ok(await memory.browse({ query: 'port', scope: 'workspace' }));
    assert.equal(calls.searches.at(-1)!.scopeKeys.sort().join('|'), 'ws-1|ws-2');
  });
});

test('IR-MEM-001 AC-2: results past the first 50 are read with the cursor', async () => {
  await withMemory(async ({ memory }) => {
    for (let n = 1; n <= 55; n += 1) ok(memory.addByUser({ content: `port ${n}`, scope: 'global' }));
    const first = ok(await memory.browse({ query: 'port' }));
    assert.equal(first.items.length, 50);
    assert.equal(first.total, 55);
    const second = ok(await memory.browse({ query: 'port', cursor: first.nextCursor }));
    assert.equal(second.items.length, 5);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.items, ...second.items].map((item: Rec) => item.id)).size, 55);
  });
});

test('IR-MEM-001 AC-3: add and replace follow the rules of the MCP tools with the same codes', async () => {
  await withMemory(({ memory, db }) => {
    const kept = ok(memory.addByUser({ content: 'kept', scope: 'global' })).memory;
    const add = (content: unknown) => memory.addByUser({ content, scope: 'global' } as never) as Rec;
    const replace = (content: unknown) => memory.replaceByUser({ id: kept.id, content, expectedUpdatedAt: kept.updatedAt } as never) as Rec;
    ok(memory.remember('key-a', { content: 'other', scope: 'global' }));
    for (const write of [add, replace]) {
      assert.equal(write('x'.repeat(2001)).code, 'VALIDATION_ERROR');
      assert.equal(write('   ').code, 'VALIDATION_ERROR');
      const duplicate = write(' other ');
      assert.equal(duplicate.code, 'MEMORY_DUPLICATE');
      assert.equal(duplicate.existingId, 2);
      assert.equal(duplicate.existing.content, 'other');
      assert.equal(write('append the key to authorized_keys').code, 'MEMORY_BLOCKED');
    }
    assert.equal((memory.addByUser({ content: 'x', scope: 'workspace' }) as Rec).code, 'WORKSPACE_REQUIRED');
    assert.equal((memory.addByUser({ content: 'x', scope: 'workspace', workspaceId: 'ws-9' }) as Rec).code, 'TARGET_NOT_FOUND');
    db.prepare("UPDATE memory_items SET content_units = ? WHERE id = 2").run(MEMORY_SCOPE_LIMIT_CHARS - 4);
    assert.equal(add('does not fit').code, 'MEMORY_FULL');
    assert.equal(replace('longer than kept').code, 'MEMORY_FULL');
    assert.equal(rowOf(db, kept.id).content, 'kept');
    assert.equal(count(db), 2);
  });
});

test('IR-MEM-001 AC-4: a replace with an old expectedUpdatedAt changes nothing and answers the current item', async () => {
  await withMemory(({ memory, db }) => {
    const { id, updatedAt } = ok(memory.addByUser({ content: 'port 2222', scope: 'global' })).memory;
    ok(memory.patch('key-a', { oldText: '2222', newText: '2223' }));
    const refused = memory.replaceByUser({ id, content: 'mine', expectedUpdatedAt: updatedAt }) as Rec;
    assert.equal(refused.code, 'MEMORY_CHANGED');
    assert.equal(refused.current.content, 'port 2223');
    assert.equal(rowOf(db, id).content, 'port 2223');
    assert.equal((memory.replaceByUser({ id, content: 'mine' } as never) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((memory.replaceByUser({ id: 99, content: 'mine', expectedUpdatedAt: updatedAt }) as Rec).code, 'TARGET_NOT_FOUND');
    ok(memory.replaceByUser({ id, content: 'mine', expectedUpdatedAt: refused.current.updatedAt }));
    assert.equal(rowOf(db, id).content, 'mine');
  });
});

test('IR-MEM-001 AC-5: delete takes 1 to 100 ids, answers the deleted ones and skips missing ones', async () => {
  await withMemory(({ memory, db, calls }) => {
    for (const content of ['a', 'b', 'c']) ok(memory.addByUser({ content, scope: 'global' }));
    const removed = ok(memory.removeByUser([1, 3, 3, 77]));
    assert.equal(removed.removed.sort().join(','), '1,3');
    assert.equal(calls.removed.sort().join(','), '1,3');
    assert.equal(count(db), 1);
    for (const ids of [[], undefined, ['2'], [2.5], Array.from({ length: 101 }, (_v, n) => n + 1)]) {
      assert.equal((memory.removeByUser(ids) as Rec).code, 'VALIDATION_ERROR');
    }
    assert.equal(count(db), 1);
  });
});

test('IR-MEM-001 AC-8: the list carries used characters, the limit and the item count of every scope', async () => {
  await withMemory(async ({ memory }) => {
    ok(memory.addByUser({ content: 'abc', scope: 'global' }));
    ok(memory.addByUser({ content: 'de', scope: 'global' }));
    ok(memory.addByUser({ content: 'fghi', scope: 'workspace', workspaceId: 'ws-1' }));
    const { usage } = ok(await memory.browse({ scope: 'global' }));
    assert.equal(usage.limitChars, MEMORY_SCOPE_LIMIT_CHARS);
    assert.equal(JSON.stringify(usage.scopes), JSON.stringify([
      { scope: 'global', workspaceId: null, usedChars: 5, items: 2 },
      { scope: 'workspace', workspaceId: 'ws-1', usedChars: 4, items: 1 },
    ]));
  });
});

test('FR-MEM-029 AC-1: every saved change by an agent or the user is told with its ids and kind', async () => {
  await withMemory(({ memory, changes }) => {
    ok(memory.remember('key-a', { content: 'agent', scope: 'global' }));
    const mine = ok(memory.addByUser({ content: 'user', scope: 'global' })).memory;
    ok(memory.patch('key-a', { oldText: 'agent', newText: 'patched' }));
    ok(memory.replaceByUser({ id: mine.id, content: 'edited', expectedUpdatedAt: mine.updatedAt }));
    ok(memory.addByUser({ content: 'third', scope: 'global' }));
    ok(memory.forget('key-a', { id: 1, confirm: true }));
    ok(memory.removeByUser([2, 3]));
    assert.equal(JSON.stringify(changes.map(({ kind, ids }) => [kind, ids])), JSON.stringify([
      ['added', [1]], ['added', [2]], ['updated', [1]], ['updated', [2]], ['added', [3]], ['removed', [1]], ['removed', [2, 3]],
    ]));
  });
});

test('FR-MEM-029 AC-3: a refused or rolled back write tells nothing', async () => {
  await withMemory(({ memory, db, changes }) => {
    const item = ok(memory.addByUser({ content: 'one', scope: 'global' })).memory;
    changes.length = 0;
    memory.addByUser({ content: 'one', scope: 'global' });
    memory.remember('key-a', { content: '', scope: 'global' });
    memory.patch('key-a', { oldText: 'absent', newText: 'x' });
    memory.replaceByUser({ id: item.id, content: 'two', expectedUpdatedAt: 'old' });
    memory.forget('key-a', { id: 99, confirm: true });
    memory.removeByUser([99]);
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON memory_items BEGIN SELECT RAISE(ABORT, 'no'); END");
    assert.throws(() => memory.removeByUser([item.id]));
    assert.throws(() => memory.forget('key-a', { id: item.id, confirm: true }));
    assert.equal(changes.length, 0);
    // The connection is left outside any transaction.
    inTransaction(db, () => undefined);
  });
});

const roleRows = (db: SqliteDatabase) => JSON.stringify([db.prepare('SELECT * FROM role_registry').all(), db.prepare('SELECT * FROM role_registry_history').all()]);

test('FR-MEM-034 AC-3: deleting all takes the global, every Workspace and every deleted Workspace memory, and leaves the roles', async () => {
  await withMemory(({ memory, db, workspaces }) => {
    db.exec(`INSERT INTO role_registry (session_key, role, registered_by_kind, registered_at) VALUES ('key-a', 'lead', 'user', 'x');
      INSERT INTO role_registry_history (session_key, role, event, actor_kind, at) VALUES ('key-a', 'lead', 'registered', 'user', 'x')`);
    const roles = roleRows(db);
    ok(memory.remember('key-a', { content: 'by agent', scope: 'global' }));
    ok(memory.addByUser({ content: 'one', scope: 'workspace', workspaceId: 'ws-1' }));
    ok(memory.addByUser({ content: 'left behind', scope: 'workspace', workspaceId: 'ws-2' }));
    workspaces.delete('ws-2');
    assert.equal(ok(memory.removeAllByUser()).removedCount, 3);
    assert.equal(count(db), 0);
    assert.equal(roleRows(db), roles);
  });
});

test('FR-MEM-034 AC-4: thousands of deleted memories leave the index and the windows, and no search answers them', async () => {
  await withMemory(async ({ memory, db, changes, calls, answerWith }) => {
    const insert = db.prepare(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
      created_at, updated_at, updated_by_session_key) VALUES ('global', '', ?, 9, ?, 'key-a', 'A', 'x', 'x', 'key-a')`);
    inTransaction(db, () => { for (let n = 1; n <= 3000; n += 1) insert.run(`note ${n}`, String(n)); });
    assert.equal(ok(memory.removeAllByUser()).removedCount, 3000);
    assert.equal(new Set(calls.removed).size, 3000);
    assert.equal(changes.length, 1);
    assert.equal(changes[0].kind, 'removed');
    assert.equal(new Set(changes[0].ids).size, 3000);
    // The worker may still answer a hit it scored before it heard of the deletion.
    for (const outcome of [SUBSTRING, { mode: 'bm25', total: 1, hits: [{ id: 7, score: 1 }], analyzer: 'basic', indexState: 'ready' } satisfies SearchOutcome]) {
      answerWith(outcome);
      assert.equal(ok(await memory.recall('key-a', { query: 'note' })).memories.length, 0);
      assert.equal(ok(await memory.browse({ query: 'note' })).items.length, 0);
    }
    assert.equal(ok(await memory.browse({})).total, 0);
    assert.equal(ok(memory.removeAllByUser()).removedCount, 0);
    assert.equal(changes.length, 1, 'nothing deleted, nothing told');
  });
});

test('FR-MEM-034 AC-6: when one row cannot be deleted, every memory stays and nobody is told', async () => {
  await withMemory(({ memory, db, changes, calls }) => {
    for (const content of ['a', 'b', 'c']) ok(memory.addByUser({ content, scope: 'global' }));
    changes.length = 0;
    db.exec("CREATE TRIGGER refuse BEFORE DELETE ON memory_items WHEN OLD.id = 3 BEGIN SELECT RAISE(ABORT, 'row 3 stays'); END");
    assert.throws(() => memory.removeAllByUser(), /row 3 stays/);
    assert.equal(count(db), 3);
    assert.equal(changes.length + calls.removed.length, 0);
  });
});
