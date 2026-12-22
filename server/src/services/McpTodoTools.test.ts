// FR-TODO-005: the to-do list over MCP — buildergate.todo.* against a real TodoService.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpToolService } from './McpToolService.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import { TodoService } from './todo/TodoService.js';

type Rec = Record<string, unknown>;

async function withTools(body: (call: (name: string, args?: Rec, scopes?: string[]) => Promise<Rec>, todos: TodoService, listTools: () => Rec) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-mcp-todo-'));
  const todos = new TodoService({ dataPath: path.join(dir, 'todos.json') });
  await todos.initialize();
  const tools = createMcpToolService({ todoControl: todos }) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => Rec };
  try {
    await body(
      (name, args = {}, scopes = getDefaultMcpSessionScopes()) => tools.callTool({ name, arguments: args, actor: { type: 'mcp-session', scopes } }),
      todos,
      () => tools.listTools(),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('FR-TODO-005: tools/list advertises the to-do tools', async () => {
  await withTools(async (_call, _todos, listTools) => {
    const tools = listTools().tools as Rec[];
    for (const name of ['list', 'add', 'update', 'delete']) {
      const tool = tools.find((entry) => entry.name === `buildergate.todo.${name}`);
      assert.ok(tool, `buildergate.todo.${name}`);
      assert.equal((tool.inputSchema as Rec).type, 'object');
    }
  });
});

test('FR-TODO-005 AC-4: session agents and the fixed key hold the to-do scopes; without them the tool is refused', async () => {
  for (const scopes of [getDefaultMcpSessionScopes(), getFixedMcpAccessKeyScopes()]) {
    assert.ok(scopes.includes('mcp:todos.read'));
    assert.ok(scopes.includes('mcp:todos.write'));
  }
  await withTools(async (call) => {
    assert.equal((await call('buildergate.todo.add', { title: 'x' }, ['mcp:todos.read'])).code, 'INVALID_SCOPE');
    assert.equal((await call('buildergate.todo.list', {}, ['mcp:self.read'])).code, 'INVALID_SCOPE');
  });
});

test('FR-TODO-005 AC-1/AC-2: add returns the new id, list returns the tree, depth beyond three is refused', async () => {
  await withTools(async (call) => {
    const category = await call('buildergate.todo.add', { title: 'Release', detail: 'v1' });
    assert.equal(category.ok, true);
    assert.equal((category.todo as Rec).id, 1);
    const item = await call('buildergate.todo.add', { parentId: 1, title: 'Build' });
    const sub = await call('buildergate.todo.add', { parentId: (item.todo as Rec).id, title: 'Windows' });
    const tooDeep = await call('buildergate.todo.add', { parentId: (sub.todo as Rec).id, title: 'x' });
    assert.equal(tooDeep.ok, false);
    assert.equal(tooDeep.code, 'VALIDATION_ERROR');
    const listed = await call('buildergate.todo.list');
    const tree = listed.todos as Rec[];
    assert.equal(tree.length, 1);
    assert.equal(tree[0].title, 'Release');
    const children = tree[0].children as Rec[];
    assert.equal(children[0].id, 2);
    assert.equal(((children[0].children as Rec[])[0]).id, 3);
  });
});

test('FR-TODO-005 AC-1/AC-3: update changes only given fields, list can leave out done entries, delete needs confirm', async () => {
  await withTools(async (call, todos) => {
    await call('buildergate.todo.add', { title: 'A' });
    await call('buildergate.todo.add', { parentId: 1, title: 'B' });
    const updated = await call('buildergate.todo.update', { id: 2, done: true });
    assert.equal((updated.todo as Rec).done, true);
    assert.equal((updated.todo as Rec).title, 'B');
    const open = await call('buildergate.todo.list', { includeDone: false });
    assert.deepEqual((open.todos as Rec[])[0].children, []);
    assert.equal((await call('buildergate.todo.update', { id: 99, done: true })).code, 'TARGET_NOT_FOUND');
    assert.equal((await call('buildergate.todo.delete', { id: 1 })).ok, false);
    const deleted = await call('buildergate.todo.delete', { id: 1, confirm: true });
    assert.equal(deleted.ok, true);
    assert.deepEqual(todos.list(), []);
  });
});

test('FR-TODO-001 AC-7: an entry added over MCP records the calling session by name, or MCP when unbound', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-mcp-todo-author-'));
  const todos = new TodoService({ dataPath: path.join(dir, 'todos.json') });
  await todos.initialize();
  const tools = createMcpToolService({
    todoControl: todos,
    sessions: [{ sessionKey: 'k1', alias: 'claude-1', status: 'idle' }],
  }) as { callTool: (request: unknown) => Promise<Rec> };
  const scopes = getDefaultMcpSessionScopes();
  try {
    const bound = await tools.callTool({ name: 'buildergate.todo.add', arguments: { title: 'From a session' }, actor: { type: 'mcp-session', scopes, sessionKey: 'k1' } });
    assert.deepEqual((bound.todo as Rec).author, { kind: 'session', sessionKey: 'k1', name: 'claude-1' });
    const unbound = await tools.callTool({ name: 'buildergate.todo.add', arguments: { title: 'From a key' }, actor: { type: 'mcp-session', scopes } });
    assert.deepEqual((unbound.todo as Rec).author, { kind: 'session', sessionKey: null, name: 'MCP' });
    const spoofed = await tools.callTool({ name: 'buildergate.todo.add', arguments: { title: 'Spoof', author: { kind: 'user' } }, actor: { type: 'mcp-session', scopes, sessionKey: 'k1' } });
    assert.equal(((spoofed.todo as Rec).author as Rec).kind, 'session');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-TODO-005 AC-5: move reorders and reparents with the subtree, keeps ids, list follows; refusals come back as codes', async () => {
  await withTools(async (call, todos, listTools) => {
    const tool = (listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.todo.move');
    assert.ok(tool, 'buildergate.todo.move is listed');
    assert.deepEqual(((tool.inputSchema as Rec).required as string[]).sort(), ['beforeId', 'id', 'parentId']);
    const a = ((await call('buildergate.todo.add', { title: 'A' })).todo as Rec).id as number;
    const b = ((await call('buildergate.todo.add', { title: 'B' })).todo as Rec).id as number;
    const a1 = ((await call('buildergate.todo.add', { parentId: a, title: 'A1' })).todo as Rec).id as number;
    const a1x = ((await call('buildergate.todo.add', { parentId: a1, title: 'A1x' })).todo as Rec).id as number;
    const b1 = ((await call('buildergate.todo.add', { parentId: b, title: 'B1' })).todo as Rec).id as number;

    const reordered = await call('buildergate.todo.move', { id: b, parentId: null, beforeId: a });
    assert.equal(reordered.ok, true);
    const tree = (await call('buildergate.todo.list')).todos as Rec[];
    assert.deepEqual(tree.map((node) => node.title), ['B', 'A']);

    const moved = await call('buildergate.todo.move', { id: a1, parentId: b, beforeId: b1 });
    assert.equal(moved.ok, true);
    assert.equal((moved.todo as Rec).id, a1);
    const bNode = ((await call('buildergate.todo.list')).todos as Rec[])[0]!;
    assert.deepEqual((bNode.children as Rec[]).map((node) => node.title), ['A1', 'B1']);
    assert.deepEqual(((bNode.children as Rec[])[0]!.children as Rec[]).map((node) => node.id), [a1x]);

    assert.equal((await call('buildergate.todo.move', { id: b, parentId: a1, beforeId: null })).code, 'VALIDATION_ERROR');
    assert.equal((await call('buildergate.todo.move', { id: a1, parentId: b1, beforeId: null })).code, 'VALIDATION_ERROR');
    assert.equal((await call('buildergate.todo.move', { id: 999, parentId: null, beforeId: null })).code, 'TARGET_NOT_FOUND');
    assert.equal((await call('buildergate.todo.move', { id: a1, parentId: null, beforeId: null }, [])).code, 'INVALID_SCOPE');
    assert.ok(todos.list().length === 5);
  });
});

test('FR-TODO-005: the tool text says where the detail shows now', async () => {
  await withTools(async (_call, _todos, listTools) => {
    const add = (listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.todo.add')!;
    const detail = ((add.inputSchema as Rec).properties as Rec).detail as Rec;
    assert.doesNotMatch(String(detail.description), /bottom/i);
  });
});

test('FR-TODO-010 AC-5: update sets inProgress, list returns it for every entry, and the tool text says when to use it', async () => {
  await withTools(async (call, _todos, listTools) => {
    const update = (listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.todo.update')!;
    assert.equal((((update.inputSchema as Rec).properties as Rec).inProgress as Rec).type, 'boolean');
    assert.match(String(update.description), /when you start/i);
    assert.match(String(update.description), /done clears it/i);
    await call('buildergate.todo.add', { title: 'A' });
    await call('buildergate.todo.add', { parentId: 1, title: 'B' });
    const started = await call('buildergate.todo.update', { id: 2, inProgress: true });
    assert.equal(started.ok, true);
    assert.equal((started.todo as Rec).inProgress, true);
    const [a] = (await call('buildergate.todo.list')).todos as Rec[];
    assert.equal(a!.inProgress, false);
    assert.equal(((a!.children as Rec[])[0]!).inProgress, true);
    // An agent that knows only done.
    assert.equal(((await call('buildergate.todo.update', { id: 2, done: true })).todo as Rec).inProgress, false);
  });
});

test('FR-TODO-010 AC-2: over MCP done and inProgress together, or a non-boolean, is VALIDATION_ERROR', async () => {
  await withTools(async (call, todos) => {
    await call('buildergate.todo.add', { title: 'A' });
    for (const input of [{ done: true, inProgress: true }, { inProgress: 'yes' }]) {
      const refused = await call('buildergate.todo.update', { id: 1, ...input });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'VALIDATION_ERROR');
    }
    assert.equal(todos.list()[0]?.done, false);
    assert.equal(todos.list()[0]?.inProgress, false);
  });
});

test('FR-TODO-011 AC-5/AC-6: an agent gets the title as written, up to 500 characters; a longer one is refused with the limit', async () => {
  await withTools(async (call, _todos, listTools) => {
    const title = '[#473](https://github.com/Snoworca/BuilderGate/issues/473) links '.padEnd(500, 'x');
    const added = await call('buildergate.todo.add', { title });
    assert.equal(added.ok, true);
    assert.equal((added.todo as Rec).title, title);
    assert.equal(((await call('buildergate.todo.list')).todos as Rec[])[0].title, title);
    for (const refused of [await call('buildergate.todo.add', { title: `${title}x` }), await call('buildergate.todo.update', { id: 1, title: `${title}x` })]) {
      assert.equal(refused.ok, false);
      assert.equal(refused.code, 'VALIDATION_ERROR');
      assert.match(JSON.stringify(refused), /500/);
    }
    for (const name of ['add', 'update']) {
      const tool = (listTools().tools as Rec[]).find((entry) => entry.name === `buildergate.todo.${name}`);
      assert.equal((((tool?.inputSchema as Rec).properties as Rec).title as Rec).maxLength, 500, name);
    }
  });
});
