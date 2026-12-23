// IR-SBOARD-001: session fields and projects over REST, on a real desk.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { openSessionBoardDatabase } from '../services/sessionBoard/sessionBoardDatabase.js';
import { createSessionDesk, type SessionDesk } from '../services/sessionBoard/sessionDesk.js';
import type { DeskTab } from '../services/sessionBoard/sessionMetaStore.js';
import type { NoBoard } from '../services/sessionBoard/sessionBoardFeature.js';
import { QUIET_PORTS, withTestDesk } from '../services/sessionBoard/testDesk.js';
import { createProjectRoutes, createSessionMetaRoutes } from './sessionMetaRoutes.js';

type Call = (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;

async function withServer(desk: Parameters<typeof createSessionMetaRoutes>[0], run: (call: Call) => Promise<void>) {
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
    await withServer(() => desk, (call) => run(call, desk, tabs));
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

test('IR-SBOARD-001 AC-2 FR-SBOARD-019 AC-7 PATCH refuses a wrong type or length, no field, and any field it does not offer', async () => {
  await withDesk(async (call, desk) => {
    for (const body of [{ goal: 5 }, { duty: 'x'.repeat(41) }, { project: '' }, { userMemo: 'x'.repeat(2001) }, {}, [], { goal: 'g', cwd: '/evil' }, { goal: 'g', lastCwd: '/evil' }, { agentNote: 'n' }]) {
      const refused = await call('PATCH', '/api/session-meta/A', body);
      assert.equal(`${refused.status} ${refused.body.error.code}`, '400 SESSION_META_INVALID', JSON.stringify(body).slice(0, 60));
    }
    assert.equal(desk.browserGet('A')?.goal, null);
    assert.equal(desk.browserGet('A')?.cwd, '/a');
  });
});

test('FR-SBOARD-015 AC-5 a refused PATCH names the field, so the editor can put the reason beside it', async () => {
  await withDesk(async (call) => {
    for (const [field, body] of [['duty', { goal: 'g', duty: 'x'.repeat(41) }], ['userMemo', { userMemo: 5 }]] as const) {
      assert.equal((await call('PATCH', '/api/session-meta/A', body)).body.error.field, field);
    }
    assert.equal((await call('PATCH', '/api/session-meta/A', {})).body.error.field, undefined);
  });
});

test('IR-SBOARD-002 AC-1 PATCH sets and clears the progress as the user, and refuses a wrong state or length', async () => {
  await withDesk(async (call, desk) => {
    const said = (answer: { status: number; body: any }) => `${answer.status} ${answer.body.session.progress?.state} [${answer.body.session.progress?.summary}] ${answer.body.session.sources.progress}`;
    assert.equal(said(await call('PATCH', '/api/session-meta/A', { progress: { state: 'blocked', summary: ' no key ' } })), '200 blocked [no key] user');
    assert.equal(said(await call('PATCH', '/api/session-meta/A', { progress: { state: 'done' } })), '200 done [] user');
    for (const progress of [{}, 'done', { state: 'started' }, { state: 'done', summary: 5 }, { state: 'done', summary: null }, { state: 'done', summary: 'x'.repeat(201) }]) {
      const refused = await call('PATCH', '/api/session-meta/A', { progress });
      assert.equal(`${refused.status} ${refused.body.error?.code}`, '400 SESSION_META_INVALID', JSON.stringify(progress).slice(0, 60));
    }
    assert.equal(desk.browserGet('A')?.progress?.state, 'done');
    assert.equal(said(await call('PATCH', '/api/session-meta/A', { progress: null })), '200 undefined [undefined] null');
  });
});

test('IR-SBOARD-002 AC-4 a field the user cleared is taken again by an agent', async () => {
  await withDesk(async (call, desk) => {
    await call('PATCH', '/api/session-meta/A', { project: 'P', duty: 'd', goal: 'g' });
    const cleared = await call('PATCH', '/api/session-meta/A', { project: null, duty: null, goal: null });
    const { project, duty, goal, sources } = cleared.body.session;
    assert.equal([project, duty, goal, sources.project, sources.duty, sources.goal].map(String).join(), 'null,null,null,null,null,null');
    assert.equal(desk.write('A', { source: 'supervisor', sessionKey: 'B' }, { project: 'Q', duty: 'e', goal: 'h' }).ok, true);
  });
});

test('IR-SBOARD-002 AC-3 the history comes newest first, 50 at a time, with who changed what', async () => {
  await withDesk(async (call, desk, tabs) => {
    (tabs[1] as { name?: string }).name = 'boss';
    const none = await call('GET', '/api/session-meta/A/history');
    assert.equal(`${none.status} ${none.body.entries.length} ${none.body.nextCursor}`, '200 0 null', 'an open session nobody wrote about');
    for (let i = 1; i <= 46; i += 1) await call('PATCH', '/api/session-meta/A', { goal: `g${i}` });
    await call('PATCH', '/api/session-meta/A', { project: 'One', userMemo: 'memo' });
    await call('PATCH', '/api/session-meta/A', { progress: { state: 'blocked', summary: 'a: b' } });
    desk.write('A', { source: 'self', sessionKey: 'A' }, { progress: { state: 'done', summary: 's' }, agentNote: 'n' });
    desk.write('A', { source: 'supervisor', sessionKey: 'B' }, { supervisor: 'B' });
    desk.write('A', { source: 'supervisor', sessionKey: 'gone' }, { duty: 'd' });
    const first = await call('GET', '/api/session-meta/A/history');
    assert.equal(`${first.status} ${first.body.entries.length}`, '200 50');
    const lines = first.body.entries.map((entry: any) => [entry.field, JSON.stringify(entry.oldValue), JSON.stringify(entry.newValue), entry.source, entry.actor && `${entry.actor.sessionKey}=${entry.actor.alias}`].join('|'));
    assert.equal(lines.slice(0, 8).join('\n'), [
      'duty|null|"d"|supervisor|gone=gone',
      'supervisor|null|"B"|supervisor|B=boss',
      'agentNote|null|"n"|self|A=A',
      'progress|{"state":"blocked","summary":"a: b"}|{"state":"done","summary":"s"}|self|A=A',
      'progress|null|{"state":"blocked","summary":"a: b"}|user|',
      'userMemo|null|"memo"|user|',
      'project|null|"One"|user|',
      'goal|"g45"|"g46"|user|',
    ].join('\n'));
    assert.equal(first.body.entries.every((entry: any) => typeof entry.id === 'number' && Date.parse(entry.at) > 0), true);
    const second = await call('GET', `/api/session-meta/A/history?cursor=${encodeURIComponent(first.body.nextCursor)}`);
    assert.equal(`${second.body.entries.map((entry: any) => entry.newValue).join()} ${second.body.nextCursor}`, 'g3,g2,g1 null');
    assert.equal((await call('GET', '/api/session-meta/B/history')).body.entries.length, 0, 'the history of that session only');
  });
});

test('IR-SBOARD-002 AC-3 the history of an unknown session is 404, a cursor nobody gave out 400', async () => {
  await withDesk(async (call) => {
    const missing = await call('GET', '/api/session-meta/nobody/history');
    assert.equal(`${missing.status} ${missing.body.error?.code}`, '404 SESSION_META_NOT_FOUND');
    for (const query of ['cursor=x', 'cursor=', 'cursor=1&cursor=2']) {
      const refused = await call('GET', `/api/session-meta/A/history?${query}`);
      assert.equal(`${refused.status} ${refused.body.error?.code}`, '400 SESSION_META_INVALID', query);
    }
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

test('FR-SBOARD-018 AC-1 a merge moves open and closed sessions with a history row each and removes the project', async () => {
  await withDesk(async (call, desk, tabs) => {
    await call('PATCH', '/api/session-meta/A', { project: 'Old' });
    await call('PATCH', '/api/session-meta/B', { project: 'Old' });
    tabs.shift();
    desk.tabsRemoved(['A']);
    const old = (await call('GET', '/api/projects')).body.projects[0];
    assert.equal([old.name, old.nameSource, old.remoteUrl, old.openSessions, old.closedSessions].join('|'), 'Old|user||1|1');
    const kept = (await call('POST', '/api/projects', { name: 'Kept' })).body.project;
    assert.equal(`${kept.openSessions} ${kept.closedSessions}`, '0 0');
    const merged = await call('POST', `/api/projects/${old.id}/merge`, { intoProjectId: kept.id });
    assert.equal([merged.status, merged.body.project?.id === kept.id, merged.body.project?.name, merged.body.project?.openSessions, merged.body.project?.closedSessions, merged.body.movedSessions].join(), '200,true,Kept,1,1,2');
    assert.equal((await call('GET', '/api/projects')).body.projects.map((project: { name: string }) => project.name).join(), 'Kept');
    for (const key of ['A', 'B']) {
      assert.equal(desk.browserGet(key)?.project?.name, 'Kept', key);
      const [entry] = (await call('GET', `/api/session-meta/${key}/history`)).body.entries;
      assert.equal([entry.field, entry.oldValue, entry.newValue, entry.source, entry.actor].join('|'), 'project|Old|Kept|user|', `DR-SBOARD-003 AC-4 ${key}`);
    }
  });
});

test('FR-SBOARD-018 AC-4 a merge with an unknown project is 404, with itself or a wrong id 400, and changes nothing', async () => {
  await withDesk(async (call, desk) => {
    await call('PATCH', '/api/session-meta/A', { project: 'One' });
    const { id } = desk.projects()[0];
    for (const [from, body, expected] of [
      [999, { intoProjectId: id }, '404 PROJECT_NOT_FOUND'], ['abc', { intoProjectId: id }, '404 PROJECT_NOT_FOUND'], [id, { intoProjectId: 999 }, '404 PROJECT_NOT_FOUND'],
      [id, { intoProjectId: id }, '400 SESSION_META_INVALID'], [id, { intoProjectId: String(id) }, '400 SESSION_META_INVALID'], [id, {}, '400 SESSION_META_INVALID'],
    ] as const) {
      const refused = await call('POST', `/api/projects/${from}/merge`, body);
      assert.equal(`${refused.status} ${refused.body.error?.code}`, expected, `${from} ${JSON.stringify(body)}`);
    }
    assert.equal(`${desk.projects().length} ${desk.browserGet('A')?.project?.name}`, '1 One');
  });
});

test('IR-SBOARD-001 AC-4 FR-SBOARD-024 AC-3 every call answers 503 while there is no session board, and says whether it was switched off', async () => {
  let code: NoBoard = 'SESSION_BOARD_UNAVAILABLE';
  await withServer(() => code, async (call) => {
    for (code of ['SESSION_BOARD_UNAVAILABLE', 'SESSION_BOARD_DISABLED'] as const) for (const [method, path, body] of [
      ['GET', '/api/session-meta'], ['GET', '/api/session-meta/A'], ['PATCH', '/api/session-meta/A', { goal: 'g' }], ['GET', '/api/session-meta/A/history'],
      ['GET', '/api/projects'], ['POST', '/api/projects', { name: 'x' }], ['PATCH', '/api/projects/1', { name: 'x' }],
      ['POST', '/api/projects/1/merge', { intoProjectId: 2 }],
    ] as const) {
      const off = await call(method, path, body);
      assert.equal(`${off.status} ${off.body.error.code}`, `503 ${code}`, `${method} ${path}`);
    }
  });
});

test('FR-SBOARD-024 AC-3 AC-8 the routes serve the board that is open now', async () => {
  await withTestDesk(async (first) => withTestDesk(async (second) => {
    let desk = first.desk;
    await withServer(() => desk, async (call) => {
      await call('PATCH', '/api/session-meta/W', { goal: 'g' });
      desk = second.desk;
      assert.equal((await call('GET', '/api/session-meta/W')).body.session.goal, null);
    });
  }));
});
