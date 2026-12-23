// FR-SBOARD-019 and DR-SBOARD-002: who may write a session field, what is kept of it, and what is purged.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openSessionBoardDatabase } from './sessionBoardDatabase.js';
import { checkFieldWrite, SessionMetaStore, type MetaChanges, type MetaWriter } from './sessionMetaStore.js';

const NOW = Date.parse('2026-12-20T00:00:00.000Z');
const DAY_MS = 86_400_000;
const daysAgo = (days: number) => new Date(NOW - days * DAY_MS).toISOString();
const tab = { id: 't-a', sessionKey: 'A', workspaceId: 'w1', lastCwd: '/work' };
const USER: MetaWriter = { source: 'user', sessionKey: null };
const LEAD: MetaWriter = { source: 'supervisor', sessionKey: 'LEAD' };
const SELF: MetaWriter = { source: 'self', sessionKey: 'A' };
const SYSTEM: MetaWriter = { source: 'system', sessionKey: null };

async function withStore(run: (store: SessionMetaStore, db: SqliteDatabase) => void) {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.equal(opened.ok, true);
  const { db } = opened as { db: SqliteDatabase };
  try { run(new SessionMetaStore(db, () => new Date(NOW)), db); } finally { db.close(); }
}

const countOf = (db: SqliteDatabase, table: string) => (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
const outcome = (store: SessionMetaStore, writer: MetaWriter, changes: MetaChanges) => {
  const result = store.write('A', tab, writer, changes);
  return result.ok ? 'ok' : `${result.code}:${result.field}`;
};

test('FR-SBOARD-019 AC-1 a writer ranked below the stored source is refused, an equal or higher one is not', () => {
  assert.equal(checkFieldWrite('goal', 'user', 'supervisor'), 'FIELD_SET_BY_USER');
  assert.equal(checkFieldWrite('agentNote', 'user', 'self'), 'FIELD_SET_BY_USER');
  assert.equal(checkFieldWrite('agentNote', 'supervisor', 'self'), 'FIELD_SET_BY_SUPERVISOR');
  assert.equal(checkFieldWrite('goal', 'supervisor', 'system'), 'FIELD_SET_BY_SUPERVISOR');
  assert.equal(checkFieldWrite('progress', 'self', 'system'), 'FIELD_SET_BY_SELF');
  assert.equal(checkFieldWrite('goal', 'supervisor', 'supervisor'), null);
  assert.equal(checkFieldWrite('goal', 'supervisor', 'user'), null);
  assert.equal(checkFieldWrite('goal', null, 'system'), null);
});

test('FR-SBOARD-019 AC-1 the stored value carries the source of its writer', async () => {
  await withStore((store) => {
    assert.equal(outcome(store, LEAD, { goal: 'first' }), 'ok');
    assert.equal(store.get('A')?.sources.goal, 'supervisor');
    assert.equal(outcome(store, USER, { goal: 'second' }), 'ok');
    assert.equal(store.get('A')?.sources.goal, 'user');
    assert.equal(outcome(store, LEAD, { goal: 'third' }), 'FIELD_SET_BY_USER:goal');
    assert.equal(store.get('A')?.goal, 'second');
  });
});

test('FR-SBOARD-019 AC-2 a session writes its progress, its note and a project nobody else set, never its duty or goal', async () => {
  await withStore((store) => {
    assert.equal(outcome(store, SELF, { duty: 'x' }), 'FIELD_NOT_SELF_WRITABLE:duty');
    assert.equal(outcome(store, SELF, { goal: 'x' }), 'FIELD_NOT_SELF_WRITABLE:goal');
    assert.equal(outcome(store, SELF, { project: 'One' }), 'ok');
    assert.equal(outcome(store, SELF, { project: 'Two' }), 'ok');
    assert.equal(outcome(store, SELF, { progress: { state: 'review', summary: 'ready' }, agentNote: 'n' }), 'ok');
    assert.equal(store.get('A')?.progress?.state, 'review');
    assert.equal(store.get('A')?.agentNote, 'n');
    assert.equal(outcome(store, LEAD, { project: 'Three', duty: 'lead' }), 'ok');
    assert.equal(outcome(store, SELF, { project: 'Four' }), 'FIELD_SET_BY_SUPERVISOR:project');
    assert.equal(outcome(store, SELF, { duty: 'x' }), 'FIELD_NOT_SELF_WRITABLE:duty');
  });
  assert.equal(checkFieldWrite('project', 'system', 'self'), 'FIELD_NOT_SELF_WRITABLE');
});

test('IR-SBOARD-002 AC-2 a session reports over the progress the user set, not over the project, duty and goal', async () => {
  await withStore((store) => {
    outcome(store, USER, { project: 'P', duty: 'd', goal: 'g', progress: { state: 'blocked', summary: 'by hand' } });
    assert.equal(outcome(store, SELF, { progress: { state: 'done', summary: 'by the agent' } }), 'ok');
    assert.equal(`${store.get('A')?.progress?.state} ${store.get('A')?.sources.progress}`, 'done self');
    assert.equal(outcome(store, SELF, { project: 'Q' }), 'FIELD_SET_BY_USER:project');
    assert.equal(outcome(store, LEAD, { duty: 'e' }), 'FIELD_SET_BY_USER:duty');
    assert.equal(outcome(store, LEAD, { goal: 'h' }), 'FIELD_SET_BY_USER:goal');
  });
});

test('FR-SBOARD-019 AC-3 a call with one refused field stores nothing at all', async () => {
  await withStore((store, db) => {
    outcome(store, USER, { goal: 'kept' });
    assert.equal(outcome(store, LEAD, { project: 'New', duty: 'd', goal: 'g' }), 'FIELD_SET_BY_USER:goal');
    assert.equal(store.get('A')?.duty, null);
    assert.equal(countOf(db, 'projects'), 0);
    assert.equal(countOf(db, 'board_history'), 1);
    assert.equal(outcome(store, LEAD, { project: 'New', duty: 'd' }), 'ok');
    assert.equal(countOf(db, 'board_history'), 3);
    assert.equal(outcome(store, USER, { duty: 'fine', goal: 'x'.repeat(501) }), 'INVALID_VALUE:goal');
    assert.equal(store.get('A')?.duty, 'd');
  });
});

test('FR-SBOARD-019 AC-3 a failure while storing rolls the whole call back', async () => {
  await withStore((store, db) => {
    db.exec("CREATE TRIGGER no_goal BEFORE INSERT ON board_history WHEN NEW.field = 'goal' BEGIN SELECT RAISE(ABORT, 'full'); END");
    assert.throws(() => outcome(store, USER, { project: 'New', duty: 'd', goal: 'g' }));
    assert.equal(countOf(db, 'session_meta'), 0);
    assert.equal(countOf(db, 'projects'), 0);
    assert.equal(countOf(db, 'board_history'), 0);
  });
});

test('FR-SBOARD-019 AC-4 one history row per changed value, none for the same value', async () => {
  await withStore((store, db) => {
    outcome(store, LEAD, { project: 'One', duty: 'build', supervisor: 'LEAD' });
    outcome(store, LEAD, { project: 'ONE', duty: 'build', supervisor: 'LEAD' });
    outcome(store, USER, { duty: null });
    outcome(store, SELF, { progress: { state: 'blocked', summary: 'no key' } });
    const rows = db.prepare('SELECT * FROM board_history ORDER BY id').all() as Array<Record<string, unknown>>;
    assert.equal(rows.map((row) => [row.field, row.old_value, row.new_value, row.source, row.actor_session_key].join('|')).join('\n'), [
      'project||One|supervisor|LEAD', 'duty||build|supervisor|LEAD', 'supervisor||LEAD|supervisor|LEAD',
      'duty|build||user|', 'progress||blocked: no key|self|A',
    ].join('\n'));
    assert.equal(rows.every((row) => row.session_key === 'A' && row.at === daysAgo(0)), true);
  });
});

// FR-SBOARD-010 AC-1 keeps the time with the report: choosing the same state again is no report, so the age of its summary stays true.
test('FR-SBOARD-019 AC-9 the same progress again without a summary keeps the reported summary and its reported time', async () => {
  let now = NOW;
  await withStore((_store, db) => {
    const store = new SessionMetaStore(db, () => new Date(now));
    const shown = () => { const { state, summary, reportedAt } = store.get('A')!.progress!; return `${state}|${summary}|${reportedAt}`; };
    outcome(store, SELF, { progress: { state: 'blocked', summary: 'no key' } });
    now += DAY_MS;
    assert.equal(outcome(store, USER, { progress: { state: 'blocked' } }), 'ok');
    assert.equal(shown(), `blocked|no key|${daysAgo(0)}`);
    assert.equal(countOf(db, 'board_history'), 1, 'nothing changed');
    outcome(store, USER, { progress: { state: 'review' } });
    assert.equal(shown(), `review||${daysAgo(-1)}`, 'the summary was about the other state');
    outcome(store, SELF, { progress: { state: 'review', summary: 'look' } });
    now += DAY_MS;
    outcome(store, SELF, { progress: { state: 'review', summary: 'look' } });
    assert.equal(shown(), `review|look|${daysAgo(-2)}`, 'the same report sent again is a new report');
  });
});

test('FR-SBOARD-019 AC-8 a cleared field has no source, so any writer sets it again', async () => {
  await withStore((store) => {
    outcome(store, USER, { project: 'P', duty: 'd', goal: 'g', agentNote: 'n', progress: { state: 'done', summary: 's' } });
    assert.equal(outcome(store, LEAD, { goal: null }), 'FIELD_SET_BY_USER:goal', 'only who may write the field may clear it');
    outcome(store, USER, { project: null, duty: null, goal: null, agentNote: '  ', progress: null });
    assert.equal(Object.values(store.get('A')!.sources).join(), ',,,,,');
    assert.equal(outcome(store, LEAD, { duty: 'd', goal: 'g' }), 'ok');
    assert.equal(outcome(store, SELF, { project: 'Mine', agentNote: 'n', progress: { state: 'review', summary: 's' } }), 'ok');
    assert.equal(store.get('A')?.sources.goal, 'supervisor');
  });
});

test('FR-SBOARD-019 AC-5 DR-SBOARD-002 AC-3 a project is found without case and after NFC, and created when missing', async () => {
  await withStore((store, db) => {
    outcome(store, USER, { project: '  Caf\u00e9 Board ' });
    const first = store.get('A')?.project;
    assert.equal(first?.name, 'Caf\u00e9 Board');
    outcome(store, USER, { project: 'CAFE\u0301 BOARD' });
    assert.equal(store.get('A')?.project?.id, first?.id);
    assert.equal(store.get('A')?.project?.name, 'Caf\u00e9 Board', 'the stored name stays');
    assert.equal(countOf(db, 'projects'), 1);
    assert.equal(outcome(store, USER, { project: '   ' }), 'INVALID_VALUE:project');
    assert.equal(outcome(store, USER, { project: '\u{1F600}'.repeat(80) }), 'ok');
    assert.equal(outcome(store, USER, { project: 'x'.repeat(81) }), 'INVALID_VALUE:project');
    assert.equal(countOf(db, 'projects'), 2);
  });
});

test('FR-SBOARD-018 AC-1 a merge that fails half way changes nothing', async () => {
  await withStore((store, db) => {
    outcome(store, USER, { project: 'One' });
    outcome(store, USER, { project: 'Two' });
    outcome(store, USER, { project: 'One' });
    const [one, two] = store.projects();
    db.prepare('INSERT INTO project_repositories (repository_key, project_id, created_at) VALUES (?, ?, ?)').run('/one', one.id, daysAgo(0));
    db.exec("CREATE TRIGGER no_delete BEFORE DELETE ON projects BEGIN SELECT RAISE(ABORT, 'busy'); END");
    assert.throws(() => store.mergeProjects(one.id, two.id), /busy/);
    assert.equal(`${store.projects().length} ${store.get('A')?.project?.name} ${countOf(db, 'board_history')}`, '2 One 3');
    assert.equal((db.prepare('SELECT project_id AS id FROM project_repositories').get() as { id: number }).id, one.id);
  });
});

test('FR-SBOARD-019 AC-6 a session without a row reads as nothing and gets its row, tied to its tab, at the first write', async () => {
  await withStore((store, db) => {
    assert.equal(store.get('A'), undefined);
    assert.equal(countOf(db, 'session_meta'), 0);
    const missing = store.write('A', undefined, USER, { duty: 'd' });
    assert.equal(missing.ok ? '' : missing.code, 'SESSION_META_NOT_FOUND');
    outcome(store, USER, { duty: 'd' });
    assert.equal(`${store.get('A')?.tabId} ${store.get('A')?.workspaceId}`, 't-a w1');
  });
});

test('DR-SBOARD-002 AC-4 each field keeps its length limit in code points, its value and its source', async () => {
  await withStore((store, db) => {
    const wide = '\u{1F600}';
    assert.equal(outcome(store, USER, { duty: wide.repeat(40), goal: wide.repeat(500), agentNote: wide.repeat(200), userMemo: wide.repeat(2000) }), 'ok');
    assert.equal(outcome(store, USER, { duty: wide.repeat(41) }), 'INVALID_VALUE:duty');
    assert.equal(outcome(store, USER, { duty: '' }), 'INVALID_VALUE:duty');
    assert.equal(outcome(store, USER, { goal: wide.repeat(501) }), 'INVALID_VALUE:goal');
    assert.equal(outcome(store, USER, { agentNote: wide.repeat(201) }), 'INVALID_VALUE:agentNote');
    assert.equal(outcome(store, USER, { userMemo: wide.repeat(2001) }), 'INVALID_VALUE:userMemo');
    assert.equal(outcome(store, USER, { goal: 5 as never }), 'INVALID_VALUE:goal');
    assert.equal(outcome(store, USER, { progress: { state: 'started' as never, summary: 's' } }), 'INVALID_VALUE:progress');
    outcome(store, SYSTEM, { progress: { state: 'done', summary: 'all' } });
    const row = db.prepare('SELECT * FROM session_meta').get() as Record<string, unknown>;
    assert.equal(row.duty_source, 'user');
    assert.equal(row.user_memo_source, 'user');
    assert.equal(row.progress_source, 'system');
    assert.equal(row.progress_summary, 'all');
    assert.equal(row.progress_reported_at, daysAgo(0));
    assert.equal(row.created_at, daysAgo(0));
    assert.equal(row.closed_at, null);
    assert.throws(() => db.exec("INSERT INTO session_meta (session_key, tab_id, created_at, updated_at) VALUES ('A', 't', '', '')"), 'one row per sessionKey');
    assert.throws(() => db.exec("UPDATE session_meta SET goal_source = 'other'"));
  });
});

const addMeta = (db: SqliteDatabase, key: string, closedAt: string | null) => {
  db.prepare('INSERT INTO session_meta (session_key, tab_id, created_at, updated_at, closed_at) VALUES (?, ?, ?, ?, ?)').run(key, `t-${key}`, daysAgo(400), daysAgo(400), closedAt);
  db.prepare("INSERT INTO board_history (session_key, field, source, at) VALUES (?, 'duty', 'user', ?)").run(key, daysAgo(400));
};
const addReport = (db: SqliteDatabase, id: number, recipient: string | null, receivedAt: string, handledAt: string | null, role: string | null = null) => {
  db.prepare(`INSERT INTO session_reports (id, sender_session_key, sender_alias, recipient_session_key, recipient_role, kind, summary, body, body_chars, delivery, received_at, handled_at)
    VALUES (?, 'S', 's', ?, ?, 'message', '', '', 0, 'raw', ?, ?)`).run(id, recipient, role, receivedAt, handledAt);
};
const idsOf = (db: SqliteDatabase, sql: string) => (db.prepare(sql).all() as Array<{ id: unknown }>).map((row) => row.id).join();

test('DR-SBOARD-002 AC-7 closed sessions go after 90 days with their history, open ones never', async () => {
  await withStore((store, db) => {
    addMeta(db, 'open', null);
    addMeta(db, 'recent', daysAgo(89));
    addMeta(db, 'old', daysAgo(91));
    addMeta(db, 'old-but-open', daysAgo(91));
    const link = db.prepare("INSERT INTO session_key_lineage VALUES (?, 'n', 't', 't', 'restore', ?)");
    link.run('new-link', daysAgo(89));
    link.run('old-link', daysAgo(91));
    store.purge(new Set(['open', 'old-but-open']));
    assert.equal(idsOf(db, 'SELECT session_key AS id FROM session_meta ORDER BY session_key'), 'old-but-open,open,recent');
    assert.equal(idsOf(db, 'SELECT session_key AS id FROM board_history ORDER BY session_key'), 'old-but-open,open,recent');
    assert.equal(idsOf(db, 'SELECT old_session_key AS id FROM session_key_lineage'), 'new-link');
  });
});

test('DR-SBOARD-002 AC-7 only the 2,000 last closed sessions stay', async () => {
  await withStore((store, db) => {
    addMeta(db, 'open', null);
    for (let i = 0; i < 2002; i += 1) addMeta(db, `c${i}`, new Date(NOW - DAY_MS + i).toISOString());
    store.purge(new Set(['open']));
    assert.equal(countOf(db, 'session_meta'), 2001);
    assert.equal(countOf(db, 'board_history'), 2001);
    assert.equal(idsOf(db, "SELECT session_key AS id FROM session_meta WHERE session_key IN ('open', 'c0', 'c1', 'c2') ORDER BY session_key"), 'c2,open');
  });
});

test('DR-SBOARD-002 AC-7 reports and typed-input counts go by age, handled reports sooner', async () => {
  await withStore((store, db) => {
    addReport(db, 1, 'A', daysAgo(40), daysAgo(29));
    addReport(db, 2, 'A', daysAgo(40), daysAgo(31));
    addReport(db, 3, 'A', daysAgo(89), null);
    addReport(db, 4, 'A', daysAgo(91), null);
    const count = db.prepare("INSERT INTO lead_input_hourly VALUES (?, 'A', 'S', 'raw', 1, 1, 1)");
    count.run(daysAgo(29));
    count.run(daysAgo(31));
    store.purge(new Set());
    assert.equal(idsOf(db, 'SELECT id FROM session_reports ORDER BY id'), '1,3');
    assert.equal(idsOf(db, 'SELECT hour_start AS id FROM lead_input_hourly'), daysAgo(29));
  });
});

test('DR-SBOARD-002 AC-7 each recipient keeps its 5,000 newest reports', async () => {
  await withStore((store, db) => {
    db.exec('BEGIN');
    for (let i = 1; i <= 5002; i += 1) addReport(db, i, 'A', new Date(NOW - DAY_MS + i).toISOString(), null);
    addReport(db, 6000, 'B', daysAgo(80), null);
    addReport(db, 6001, null, daysAgo(80), null, 'lead');
    db.exec('COMMIT');
    store.purge(new Set());
    assert.equal(countOf(db, 'session_reports'), 5002);
    assert.equal(idsOf(db, 'SELECT id FROM session_reports WHERE id IN (1, 2, 3, 6000, 6001) ORDER BY id'), '3,6000,6001');
  });
});
