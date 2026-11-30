// DR-MEM-002, FR-MEM-006~010, FR-MEM-012: the lead/coordinator registry and lead replacement requests.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openMemoryDatabase } from '../memory/memoryDatabase.js';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { APPROVAL_COOLDOWN_SECONDS, RoleRegistry, type RoleEvent, type RoleTab } from './RoleRegistry.js';

type Rec = Record<string, any>;

interface Harness {
  roles: RoleRegistry;
  db: SqliteDatabase;
  tabs: Map<string, RoleTab>;
  events: RoleEvent[];
  settings: { approvalTimeoutSeconds: number; replacedLead: 'regular' | 'coordinator' };
  advance: (ms: number) => void;
  /** Moves the clock without running due timers (a timer that has not fired yet). */
  skew: (ms: number) => void;
  restart: () => RoleRegistry;
}

const tab = (alias: string, workspaceId = 'ws-1', currentSessionId: string | null = `sid-${alias}`): RoleTab =>
  ({ alias, workspaceId, workspaceName: `Workspace ${workspaceId}`, currentSessionId });

async function withRoles(body: (h: Harness) => Promise<void> | void, wrapDb: (db: SqliteDatabase) => SqliteDatabase = (db) => db): Promise<void> {
  const opened = await openMemoryDatabase(':memory:');
  assert.equal(opened.ok, true);
  const realDb = (opened as { db: SqliteDatabase }).db;
  const db = wrapDb(realDb);
  let now = Date.parse('2026-11-30T00:00:00.000Z');
  const timers: Array<{ at: number; fn: () => void; cancelled: boolean }> = [];
  const tabs = new Map<string, RoleTab>([['A', tab('Alpha')], ['B', tab('Beta')], ['C', tab('Gamma', 'ws-2')], ['D', tab('Delta')]]);
  const events: RoleEvent[] = [];
  const settings = { approvalTimeoutSeconds: 60, replacedLead: 'regular' as 'regular' | 'coordinator' };
  let ids = 0;
  const make = () => new RoleRegistry({
    db,
    now: () => new Date(now),
    tabOf: (key) => tabs.get(key),
    settings: () => ({ ...settings }),
    setTimer: (fn, ms) => {
      const timer = { at: now + ms, fn, cancelled: false };
      timers.push(timer);
      return () => { timer.cancelled = true; };
    },
    newApprovalId: () => `ap-${++ids}`,
    publish: (event) => events.push(event),
  });
  let roles = make();
  const advance = (ms: number) => {
    now += ms;
    for (const timer of timers.filter((entry) => !entry.cancelled && entry.at <= now)) {
      timer.cancelled = true;
      timer.fn();
    }
  };
  try {
    await body({ get roles() { return roles; }, db: realDb, tabs, events, settings, advance, skew: (ms: number) => { now += ms; }, restart: () => (roles = make()) } as Harness);
  } finally {
    roles.close();
    realDb.close();
  }
}

const ok = (result: Rec): Rec => {
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
};
const history = (db: SqliteDatabase) => db.prepare('SELECT session_key, role, event, actor_kind, actor_session_key, approval_id FROM role_registry_history ORDER BY id').all().map((row) => ({ ...(row as Rec) }));
const roleOf = (roles: RoleRegistry, key: string) => {
  const listed = ok(roles.list({}));
  if (listed.lead?.sessionKey === key) return 'lead';
  return (listed.coordinators as Rec[]).some((item) => item.sessionKey === key) ? 'coordinator' : null;
};
const requestReplacement = (h: Harness, caller = 'B', candidate = 'B', reason?: string) => {
  ok(h.roles.register('A', { sessionKey: 'A', role: 'lead' }));
  const asked = h.roles.register(caller, { sessionKey: candidate, role: 'lead', force: true, ...(reason ? { reason } : {}) }) as Rec;
  assert.equal(asked.code, 'USER_APPROVAL_REQUIRED', JSON.stringify(asked));
  return asked;
};

test('FR-MEM-006 AC-1/AC-2/AC-3, DR-MEM-002 AC-1/AC-5: any session registers an open tab; the caller is the registrant', async () => {
  await withRoles(({ roles, db }) => {
    assert.equal((roles.register('B', { sessionKey: 'nope', role: 'lead' }) as Rec).code, 'TARGET_NOT_FOUND');
    assert.equal((roles.register('B', { sessionKey: 'A', role: 'boss' } as never) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.register('B', { sessionKey: 'A', role: 'lead', reason: 'r'.repeat(501) }) as Rec).code, 'VALIDATION_ERROR');
    const registered = ok(roles.register('B', { sessionKey: 'A', role: 'lead', registeredBy: 'X' } as never));
    assert.equal(registered.role.sessionKey, 'A');
    assert.equal(registered.role.role, 'lead');
    assert.equal(registered.role.registeredBy.sessionKey, 'B');
    assert.equal(registered.role.registeredAt, '2026-11-30T00:00:00.000Z');
    assert.deepEqual(history(db), [{ session_key: 'A', role: 'lead', event: 'registered', actor_kind: 'session', actor_session_key: 'B', approval_id: null }]);
    ok(roles.register('C', { sessionKey: 'C', role: 'coordinator' }));
  });
});

test('FR-MEM-006 AC-4/AC-8: a second lead is ROLE_TAKEN unless forced; force with no lead is a plain registration', async () => {
  await withRoles(({ roles }) => {
    ok(roles.register('A', { sessionKey: 'A', role: 'lead', force: true }));
    const taken = roles.register('B', { sessionKey: 'B', role: 'lead' }) as Rec;
    assert.equal(taken.code, 'ROLE_TAKEN');
    assert.deepEqual(taken.currentLead, { sessionKey: 'A', alias: 'Alpha' });
    assert.equal(roleOf(roles, 'B'), null);
  });
});

test('FR-MEM-006 AC-5: the same role again, or the lead as coordinator, is ROLE_ALREADY_ASSIGNED', async () => {
  await withRoles(({ roles }) => {
    ok(roles.register('A', { sessionKey: 'A', role: 'lead' }));
    ok(roles.register('A', { sessionKey: 'B', role: 'coordinator' }));
    assert.equal((roles.register('C', { sessionKey: 'A', role: 'lead' }) as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    assert.equal((roles.register('C', { sessionKey: 'A', role: 'coordinator' }) as Rec).code, 'ROLE_ALREADY_ASSIGNED');
    const again = roles.register('C', { sessionKey: 'B', role: 'coordinator' }) as Rec;
    assert.equal(again.code, 'ROLE_ALREADY_ASSIGNED');
    assert.equal(again.role.role, 'coordinator');
    assert.equal(roleOf(roles, 'A'), 'lead');
  });
});

test('FR-MEM-006 AC-6/AC-7: a coordinator becomes the lead when the seat is empty (converted); coordinators are unlimited', async () => {
  await withRoles(({ roles, db }) => {
    for (const key of ['B', 'C', 'D']) ok(roles.register('A', { sessionKey: key, role: 'coordinator' }));
    ok(roles.register('B', { sessionKey: 'B', role: 'lead' }));
    assert.equal(roleOf(roles, 'B'), 'lead');
    assert.equal((ok(roles.list({})).coordinators as Rec[]).length, 2);
    assert.equal(history(db).at(-1)!.event, 'converted');
  });
});

test('FR-MEM-007 AC-1/AC-2: list shows lead, coordinators, current session ids and tab state with a note', async () => {
  await withRoles(({ roles, tabs }) => {
    ok(roles.register('B', { sessionKey: 'A', role: 'lead' }));
    ok(roles.register('B', { sessionKey: 'C', role: 'coordinator' }));
    let listed = ok(roles.list({}));
    assert.deepEqual(listed.lead, {
      sessionKey: 'A', role: 'lead', alias: 'Alpha', currentSessionId: 'sid-Alpha', workspaceId: 'ws-1', workspaceName: 'Workspace ws-1',
      tabOpen: true, registeredBy: { sessionKey: 'B', alias: 'Beta' }, registeredAt: '2026-11-30T00:00:00.000Z',
    });
    assert.equal(listed.coordinators[0].workspaceId, 'ws-2');
    assert.deepEqual(listed.pendingApprovals, []);
    assert.match(listed.note, /sessionKey/);
    // AC-2: a tab restart changes the session id; the role follows the sessionKey.
    tabs.set('A', tab('Alpha', 'ws-1', 'sid-new'));
    assert.equal(ok(roles.list({})).lead.currentSessionId, 'sid-new');
    // AC-1: a tab that is gone but not swept yet keeps the registration alias.
    tabs.set('A', tab('Renamed'));
    tabs.delete('A');
    listed = ok(roles.list({}));
    assert.equal(listed.lead.tabOpen, false);
    assert.equal(listed.lead.alias, 'Alpha');
    assert.equal(listed.lead.workspaceId, null);
    assert.equal(listed.lead.workspaceName, null);
    assert.equal(listed.lead.currentSessionId, null);
  });
});

test('FR-MEM-008 AC-1~AC-4: coordinators by anyone, the lead only by itself', async () => {
  await withRoles(({ roles, db }) => {
    ok(roles.register('A', { sessionKey: 'A', role: 'lead' }));
    ok(roles.register('A', { sessionKey: 'C', role: 'coordinator' }));
    assert.equal((roles.unregister('B', { sessionKey: 'C', confirm: false }) as Rec).code, 'VALIDATION_ERROR');
    assert.equal((roles.unregister('B', { sessionKey: 'D', confirm: true }) as Rec).code, 'TARGET_NOT_FOUND');
    assert.deepEqual(ok(roles.unregister('B', { sessionKey: 'C', confirm: true })).removed, { sessionKey: 'C', role: 'coordinator' });
    assert.deepEqual(history(db).at(-1), { session_key: 'C', role: 'coordinator', event: 'unregistered', actor_kind: 'session', actor_session_key: 'B', approval_id: null });
    const protectedLead = roles.unregister('B', { sessionKey: 'A', confirm: true }) as Rec;
    assert.equal(protectedLead.code, 'LEAD_PROTECTED');
    assert.match(protectedLead.message, /force/);
    assert.equal(roleOf(roles, 'A'), 'lead');
    ok(roles.unregister('A', { sessionKey: 'A', confirm: true }));
    assert.equal(roleOf(roles, 'A'), null);
  });
});

test('FR-MEM-008 AC-5: unregister-then-register cannot replace the lead without approval', async () => {
  await withRoles(({ roles }) => {
    ok(roles.register('A', { sessionKey: 'A', role: 'lead' }));
    assert.equal((roles.unregister('B', { sessionKey: 'A', confirm: true }) as Rec).code, 'LEAD_PROTECTED');
    assert.equal((roles.register('B', { sessionKey: 'B', role: 'lead' }) as Rec).code, 'ROLE_TAKEN');
    assert.equal(roleOf(roles, 'A'), 'lead');
  });
});

test('FR-MEM-009 AC-1/AC-6, FR-MEM-007 AC-3: force makes a request, leaves the lead, and lists it as pending', async (t) => {
  await withRoles((h) => {
    const asked = requestReplacement(h, 'C', 'B', 'A is stuck');
    assert.equal(asked.approvalId, 'ap-1');
    assert.equal(asked.expiresAt, '2026-11-30T00:01:00.000Z');
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.deepEqual(history(h.db).at(-1), { session_key: 'B', role: 'lead', event: 'replace-requested', actor_kind: 'session', actor_session_key: 'C', approval_id: 'ap-1' });
    const [pending] = ok(h.roles.list({})).pendingApprovals as Rec[];
    assert.equal(pending.approvalId, 'ap-1');
    assert.equal(pending.requestedBy.sessionKey, 'C');
    assert.equal(pending.requestedBy.alias, 'Gamma');
    assert.equal(pending.candidate.sessionKey, 'B');
    assert.equal(pending.currentLead.sessionKey, 'A');
    assert.equal(pending.expiresAt, '2026-11-30T00:01:00.000Z');
    assert.equal(pending.reason, 'A is stuck');
    assert.equal(pending.replacedLead, 'regular');
    // FR-MEM-010 AC-1: open windows hear about it.
    assert.ok(h.events.some((event) => event.type === 'roles:changed' && (event.data.pendingApprovals as Rec[]).length === 1));
  });
});

test('FR-MEM-009 AC-2: approval replaces the lead in one step; the old lead becomes a regular session', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'C', 'B');
    const decided = h.roles.decide('ap-1', 'approve');
    assert.deepEqual(decided, { ok: true, state: 'approved' });
    assert.equal(roleOf(h.roles, 'B'), 'lead');
    assert.equal(roleOf(h.roles, 'A'), null);
    assert.equal(ok(h.roles.list({})).lead.registeredBy.sessionKey, 'C');
    const tail = history(h.db).slice(-3);
    assert.deepEqual(tail.map((row) => row.event), ['replaced', 'registered', 'replace-approved']);
    assert.ok(tail.every((row) => row.approval_id === 'ap-1'));
    // DR-MEM-002 AC-5: the browser decision has no session.
    assert.equal(tail[2].actor_kind, 'user');
    assert.equal(tail[2].actor_session_key, null);
    assert.deepEqual(ok(h.roles.list({ approvalId: 'ap-1' })).approval, { approvalId: 'ap-1', state: 'approved', decidedAt: '2026-11-30T00:00:00.000Z' });
    assert.ok(h.events.some((event) => event.type === 'roles:approval-closed' && event.data.approvalId === 'ap-1' && event.data.state === 'approved'));
  });
});

test('FR-MEM-009 AC-2/AC-6, FR-MEM-011 AC-5: the old lead treatment is the one fixed when the request was made', async () => {
  await withRoles((h) => {
    ok(h.roles.register('B', { sessionKey: 'B', role: 'coordinator' }));
    h.settings.replacedLead = 'coordinator';
    h.settings.approvalTimeoutSeconds = 120;
    requestReplacement(h, 'B', 'B');
    h.settings.replacedLead = 'regular';
    h.settings.approvalTimeoutSeconds = 15;
    h.advance(60_000);
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'pending');
    ok(h.roles.decide('ap-1', 'approve'));
    assert.equal(roleOf(h.roles, 'B'), 'lead');
    assert.equal(roleOf(h.roles, 'A'), 'coordinator');
    assert.ok(history(h.db).some((row) => row.session_key === 'B' && row.event === 'converted'));
  });
});

test('FR-MEM-009 AC-3/AC-4, FR-MEM-010 AC-5: rejection and timeout end the request; nothing changes', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    assert.deepEqual(h.roles.decide('ap-1', 'reject'), { ok: true, state: 'rejected' });
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.equal(history(h.db).at(-1)!.event, 'replace-rejected');
  });
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    h.advance(59_999);
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'pending');
    h.advance(1);
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'expired');
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.deepEqual(history(h.db).at(-1), { session_key: 'B', role: 'lead', event: 'replace-expired', actor_kind: 'system', actor_session_key: null, approval_id: 'ap-1' });
    assert.ok(h.events.some((event) => event.type === 'roles:approval-closed' && event.data.state === 'expired'));
  });
});

test('FR-MEM-010 AC-2: only the first decision counts; a late one is 409 with the final state', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    ok(h.roles.decide('ap-1', 'approve'));
    const late = h.roles.decide('ap-1', 'reject') as Rec;
    assert.equal(late.code, 'APPROVAL_CLOSED');
    assert.equal(late.state, 'approved');
    // Review L-8: HTTP status codes belong to the route, not the registry.
    assert.equal('status' in late, false);
    assert.equal(roleOf(h.roles, 'B'), 'lead');
    const missing = h.roles.decide('ap-404', 'approve') as Rec;
    assert.equal(missing.code, 'TARGET_NOT_FOUND');
    assert.equal('status' in missing, false);
  });
});

test('FR-MEM-009 AC-5, FR-MEM-012 AC-7: a closed candidate tab or a changed lead makes the request stale at once', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    h.tabs.delete('B');
    h.roles.tabsRemoved(['B']);
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'stale');
    assert.ok(h.events.some((event) => event.type === 'roles:approval-closed' && event.data.state === 'stale' && event.data.staleReason === 'candidate-closed'));
  });
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    ok(h.roles.unregister('A', { sessionKey: 'A', confirm: true }));
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'stale');
    assert.ok(h.events.some((event) => event.type === 'roles:approval-closed' && event.data.staleReason === 'lead-changed'));
    assert.equal(roleOf(h.roles, 'B'), null);
  });
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    // The candidate vanished without an event: the approval itself checks before applying.
    h.tabs.delete('B');
    const late = h.roles.decide('ap-1', 'approve') as Rec;
    assert.equal(late.code, 'APPROVAL_CLOSED');
    assert.equal(late.state, 'stale');
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.equal(history(h.db).at(-1)!.event, 'replace-stale');
  });
});

test('FR-MEM-009 AC-7: one open request per session; other sessions queue in order', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    const again = h.roles.register('B', { sessionKey: 'D', role: 'lead', force: true }) as Rec;
    assert.equal(again.code, 'APPROVAL_PENDING');
    assert.equal(again.approvalId, 'ap-1');
    h.advance(1000);
    assert.equal((h.roles.register('C', { sessionKey: 'C', role: 'lead', force: true }) as Rec).code, 'USER_APPROVAL_REQUIRED');
    assert.deepEqual((ok(h.roles.list({})).pendingApprovals as Rec[]).map((item) => item.approvalId), ['ap-1', 'ap-2']);
    // AC-6: each request's time runs from its own creation, queued or not.
    h.advance(59_000);
    assert.deepEqual((ok(h.roles.list({})).pendingApprovals as Rec[]).map((item) => item.approvalId), ['ap-2']);
  });
});

test('FR-MEM-009 AC-10: after a rejected, expired or stale request the session waits 60 s; not after an approval', async () => {
  assert.equal(APPROVAL_COOLDOWN_SECONDS, 60);
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    h.roles.decide('ap-1', 'reject');
    h.advance(20_000);
    const cooling = h.roles.register('B', { sessionKey: 'B', role: 'lead', force: true }) as Rec;
    assert.equal(cooling.code, 'APPROVAL_COOLDOWN');
    assert.equal(cooling.retryAfterSeconds, 40);
    // Another session is not held back.
    assert.equal((h.roles.register('C', { sessionKey: 'C', role: 'lead', force: true }) as Rec).code, 'USER_APPROVAL_REQUIRED');
    h.advance(40_000);
    assert.equal((h.roles.register('B', { sessionKey: 'B', role: 'lead', force: true }) as Rec).code, 'USER_APPROVAL_REQUIRED');
  });
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    ok(h.roles.decide('ap-1', 'approve'));
    ok(h.roles.register('B', { sessionKey: 'D', role: 'coordinator' }));
    ok(h.roles.register('A', { sessionKey: 'A', role: 'coordinator' }));
    assert.equal((h.roles.register('B', { sessionKey: 'D', role: 'lead', force: true }) as Rec).code, 'USER_APPROVAL_REQUIRED');
  });
});

test('FR-MEM-009 AC-9: a restart drops pending requests; asking for one answers expired', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    h.roles.close();
    const restarted = h.restart();
    assert.deepEqual(ok(restarted.list({})).pendingApprovals, []);
    assert.equal(ok(restarted.list({ approvalId: 'ap-1' })).approval.state, 'expired');
    assert.equal(roleOf(restarted, 'A'), 'lead');
    assert.equal((restarted.list({ approvalId: 'nope' }) as Rec).code, 'TARGET_NOT_FOUND');
  });
});

test('FR-MEM-012 AC-1/AC-5/AC-6: closed tabs lose their roles at once; memories are never touched', async () => {
  await withRoles((h) => {
    h.db.exec(`INSERT INTO memory_items (scope, workspace_id, content, content_units, content_hash, author_session_key, author_alias,
      created_at, updated_at, updated_by_session_key) VALUES
      ('global','', 'm1', 2, 'h1', 'A', 'A', 't', 't', 'A'), ('global','', 'm2', 2, 'h2', 'B', 'B', 't', 't', 'B'),
      ('global','', 'm3', 2, 'h3', 'C', 'C', 't', 't', 'C'), ('workspace','ws-1', 'm4', 2, 'h4', 'A', 'A', 't', 't', 'A'),
      ('workspace','ws-1', 'm5', 2, 'h5', 'B', 'B', 't', 't', 'B'), ('workspace','ws-2', 'm6', 2, 'h6', 'C', 'C', 't', 't', 'C')`);
    ok(h.roles.register('A', { sessionKey: 'A', role: 'lead' }));
    ok(h.roles.register('A', { sessionKey: 'B', role: 'coordinator' }));
    ok(h.roles.register('A', { sessionKey: 'C', role: 'coordinator' }));
    h.tabs.delete('A');
    h.tabs.delete('B');
    h.roles.tabsRemoved(['A', 'B']);
    const listed = ok(h.roles.list({}));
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
    ok(h.roles.register('A', { sessionKey: 'B', role: 'coordinator' }));
    ok(h.roles.register('A', { sessionKey: 'C', role: 'coordinator' }));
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
    ok(h.roles.register('A', { sessionKey: 'A', role: 'lead' }));
    h.roles.sweep(undefined);
    h.roles.sweep(undefined);
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    // A stopped or restarted tab is still in the workspace: same sessionKey, other or no session id.
    h.tabs.set('A', tab('Alpha', 'ws-1', null));
    h.roles.sweep(new Set(['A']));
    h.roles.sweep(new Set(['A']));
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    h.roles.close();
    assert.equal(roleOf(h.restart(), 'A'), 'lead');
  });
});

test('SEC-MEM-003: the registry names the lead for the tab-close guard', async () => {
  await withRoles((h) => {
    assert.equal(h.roles.leadSessionKey(), null);
    ok(h.roles.register('A', { sessionKey: 'A', role: 'lead' }));
    assert.equal(h.roles.leadSessionKey(), 'A');
  });
});

test('FR-MEM-014 AC-1/AC-2: every change publishes the whole registry', async () => {
  await withRoles((h) => {
    ok(h.roles.register('A', { sessionKey: 'A', role: 'lead' }));
    let last = h.events.filter((event) => event.type === 'roles:changed').at(-1)!;
    assert.equal((last.data.lead as Rec).sessionKey, 'A');
    ok(h.roles.unregister('A', { sessionKey: 'A', confirm: true }));
    last = h.events.filter((event) => event.type === 'roles:changed').at(-1)!;
    assert.equal(last.data.lead, null);
    const count = h.events.length;
    h.roles.list({});
    assert.equal(h.events.length, count, 'reading publishes nothing');
  });
});

test('FR-MEM-009 AC-2 (review M-2): the approval record is written in the same transaction as the replacement', async () => {
  let failApproved = false;
  const wrap = (db: SqliteDatabase): SqliteDatabase => ({
    exec: (sql: string) => db.exec(sql),
    close: () => db.close(),
    prepare: (sql: string) => {
      const statement = db.prepare(sql);
      return {
        get: (...params: unknown[]) => statement.get(...params),
        all: (...params: unknown[]) => statement.all(...params),
        run: (...params: unknown[]) => {
          if (failApproved && params.includes('replace-approved')) throw new Error('disk full while recording the approval');
          return statement.run(...params);
        },
      };
    },
  });
  await withRoles((h) => {
    requestReplacement(h, 'C', 'B');
    failApproved = true;
    assert.throws(() => h.roles.decide('ap-1', 'approve'), /disk full/);
    failApproved = false;
    // Nothing of the replacement stayed behind without its approval record.
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.equal(roleOf(h.roles, 'B'), null);
    assert.deepEqual(history(h.db).filter((row) => row.approval_id === 'ap-1').map((row) => row.event), ['replace-requested']);
  }, wrap);
});

test('FR-MEM-009 AC-4 (review L-2): a decision that arrives after expiresAt is too late even before the timer fires', async () => {
  await withRoles((h) => {
    requestReplacement(h, 'B', 'B');
    h.skew(60_000);
    const late = h.roles.decide('ap-1', 'approve') as Rec;
    assert.equal(late.code, 'APPROVAL_CLOSED');
    assert.equal(late.state, 'expired');
    assert.equal(roleOf(h.roles, 'A'), 'lead');
    assert.equal(history(h.db).at(-1)!.event, 'replace-expired');
    assert.equal(ok(h.roles.list({ approvalId: 'ap-1' })).approval.state, 'expired');
  });
});
