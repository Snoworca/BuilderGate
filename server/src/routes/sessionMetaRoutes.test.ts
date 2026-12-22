// IR-SBOARD-001: session fields and projects over REST, on a real desk.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { openSessionBoardDatabase } from '../services/sessionBoard/sessionBoardDatabase.js';
import { createSessionDesk, type SessionDesk } from '../services/sessionBoard/sessionDesk.js';
import type { DeskTab } from '../services/sessionBoard/sessionMetaStore.js';
import { QUIET_PORTS } from '../services/sessionBoard/testDesk.js';
import { createProjectRoutes, createSessionMetaRoutes } from './sessionMetaRoutes.js';

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer(desk: SessionDesk | undefined, run: (call: Call) => Promise<void>) {
  const server = express().use(express.json())
    .use('/api/session-meta', createSessionMetaRoutes(desk)).use('/api/projects', createProjectRoutes(desk)).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    await run(async (method, path, body) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
        method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json() };
    });
  } finally {
    server.close();
  }
}

async function withDesk(run: (call: Call, desk: SessionDesk, tabs: DeskTab[]) => Promise<void>) {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.equal(opened.ok, true);
  const { db } = opened as { db: SqliteDatabase };
  const tabs: DeskTab[] = [{ id: 't-a', sessionKey: 'A', workspaceId: 'w1', lastCwd: '/a' }, { id: 't-b', sessionKey: 'B', workspaceId: 'w2' }];
  const desk = createSessionDesk({ db, tabs: () => tabs, waiting: () => [], ports: QUIET_PORTS, broadcast: () => {}, scheduler: { every: () => ({ stop() {} }) } });
  try {
    await withServer(desk, (call) => run(call, desk, tabs));
  } finally {
    desk.stop();
    db.close();
  }
}

const keysOf = (answer: { body: any }) => answer.body.sessions.map((row: { sessionKey: string }) => row.sessionKey).join();

test('IR-SBOARD-001 AC-1 lists the sessions with their fields, filtered by workspace, project and closed', async () => {
  await withDesk(async (call, desk, tabs) => {
    await call('PATCH', '/api/session-meta/A', { project: 'P', duty: 'd', goal: 'g', userMemo: 'memo' });
    desk.write('A', { source: 'self', sessionKey: 'A' }, { progress: { state: 'review', summary: 's' } });
    desk.write('A', { source: 'supervisor', sessionKey: 'B' }, { supervisor: 'B' });
    const all = await call('GET', '/api/session-meta');
    assert.equal(all.status, 200);
    assert.equal(keysOf(all), 'A,B', 'an open session nobody wrote about is listed with empty fields');
    const [row] = all.body.sessions;
    assert.equal([row.project.name, row.duty, row.goal, row.progress.state, row.progress.summary, row.userMemo, row.supervisorSessionKey, row.cwd, row.closedAt].join('|'), 'P|d|g|review|s|memo|B|/a|');
    assert.equal([row.sources.project, row.sources.goal, row.sources.progress, row.sources.userMemo].join(), 'user,user,self,user');
    assert.equal(keysOf(await call('GET', '/api/session-meta?workspaceId=w2')), 'B');
    assert.equal(keysOf(await call('GET', `/api/session-meta?projectId=${row.project.id}`)), 'A');
    assert.equal(keysOf(await call('GET', '/api/session-meta?projectId=999')), '');
    tabs.shift();
    desk.tabsRemoved(['A']);
    assert.equal(keysOf(await call('GET', '/api/session-meta')), 'B');
    const withClosed = await call('GET', '/api/session-meta?includeClosed=1');
    assert.equal(keysOf(withClosed), 'A,B');
    assert.equal(typeof withClosed.body.sessions[0].closedAt, 'string');
  });
});

test('IR-SBOARD-001 AC-1 answers one session, or 404 when neither tab nor row is there', async () => {
  await withDesk(async (call) => {
    const empty = await call('GET', '/api/session-meta/A');
    assert.equal(empty.status, 200);
    assert.equal(`${empty.body.session.sessionKey} ${empty.body.session.goal} ${empty.body.session.cwd}`, 'A null /a');
    for (const [method, body] of [['GET', undefined], ['PATCH', { goal: 'g' }]] as const) {
      const missing = await call(method, '/api/session-meta/nobody', body);
      assert.equal(`${missing.status} ${missing.body.error.code}`, '404 SESSION_META_NOT_FOUND');
    }
  });
});

test('IR-SBOARD-001 AC-2 PATCH stores what the user sets over any other writer, and null clears', async () => {
  await withDesk(async (call, desk) => {
    desk.write('A', { source: 'supervisor', sessionKey: 'B' }, { goal: 'theirs' });
    const set = await call('PATCH', '/api/session-meta/A', { goal: 'mine' });
    assert.equal(`${set.status} ${set.body.session.goal} ${set.body.session.sources.goal}`, '200 mine user');
    const cleared = await call('PATCH', '/api/session-meta/A', { goal: null });
    assert.equal(`${cleared.body.session.goal} ${cleared.body.session.sources.goal}`, 'null null');
  });
});

test('IR-SBOARD-001 AC-2 FR-SBOARD-004 AC-7 PATCH refuses a wrong type or length, no field, and any field it does not offer', async () => {
  await withDesk(async (call, desk) => {
    for (const body of [{ goal: 5 }, { duty: 'x'.repeat(41) }, { project: '' }, { userMemo: 'x'.repeat(2001) }, {}, [], { goal: 'g', cwd: '/evil' }, { goal: 'g', lastCwd: '/evil' }, { agentNote: 'n' }]) {
      const refused = await call('PATCH', '/api/session-meta/A', body);
      assert.equal(`${refused.status} ${refused.body.error.code}`, '400 SESSION_META_INVALID', JSON.stringify(body).slice(0, 60));
    }
    assert.equal(desk.browserGet('A')?.goal, null);
    assert.equal(desk.browserGet('A')?.cwd, '/a');
  });
});

test('IR-SBOARD-001 AC-3 projects are listed, created and changed; a name in use and an unknown id are refused', async () => {
  await withDesk(async (call) => {
    const created = await call('POST', '/api/projects', { name: ' Board ', rootPath: '/repo' });
    assert.equal(`${created.status} ${created.body.project.name} ${created.body.project.rootPath}`, '201 Board /repo');
    const second = await call('POST', '/api/projects', { name: 'Other' });
    assert.equal(second.body.project.rootPath, null);
    const taken = await call('POST', '/api/projects', { name: 'BOARD' });
    assert.equal(`${taken.status} ${taken.body.error.code}`, '409 PROJECT_NAME_TAKEN');
    const takenByRename = await call('PATCH', `/api/projects/${second.body.project.id}`, { name: 'board' });
    assert.equal(`${takenByRename.status} ${takenByRename.body.error.code}`, '409 PROJECT_NAME_TAKEN');
    const renamed = await call('PATCH', `/api/projects/${created.body.project.id}`, { name: 'BOARD' });
    assert.equal(`${renamed.status} ${renamed.body.project.name} ${renamed.body.project.rootPath}`, '200 BOARD /repo');
    const cleared = await call('PATCH', `/api/projects/${created.body.project.id}`, { rootPath: null });
    assert.equal(`${cleared.body.project.name} ${cleared.body.project.rootPath}`, 'BOARD null');
    for (const id of ['999', 'abc']) {
      const unknown = await call('PATCH', `/api/projects/${id}`, { name: 'x' });
      assert.equal(`${unknown.status} ${unknown.body.error.code}`, '404 PROJECT_NOT_FOUND');
    }
    for (const body of [{}, { name: '' }, { name: 'x'.repeat(81) }, { name: 'x', rootPath: 5 }, { name: 'x', other: 1 }]) {
      const refused = await call('POST', '/api/projects', body);
      assert.equal(`${refused.status} ${refused.body.error.code}`, '400 SESSION_META_INVALID', JSON.stringify(body).slice(0, 60));
    }
    const list = await call('GET', '/api/projects');
    assert.equal(list.body.projects.map((project: { name: string }) => project.name).join(), 'BOARD,Other');
  });
});

test('IR-SBOARD-001 AC-4 every call answers 503 while the session board is off', async () => {
  await withServer(undefined, async (call) => {
    for (const [method, path, body] of [
      ['GET', '/api/session-meta'], ['GET', '/api/session-meta/A'], ['PATCH', '/api/session-meta/A', { goal: 'g' }],
      ['GET', '/api/projects'], ['POST', '/api/projects', { name: 'x' }], ['PATCH', '/api/projects/1', { name: 'x' }],
    ] as const) {
      const off = await call(method, path, body);
      assert.equal(`${off.status} ${off.body.error.code}`, '503 SESSION_BOARD_UNAVAILABLE', `${method} ${path}`);
    }
  });
});
