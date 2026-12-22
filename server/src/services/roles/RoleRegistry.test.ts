// DR-MEM-002, FR-MEM-007, FR-MEM-008, FR-MEM-012, FR-MEM-024, FR-MEM-025, FR-MEM-027: the lead/coordinator registry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../memory/memoryDatabase.js';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { RoleRegistry, type RoleSnapshot, type RoleTab } from './RoleRegistry.js';

type Rec = Record<string, any>;

interface Harness {
  roles: RoleRegistry;
  db: SqliteDatabase;
  tabs: Map<string, RoleTab>;
  published: RoleSnapshot[];
  advance: (ms: number) => void;
  restart: () => RoleRegistry;
}

const tab = (alias: string, workspaceId = 'ws-1', currentSessionId: string | null = `sid-${alias}`): RoleTab =>
  ({ alias, workspaceId, workspaceName: `Workspace ${workspaceId}`, currentSessionId });

// A, B, D in ws-1; C in ws-2; E in ws-3.
async function withRoles(body: (h: Harness) => Promise<void> | void, wrapDb: (db: SqliteDatabase) => SqliteDatabase = (db) => db): Promise<void> {
  const opened = await openMemoryDatabase(':memory:');
  assert.equal(opened.ok, true);
  const realDb = (opened as { db: SqliteDatabase }).db;
  const db = wrapDb(realDb);
  let now = Date.parse('2026-11-30T00:00:00.000Z');
  const tabs = new Map<string, RoleTab>([['A', tab('Alpha')], ['B', tab('Beta')], ['C', tab('Gamma', 'ws-2')], ['D', tab('Delta')], ['E', tab('Epsilon', 'ws-3')]]);
  const published: RoleSnapshot[] = [];
  const make = () => new RoleRegistry({ db, now: () => new Date(now), tabOf: (key) => tabs.get(key), publish: (snapshot) => published.push(snapshot) });
  let roles = make();
  try {
    await body({ get roles() { return roles; }, db: realDb, tabs, published, advance: (ms: number) => { now += ms; }, restart: () => (roles = make()) } as Harness);
  } finally {
    realDb.close();
  }
}

const ok = (result: Rec): Rec => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};
const history = (db: SqliteDatabase) => db.prepare('SELECT session_key, role, event, actor_kind, actor_session_key, approval_id FROM role_registry_history ORDER BY id').all().map((row) => ({ ...(row as Rec) }));
const roleOf = (roles: RoleRegistry, key: string) => {
  const listed = ok(roles.list());
  if (listed.lead?.sessionKey === key) return 'lead';
  return (listed.coordinators as Rec[]).some((item) => item.sessionKey === key) ? 'coordinator' : null;
};
const coordinatorKeys = (roles: RoleRegistry) => (ok(roles.list()).coordinators as Rec[]).map((item) => item.sessionKey);

test('FR-MEM-032 AC-1: the history is read newest first, 50 at a time with a cursor, naming open tabs', async () => {
  await withRoles(({ roles, tabs }) => {
    for (let n = 0; n < 30; n += 1) {
      ok(roles.register('B', { sessionKey: 'A' }));
      ok(roles.clearByUser('A', 'coordinator'));
    }
    tabs.delete('B');
    const first = roles.history(undefined)!;
    assert.equal(first.items.length, 50);
    const [unregistered, registered] = first.items;
    assert.equal(JSON.stringify([unregistered.event, unregistered.role, unregistered.session, unregistered.actor]),
      JSON.stringify(['unregistered', 'coordinator', { sessionKey: 'A', alias: 'Alpha' }, { kind: 'user', sessionKey: null, alias: null }]));
    assert.equal(JSON.stringify(registered.actor), JSON.stringify({ kind: 'session', sessionKey: 'B', alias: null }));
    const second = roles.history(first.nextCursor!)!;
    assert.equal(second.items.length, 10);
    assert.equal(second.nextCursor, null);
    assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 60);
    assert.equal(roles.history('x'), null);
  });
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-024: MCP registers coordinators only

test('FR-MEM-024 AC-1: inputs are checked and the target must be an open tab', async () => {
  await withRoles(({ roles, db }) => {
    assert.equal((roles.register('B', { sessionKey: 'nope' }) as Rec).code, 'TARGET_NOT_FOUND');
    assert.equal((roles.register('B', { sessionKey: '' }) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.register('B', { sessionKey: 'A', role: 'boss' } as never) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.register('B', { sessionKey: 'A', replace: 'yes' } as never) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.register('B', { sessionKey: 'A', reason: 'r'.repeat(501) }) as Rec).code, 'VALIDATION_ERROR');
    ok(roles.register('B', { sessionKey: 'A', reason: 'r'.repeat(500) }));
    assert.equal(history(db).length, 1);
  });
});

test('FR-MEM-024 AC-2: role lead or a force argument is VALIDATION_ERROR pointing at the browser menu', async () => {
  await withRoles(({ roles, db }) => {
    const lead = roles.register('B', { sessionKey: 'A', role: 'lead' } as never) as Rec;
    assert.equal(lead.code, 'VALIDATION_ERROR');
    assert.match(lead.message, /context menu/);
    const forced = roles.register('B', { sessionKey: 'A', role: 'coordinator', force: true } as never) as Rec;
    assert.equal(forced.code, 'VALIDATION_ERROR');
    assert.match(forced.message, /context menu/);
    assert.equal(roles.leadSessionKey(), null);
    assert.deepEqual(coordinatorKeys(roles), []);
    assert.deepEqual(history(db), []);
  });
});

test('FR-MEM-024 AC-3/AC-4, DR-MEM-002 AC-7: the caller is the registrant, whatever the arguments say', async () => {
  await withRoles(({ roles, db }) => {
    const registered = ok(roles.register('B', { sessionKey: 'A', role: 'coordinator', registeredBy: 'X' } as never));
    assert.deepEqual(registered.role, {
      sessionKey: 'A', role: 'coordinator', workspaceId: 'ws-1',
      registeredBy: { kind: 'session', sessionKey: 'B', alias: 'Beta' }, registeredAt: '2026-11-30T00:00:00.000Z',
    });
    assert.deepEqual(history(db), [{ session_key: 'A', role: 'coordinator', event: 'registered', actor_kind: 'session', actor_session_key: 'B', approval_id: null }]);
    const row = db.prepare('SELECT registered_by_kind, registered_by_session_key FROM role_registry').get() as Rec;
    assert.deepEqual({ ...row }, { registered_by_kind: 'session', registered_by_session_key: 'B' });
    // A session may register itself.
    ok(roles.register('C', { sessionKey: 'C' }));
  });
});

test('FR-MEM-024 AC-5, DR-MEM-002 AC-9: a second coordinator in one workspace is ROLE_TAKEN and nothing changes', async () => {
  await withRoles(({ roles, db }) => {
    ok(roles.register('A', { sessionKey: 'B' }));
    const taken = roles.register('A', { sessionKey: 'D', role: 'coordinator' }) as Rec;
    assert.equal(taken.code, 'ROLE_TAKEN');
    assert.deepEqual(taken.current, { sessionKey: 'B', alias: 'Beta', workspaceId: 'ws-1', workspaceName: 'Workspace ws-1' });
    assert.deepEqual(coordinatorKeys(roles), ['B']);
    assert.equal(history(db).length, 1);
  });
});

test('FR-MEM-024 AC-6: replace true swaps the coordinator at once in one transaction, with no approval', async () => {
  await withRoles(({ roles, db, published }) => {
    ok(roles.register('A', { sessionKey: 'B' }));
    const swapped = ok(roles.register('C', { sessionKey: 'D', replace: true }));
    assert.deepEqual(swapped.replaced, { sessionKey: 'B', alias: 'Beta' });
    assert.equal(swapped.role.sessionKey, 'D');
    assert.deepEqual(coordinatorKeys(roles), ['D']);
    assert.deepEqual(history(db).slice(-2), [
      { session_key: 'B', role: 'coordinator', event: 'replaced', actor_kind: 'session', actor_session_key: 'C', approval_id: null },
      { session_key: 'D', role: 'coordinator', event: 'registered', actor_kind: 'session', actor_session_key: 'C', approval_id: null },
    ]);
    assert.deepEqual(published.at(-1)!.coordinators.map((item) => item.sessionKey), ['D']);
    assert.equal('pendingApprovals' in published.at(-1)!, false);
  });
});

test('FR-MEM-024 AC-7: the coordinator again, or the lead, is ROLE_ALREADY_ASSIGNED; the lead stays', async () => {
  await withRoles(({ roles }) => {
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('A', { sessionKey: 'B' }));
    const again = roles.register('C', { sessionKey: 'B' }) as Rec;
    assert.equal(again.code, 'ROLE_ALREADY_ASSIGNED');
    assert.equal(again.role.role, 'coordinator');
    for (const replace of [false, true]) {
      assert.equal((roles.register('C', { sessionKey: 'A', replace }) as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    }
    assert.equal(roleOf(roles, 'A'), 'lead');
  });
});

test('FR-MEM-024 AC-8: one coordinator in each of two workspaces; the lead\'s workspace may have one too', async () => {
  await withRoles(({ roles }) => {
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('A', { sessionKey: 'B' }));
    ok(roles.register('A', { sessionKey: 'C' }));
    assert.deepEqual(coordinatorKeys(roles).sort(), ['B', 'C']);
  });
});

test('FR-MEM-024 AC-9: replace with an empty seat is a plain registration', async () => {
  await withRoles(({ roles, db }) => {
    const answer = ok(roles.register('A', { sessionKey: 'B', replace: true }));
    assert.equal('replaced' in answer, false);
    assert.deepEqual(history(db).map((row) => row.event), ['registered']);
  });
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-008: MCP releases coordinators only

test('FR-MEM-008 AC-1/AC-2: anyone removes a coordinator with confirm', async () => {
  await withRoles(({ roles, db }) => {
    ok(roles.register('A', { sessionKey: 'C' }));
    assert.equal((roles.unregister('B', { sessionKey: 'C', confirm: false }) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.unregister('B', { sessionKey: 'D', confirm: true }) as Rec).code, 'TARGET_NOT_FOUND');
    assert.deepEqual(ok(roles.unregister('B', { sessionKey: 'C', confirm: true })).removed, { sessionKey: 'C', role: 'coordinator' });
    assert.deepEqual(history(db).at(-1), { session_key: 'C', role: 'coordinator', event: 'unregistered', actor_kind: 'session', actor_session_key: 'B', approval_id: null });
  });
});

test('FR-MEM-008 AC-6/AC-7: nobody removes the lead over MCP, not even the lead; registering as lead is refused', async () => {
  await withRoles(({ roles }) => {
    ok(roles.setByUser('A', 'lead'));
    for (const caller of ['B', 'A']) {
      const refused = roles.unregister(caller, { sessionKey: 'A', confirm: true }) as Rec;
      assert.equal(refused.code, 'LEAD_PROTECTED');
      assert.match(refused.message, /context menu/);
    }
    assert.equal((roles.register('B', { sessionKey: 'B', role: 'lead' } as never) as Rec).code, 'VALIDATION_ERROR');
    assert.equal(roleOf(roles, 'A'), 'lead');
  });
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-007: list

test('FR-MEM-007 AC-2/AC-5: list answers lead and coordinators with the registrant kind, and no pending requests', async () => {
  await withRoles(({ roles, tabs }) => {
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('B', { sessionKey: 'C' }));
    let listed = ok(roles.list());
    assert.deepEqual(listed.lead, {
      sessionKey: 'A', role: 'lead', alias: 'Alpha', currentSessionId: 'sid-Alpha', workspaceId: 'ws-1', workspaceName: 'Workspace ws-1',
      tabOpen: true, registeredBy: { kind: 'user', sessionKey: null, alias: null }, registeredAt: '2026-11-30T00:00:00.000Z',
    });
    assert.deepEqual(listed.coordinators[0].registeredBy, { kind: 'session', sessionKey: 'B', alias: 'Beta' });
    assert.equal('pendingApprovals' in listed, false);
    assert.match(listed.note, /sessionKey/);
    tabs.set('A', tab('Alpha', 'ws-1', 'sid-new'));
    assert.equal(ok(roles.list()).lead.currentSessionId, 'sid-new');
    tabs.delete('A');
    listed = ok(roles.list());
    assert.equal(listed.lead.tabOpen, false);
    assert.equal(listed.lead.alias, 'Alpha');
    assert.equal(listed.lead.workspaceId, null);
    assert.equal(listed.lead.workspaceName, null);
    assert.equal(listed.lead.currentSessionId, null);
  });
});

test('FR-MEM-007 AC-6: coordinators have different workspaces', async () => {
  await withRoles(({ roles }) => {
    ok(roles.register('A', { sessionKey: 'B' }));
    ok(roles.register('A', { sessionKey: 'C' }));
    const ids = (ok(roles.list()).coordinators as Rec[]).map((item) => item.workspaceId);
    assert.deepEqual(ids.sort(), ['ws-1', 'ws-2']);
  });
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-025: the browser's context menu

test('FR-MEM-025 AC-1/AC-2/AC-3, DR-MEM-002 AC-7: the browser user sets and clears the lead', async () => {
  await withRoles(({ roles, db, published }) => {
    const set = ok(roles.setByUser('A', 'lead'));
    assert.equal(set.snapshot.lead.sessionKey, 'A');
    assert.deepEqual(history(db).at(-1), { session_key: 'A', role: 'lead', event: 'registered', actor_kind: 'user', actor_session_key: null, approval_id: null });
    const row = db.prepare('SELECT registered_by_kind, registered_by_session_key FROM role_registry').get() as Rec;
    assert.deepEqual({ ...row }, { registered_by_kind: 'user', registered_by_session_key: null });
    assert.equal(published.at(-1)!.lead!.sessionKey, 'A');
    const taken = roles.setByUser('B', 'lead') as Rec;
    assert.equal(taken.code, 'ROLE_TAKEN');
    assert.deepEqual(taken.current, { sessionKey: 'A', alias: 'Alpha', workspaceId: 'ws-1', workspaceName: 'Workspace ws-1' });
    const cleared = ok(roles.clearByUser('A', 'lead'));
    assert.equal(cleared.snapshot.lead, null);
    assert.deepEqual(history(db).at(-1), { session_key: 'A', role: 'lead', event: 'unregistered', actor_kind: 'user', actor_session_key: null, approval_id: null });
    ok(roles.setByUser('B', 'lead'));
  });
});

test('FR-MEM-025 AC-4/AC-5/AC-6: the browser user sets and clears the coordinator of a workspace', async () => {
  await withRoles(({ roles, db }) => {
    ok(roles.setByUser('B', 'coordinator'));
    assert.deepEqual(history(db).at(-1), { session_key: 'B', role: 'coordinator', event: 'registered', actor_kind: 'user', actor_session_key: null, approval_id: null });
    const taken = roles.setByUser('D', 'coordinator') as Rec;
    assert.equal(taken.code, 'ROLE_TAKEN');
    assert.equal(taken.current.sessionKey, 'B');
    ok(roles.setByUser('C', 'coordinator'));
    ok(roles.clearByUser('B', 'coordinator'));
    assert.deepEqual(history(db).at(-1), { session_key: 'B', role: 'coordinator', event: 'unregistered', actor_kind: 'user', actor_session_key: null, approval_id: null });
    ok(roles.setByUser('D', 'coordinator'));
    assert.deepEqual(coordinatorKeys(roles).sort(), ['C', 'D']);
  });
});

test('FR-MEM-025 AC-7, FR-MEM-025 AC-14: the lead cannot also be a coordinator; a role already held is ROLE_ALREADY_ASSIGNED', async () => {
  await withRoles(({ roles }) => {
    ok(roles.setByUser('A', 'lead'));
    assert.equal((roles.setByUser('A', 'coordinator') as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    assert.equal((roles.setByUser('A', 'lead') as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    ok(roles.setByUser('B', 'coordinator'));
    assert.equal((roles.setByUser('B', 'coordinator') as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    assert.equal((roles.setByUser('nope', 'lead') as Rec).code, 'TARGET_NOT_FOUND');
    assert.equal((roles.setByUser('B', 'boss' as never) as Rec).code, 'VALIDATION_ERROR');
  });
});

test('FR-MEM-025 AC-8: a coordinator set as lead becomes the lead and its workspace seat empties (converted)', async () => {
  await withRoles(({ roles, db }) => {
    ok(roles.setByUser('B', 'coordinator'));
    ok(roles.setByUser('B', 'lead'));
    assert.equal(roleOf(roles, 'B'), 'lead');
    assert.deepEqual(coordinatorKeys(roles), []);
    assert.deepEqual(history(db).at(-1), { session_key: 'B', role: 'lead', event: 'converted', actor_kind: 'user', actor_session_key: null, approval_id: null });
    ok(roles.setByUser('D', 'coordinator'));
  });
});

test('FR-MEM-025 AC-13: clearing a role the session does not hold changes nothing and is not an error', async () => {
  await withRoles(({ roles, db, published }) => {
    ok(roles.setByUser('B', 'coordinator'));
    const rows = history(db).length;
    const events = published.length;
    for (const [key, role] of [['A', 'lead'], ['B', 'lead'], ['D', 'coordinator'], ['gone', 'coordinator']] as const) {
      const answer = ok(roles.clearByUser(key, role));
      assert.deepEqual(answer.snapshot.coordinators.map((item: Rec) => item.sessionKey), ['B']);
    }
    assert.equal(history(db).length, rows);
    assert.equal(published.length, events);
    assert.equal((roles.clearByUser('B', 'boss' as never) as Rec).code, 'VALIDATION_ERROR');
  });
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-027: one coordinator per workspace when tabs move and at start

test('FR-MEM-027 AC-1: a coordinator tab moved into a workspace with a coordinator loses its role (demoted)', async () => {
  await withRoles(({ roles, db, tabs, published }) => {
    ok(roles.register('A', { sessionKey: 'B' }));
    ok(roles.register('A', { sessionKey: 'C' }));
    tabs.set('C', tab('Gamma', 'ws-1'));
    roles.tabMoved('C');
    assert.deepEqual(coordinatorKeys(roles), ['B']);
    assert.deepEqual(history(db).at(-1), { session_key: 'C', role: 'coordinator', event: 'demoted', actor_kind: 'system', actor_session_key: null, approval_id: null });
    assert.deepEqual(published.at(-1)!.coordinators.map((item) => item.sessionKey), ['B']);
  });
});

test('FR-MEM-027 AC-2/AC-3: into an empty seat the coordinator stays; the lead moves untouched', async () => {
  await withRoles(({ roles, db, tabs }) => {
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('A', { sessionKey: 'B' }));
    ok(roles.register('A', { sessionKey: 'C' }));
    const rows = history(db).length;
    tabs.set('B', tab('Beta', 'ws-3'));
    roles.tabMoved('B');
    tabs.set('A', tab('Alpha', 'ws-2'));
    roles.tabMoved('A');
    assert.equal(roleOf(roles, 'A'), 'lead');
    assert.deepEqual(coordinatorKeys(roles).sort(), ['B', 'C']);
    assert.equal((ok(roles.list()).coordinators as Rec[]).find((item) => item.sessionKey === 'B')!.workspaceId, 'ws-3');
    assert.equal(history(db).length, rows);
  });
});

test('FR-MEM-027 AC-4/AC-5: start-up keeps the earliest coordinator of each workspace and touches nothing else', async () => {
  await withRoles(({ roles, db, tabs, published }) => {
    db.exec(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
      created_at, updated_at, updated_by_session_key) VALUES ('global','', 'm1', 2, 'h1', 'A', 'A', 't', 't', 'A')`);
    tabs.set('F', tab('Phi'));
    tabs.set('G', tab('Gimel', 'ws-2'));
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('A', { sessionKey: 'E' }));
    // Rows an older server could have left: ws-1 holds D (t3), B (t1), F (t2); ws-2 holds G and C at the same time.
    const insert = db.prepare(`INSERT INTO role_registry (session_key, role, registered_by_kind, registered_by_session_key, registered_at)
      VALUES (?, 'coordinator', 'session', 'A', ?)`);
    insert.run('D', '2026-11-29T00:00:03.000Z');
    insert.run('B', '2026-11-29T00:00:01.000Z');
    insert.run('F', '2026-11-29T00:00:02.000Z');
    insert.run('G', '2026-11-29T00:00:01.000Z');
    insert.run('C', '2026-11-29T00:00:01.000Z');
    const rows = history(db).length;
    roles.dedupeCoordinators();
    assert.equal(roleOf(roles, 'A'), 'lead');
    assert.deepEqual(coordinatorKeys(roles).sort(), ['B', 'C', 'E']);
    const added = history(db).slice(rows);
    assert.deepEqual(added.map((row) => [row.session_key, row.event, row.actor_kind, row.actor_session_key]).sort(),
      [['D', 'deduplicated', 'system', null], ['F', 'deduplicated', 'system', null], ['G', 'deduplicated', 'system', null]]);
    assert.equal(Number((db.prepare('SELECT count(*) AS n FROM memory_items').get() as Rec).n), 1);
    assert.deepEqual(published.at(-1)!.coordinators.map((item) => item.sessionKey).sort(), ['B', 'C', 'E']);
    // Nothing left to remove: a second run writes nothing.
    const after = history(db).length;
    const events = published.length;
    roles.dedupeCoordinators();
    assert.equal(history(db).length, after);
    assert.equal(published.length, events);
  });
});

test('FR-MEM-027 AC-4 (spec example): t1, t2, t3 in one workspace leave t1 and two deduplicated rows', async () => {
  await withRoles(({ roles, db, tabs }) => {
    tabs.set('F', tab('Phi'));
    const insert = db.prepare(`INSERT INTO role_registry (session_key, role, registered_by_kind, registered_by_session_key, registered_at)
      VALUES (?, 'coordinator', 'user', NULL, ?)`);
    insert.run('F', '2026-11-29T00:00:02.000Z');
    insert.run('D', '2026-11-29T00:00:03.000Z');
    insert.run('B', '2026-11-29T00:00:01.000Z');
    roles.dedupeCoordinators();
    assert.deepEqual(coordinatorKeys(roles), ['B']);
    assert.equal(history(db).filter((row) => row.event === 'deduplicated').length, 2);
  });
});

test('FR-MEM-024 AC-6 (one transaction): a failure while registering the new coordinator leaves the old one', async () => {
  let failRegistered = false;
  const wrap = (db: SqliteDatabase): SqliteDatabase => ({
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      return {
        get: (...params: unknown[]) => statement.get(...params),
        all: (...params: unknown[]) => statement.all(...params),
        run: (...params: unknown[]) => {
          if (failRegistered && params.includes('registered')) throw new Error('disk full');
          return statement.run(...params);
        },
      };
    },
  });
  await withRoles(({ roles, db }) => {
    ok(roles.register('A', { sessionKey: 'B' }));
    failRegistered = true;
    assert.throws(() => roles.register('A', { sessionKey: 'D', replace: true }), /disk full/);
    failRegistered = false;
    assert.deepEqual(coordinatorKeys(roles), ['B']);
    assert.deepEqual(history(db).map((row) => row.event), ['registered']);
  }, wrap);
});

// ---------------------------------------------------------------------------------------------
// FR-MEM-012: closed tabs

test('FR-MEM-012 AC-1/AC-5/AC-6: closed tabs lose their roles at once; memories are never touched', async () => {
  await withRoles((h) => {
    h.db.exec(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
      created_at, updated_at, updated_by_session_key) VALUES
      ('global','', 'm1', 2, 'h1', 'A', 'A', 't', 't', 'A'), ('global','', 'm2', 2, 'h2', 'B', 'B', 't', 't', 'B'),
      ('global','', 'm3', 2, 'h3', 'C', 'C', 't', 't', 'C'), ('workspace','ws-1', 'm4', 2, 'h4', 'A', 'A', 't', 't', 'A'),
      ('workspace','ws-1', 'm5', 2, 'h5', 'B', 'B', 't', 't', 'B'), ('workspace','ws-2', 'm6', 2, 'h6', 'C', 'C', 't', 't', 'C')`);
    ok(h.roles.setByUser('A', 'lead'));
    ok(h.roles.register('A', { sessionKey: 'B' }));
    ok(h.roles.register('A', { sessionKey: 'C' }));
    h.tabs.delete('A');
    h.tabs.delete('B');
    h.roles.tabsRemoved(['A', 'B']);
    const listed = ok(h.roles.list());
    assert.equal(listed.lead, null);
    assert.deepEqual((listed.coordinators as Rec[]).map((item) => item.sessionKey), ['C']);
    assert.equal(Number((h.db.prepare('SELECT count(*) AS n FROM memory_items').get() as Rec).n), 6);
    const swept = history(h.db).filter((row) => row.event === 'swept');
    assert.deepEqual(swept.map((row) => [row.session_key, row.actor_kind, row.actor_session_key]), [['A', 'system', null], ['B', 'system', null]]);
    // DR-MEM-002 AC-6: history outlives the entries.
    assert.ok(history(h.db).some((row) => row.session_key === 'A' && row.event === 'registered'));
  });
});

test('FR-MEM-012 AC-2: the periodic check removes an entry only when it is missing twice in a row', async () => {
  await withRoles((h) => {
    ok(h.roles.register('A', { sessionKey: 'B' }));
    ok(h.roles.register('A', { sessionKey: 'C' }));
    h.roles.sweep(new Set(['A', 'C']));
    assert.equal(roleOf(h.roles, 'B'), 'coordinator');
    h.roles.sweep(new Set(['A', 'B', 'C']));
    h.roles.sweep(new Set(['A', 'C']));
    assert.equal(roleOf(h.roles, 'B'), 'coordinator', 'the mark was cleared when B came back');
    h.roles.sweep(new Set(['A', 'C']));
    assert.equal(roleOf(h.roles, 'B'), null);
    assert.equal(history(h.db).at(-1)!.event, 'swept');
  });
});

test('FR-MEM-012 AC-3/AC-4/AC-8: before the workspaces load nothing is swept; session ids and stopped sessions do not matter', async () => {
  await withRoles((h) => {
    ok(h.roles.setByUser('A', 'lead'));
    h.roles.sweep(undefined);
    h.roles.sweep(undefined);
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    h.tabs.set('A', tab('Alpha', 'ws-1', null));
    h.roles.sweep(new Set(['A']));
    h.roles.sweep(new Set(['A']));
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.equal(roleOf(h.restart(), 'A'), 'lead');
  });
});

test('SEC-MEM-003, FR-MCP-031: the registry names the lead and the coordinator of a workspace', async () => {
  await withRoles((h) => {
    assert.equal(h.roles.leadSessionKey(), null);
    assert.equal(h.roles.coordinatorOf('ws-1'), null);
    ok(h.roles.setByUser('A', 'lead'));
    ok(h.roles.register('A', { sessionKey: 'B' }));
    assert.equal(h.roles.leadSessionKey(), 'A');
    assert.equal(h.roles.coordinatorOf('ws-1'), 'B');
    assert.equal(h.roles.coordinatorOf('ws-2'), null);
  });
});

test('FR-MEM-014 AC-5/AC-6: every change publishes the whole registry; reading publishes nothing', async () => {
  await withRoles((h) => {
    ok(h.roles.setByUser('A', 'lead'));
    assert.equal(h.published.at(-1)!.lead!.sessionKey, 'A');
    ok(h.roles.register('A', { sessionKey: 'B' }));
    assert.deepEqual(h.published.at(-1)!.coordinators.map((item) => item.sessionKey), ['B']);
    ok(h.roles.unregister('A', { sessionKey: 'B', confirm: true }));
    assert.deepEqual(h.published.at(-1)!.coordinators, []);
    ok(h.roles.clearByUser('A', 'lead'));
    assert.equal(h.published.at(-1)!.lead, null);
    const count = h.published.length;
    h.roles.list();
    h.roles.snapshot();
    assert.equal(h.published.length, count);
  });
});

test('FR-MEM-027 AC-2, FR-MEM-014 AC-6 (review HIGH): a moved role tab is broadcast with its new workspace; a tab with no role says nothing', async () => {
  await withRoles(({ roles, tabs, published }) => {
    ok(roles.setByUser('A', 'lead'));
    ok(roles.register('A', { sessionKey: 'B' }));
    let count = published.length;
    tabs.set('B', tab('Beta', 'ws-3'));
    roles.tabMoved('B');
    assert.equal(published.length, count + 1, 'a coordinator moved into an empty seat is broadcast');
    assert.deepEqual(published.at(-1)!.coordinators.map((item) => [item.sessionKey, item.workspaceId]), [['B', 'ws-3']]);
    count = published.length;
    tabs.set('A', tab('Alpha', 'ws-2'));
    roles.tabMoved('A');
    assert.equal(published.length, count + 1, 'the lead moved is broadcast');
    assert.equal(published.at(-1)!.lead!.workspaceId, 'ws-2');
    assert.equal(published.at(-1)!.lead!.workspaceName, 'Workspace ws-2');
    count = published.length;
    tabs.set('D', tab('Delta', 'ws-2'));
    roles.tabMoved('D');
    assert.equal(published.length, count, 'a tab with no role is not broadcast');
  });
});

const insertCoordinator = (db: SqliteDatabase, key: string, at: string) => db.prepare(`INSERT INTO role_registry (session_key, role, registered_by_kind, registered_by_session_key, registered_at)
  VALUES (?, 'coordinator', 'user', NULL, ?)`).run(key, at);

test('FR-MEM-024 AC-6, DR-MEM-002 AC-9 (review M-1): replace removes every coordinator the workspace holds', async () => {
  await withRoles(({ roles, db }) => {
    // Two coordinators in ws-1, as a move racing a registration could leave them.
    insertCoordinator(db, 'B', '2026-11-29T00:00:01.000Z');
    insertCoordinator(db, 'D', '2026-11-29T00:00:02.000Z');
    const answer = ok(roles.register('C', { sessionKey: 'A', replace: true }));
    assert.deepEqual(coordinatorKeys(roles), ['A']);
    assert.deepEqual(history(db).filter((row) => row.event === 'replaced').map((row) => row.session_key).sort(), ['B', 'D']);
    assert.equal(answer.replaced.sessionKey, 'B');
  });
});

test('FR-MEM-027 AC-1, DR-MEM-002 AC-9 (review M-1): a move re-establishes one coordinator in the target workspace, the resident first', async () => {
  await withRoles(({ roles, db, tabs }) => {
    insertCoordinator(db, 'B', '2026-11-29T00:00:02.000Z');
    insertCoordinator(db, 'D', '2026-11-29T00:00:03.000Z');
    insertCoordinator(db, 'C', '2026-11-29T00:00:01.000Z');
    tabs.set('C', tab('Gamma', 'ws-1'));
    roles.tabMoved('C');
    assert.deepEqual(coordinatorKeys(roles), ['B'], 'the earliest resident stays, even though the moved tab registered first');
    const events = history(db).map((row) => [row.session_key, row.event, row.actor_kind]);
    assert.deepEqual(events.sort(), [['C', 'demoted', 'system'], ['D', 'deduplicated', 'system']]);
  });
});
