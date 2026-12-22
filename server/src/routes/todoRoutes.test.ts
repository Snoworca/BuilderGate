// FR-TODO-001/003/004 — the REST surface the panel uses. Served over withLocalHttpServer's
// pipe/socket, so no TCP port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createTodoRoutes } from './todoRoutes.js';
import { TodoService } from '../services/todo/TodoService.js';

async function withRoutes(run: (req: (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>) => Promise<void>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-todo-routes-'));
  const service = new TodoService({ dataPath: path.join(dir, 'todos.json') });
  await service.initialize();
  const app = express();
  app.use(express.json());
  app.use('/api/todos', createTodoRoutes(service));
  try {
    await withLocalHttpServer(app, async (fixture) => {
      await run(async (method, p, data) => {
        const response = await fixture.request({
          method,
          path: p,
          headers: data === undefined ? {} : { 'content-type': 'application/json' },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        return { status: response.statusCode, json: response.body ? JSON.parse(response.body) : null };
      });
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('FR-TODO-003/004: add, list, update, delete over REST', async () => {
  await withRoutes(async (req) => {
    const created = await req('POST', '/api/todos', { title: 'Category' });
    assert.equal(created.status, 201);
    assert.equal(created.json.todo.id, 1);
    const child = await req('POST', '/api/todos', { parentId: 1, title: 'Item' });
    assert.equal(child.json.todo.parentId, 1);

    const updated = await req('PATCH', '/api/todos/2', { detail: 'how', done: true });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.todo.detail, 'how');
    assert.equal(updated.json.todo.done, true);

    const listed = await req('GET', '/api/todos');
    assert.deepEqual(listed.json.todos.map((todo: { id: number }) => todo.id), [1, 2]);

    const removed = await req('DELETE', '/api/todos/1');
    assert.equal(removed.status, 200);
    assert.deepEqual(removed.json.removed.sort(), [1, 2]);
    assert.deepEqual((await req('GET', '/api/todos')).json.todos, []);
  });
});

test('FR-TODO-001 AC-3/AC-4: invalid input is 400, a missing id is 404', async () => {
  await withRoutes(async (req) => {
    assert.equal((await req('POST', '/api/todos', { title: '' })).status, 400);
    assert.equal((await req('PATCH', '/api/todos/7', { done: true })).status, 404);
    assert.equal((await req('DELETE', '/api/todos/abc')).status, 404);
  });
});

test('FR-TODO-001 AC-7: an entry added from the panel is the user\'s, whatever the body says', async () => {
  await withRoutes(async (req) => {
    const created = await req('POST', '/api/todos', { title: 'Mine', author: { kind: 'session', sessionKey: 'x', name: 'fake' } });
    assert.deepEqual(created.json.todo.author, { kind: 'user' });
  });
});

test('FR-TODO-006: POST /:id/move reorders; a refused move is 400', async () => {
  await withRoutes(async (req) => {
    await req('POST', '/api/todos', { title: 'A' });
    await req('POST', '/api/todos', { title: 'B' });
    const moved = await req('POST', '/api/todos/2/move', { parentId: null, beforeId: 1 });
    assert.equal(moved.status, 200);
    assert.equal(moved.json.todo.id, 2);
    const listed = await req('GET', '/api/todos');
    assert.deepEqual(listed.json.todos.map((todo: { id: number }) => todo.id), [2, 1]);
    const refused = await req('POST', '/api/todos/1/move', { parentId: 1, beforeId: null });
    assert.equal(refused.status, 400);
    assert.equal((await req('POST', '/api/todos/9/move', { parentId: null, beforeId: null })).status, 404);
  });
});

test('FR-TODO-010 AC-2: PATCH sets inProgress; a non-boolean, or done with inProgress, is 400 and changes nothing; done alone still works', async () => {
  await withRoutes(async (req) => {
    await req('POST', '/api/todos', { title: 'A' });
    const started = await req('PATCH', '/api/todos/1', { inProgress: true });
    assert.equal(started.status, 200);
    assert.equal(started.json.todo.inProgress, true);
    for (const inProgress of ['yes', 1, null]) assert.equal((await req('PATCH', '/api/todos/1', { inProgress })).status, 400);
    assert.equal((await req('PATCH', '/api/todos/1', { done: true, inProgress: true })).status, 400);
    const listed = (await req('GET', '/api/todos')).json.todos[0];
    assert.equal(listed.inProgress, true);
    assert.equal(listed.done, false);
    const done = await req('PATCH', '/api/todos/1', { done: true });
    assert.equal(done.json.todo.done, true);
    assert.equal(done.json.todo.inProgress, false);
  });
});

test('FR-TODO-011 AC-6: a title over 500 characters is 400 with the reason, and is not cut', async () => {
  await withRoutes(async (req) => {
    assert.equal((await req('POST', '/api/todos', { title: 'a'.repeat(500) })).status, 201);
    for (const [method, url] of [['POST', '/api/todos'], ['PATCH', '/api/todos/1']]) {
      const refused = await req(method, url, { title: 'b'.repeat(501) });
      assert.equal(refused.status, 400, method);
      assert.match(refused.json.error.message, /500/);
    }
    assert.deepEqual((await req('GET', '/api/todos')).json.todos.map((todo: { title: string }) => todo.title), ['a'.repeat(500)]);
  });
});
