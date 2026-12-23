// FR-SBOARD-005: the session fields through close, restore and a new sessionKey; and what the desk tells browsers.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import { openSessionBoardDatabase } from './sessionBoardDatabase.js';
import { createSessionDesk, type SessionDesk } from './sessionDesk.js';
import type { DeskTab, MetaChanges, MetaWriter } from './sessionMetaStore.js';
import { QUIET_PORTS } from './testDesk.js';

const AT = '2026-12-20T00:00:00.000Z';
const USER: MetaWriter = { source: 'user', sessionKey: null };
const LEAD: MetaWriter = { source: 'supervisor', sessionKey: 'LEAD' };
const SELF: MetaWriter = { source: 'self', sessionKey: 'A' };

interface Bench {
  desk: SessionDesk;
  db: SqliteDatabase;
  tabs: DeskTab[];
  sent: Array<{ type: string; data: Record<string, any> }>;
  tick(ms: number): void;
  write(key: string, writer: MetaWriter, changes: MetaChanges): void;
  row(key: string): Record<string, unknown> | undefined;
}

async function withDesk(run: (bench: Bench) => void) {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.equal(opened.ok, true);
  const { db } = opened as { db: SqliteDatabase };
  const ticks = new Map<number, () => void>();
  const sent: Bench['sent'] = [];
  const tabs: DeskTab[] = [{ id: 't-a', sessionKey: 'A', workspaceId: 'w1', lastCwd: '/a' }];
  const desk = createSessionDesk({
    db, tabs: () => tabs, waiting: () => [], ports: QUIET_PORTS, now: () => new Date(AT),
    broadcast: (type, data) => { sent.push({ type, data }); },
    scheduler: { every: (ms, tick) => { ticks.set(ms, tick); return { stop: () => { ticks.delete(ms); } }; } },
  });
  try {
    run({
      desk, db, tabs, sent,
      tick: (ms) => ticks.get(ms)!(),
      write: (key, writer, changes) => { assert.equal(desk.write(key, writer, changes).ok, true); },
      row: (key) => db.prepare('SELECT * FROM session_meta WHERE session_key = ?').get(key) as Record<string, unknown> | undefined,
    });
  } finally {
    desk.stop();
    db.close();
  }
}

const lineageOf = (db: SqliteDatabase) => (db.prepare('SELECT * FROM session_key_lineage').all() as Array<Record<string, unknown>>)
  .map((row) => [row.old_session_key, row.new_session_key, row.old_tab_id, row.new_tab_id, row.reason, row.at].join('|')).join('\n');

test('FR-SBOARD-005 AC-1 a closed tab leaves its row with the closed time and the folder it was in last', async () => {
  await withDesk(({ desk, tabs, write, row }) => {
    write('A', USER, { goal: 'g' });
    // The workspace service changes the tab in place and takes it off the list before it tells.
    tabs[0].lastCwd = '/a/deeper';
    tabs.length = 0;
    desk.tabsRemoved(['A', 'never-written']);
    assert.equal(row('A')?.closed_at, AT);
    assert.equal(row('A')?.last_cwd, '/a/deeper');
    assert.equal(row('A')?.goal, 'g');
    assert.equal(row('never-written'), undefined);
  });
});

test('FR-SBOARD-005 AC-2 a restore into a new tab hands over every field with its source, the reports and the supervisor links', async () => {
  await withDesk(({ desk, db, tabs, write, row }) => {
    tabs.push({ id: 't-b', sessionKey: 'B', workspaceId: 'w1' });
    write('A', USER, { project: 'P', userMemo: 'memo' });
    write('A', LEAD, { duty: 'd', goal: 'g', supervisor: 'LEAD' });
    write('A', SELF, { progress: { state: 'review', summary: 's' }, agentNote: 'n' });
    write('B', LEAD, { duty: 'helper', supervisor: 'A' });
    db.exec(`INSERT INTO session_reports (sender_session_key, sender_alias, recipient_session_key, kind, summary, body, body_chars, delivery, received_at)
      VALUES ('B', 'b', 'A', 'message', '', '', 0, 'raw', '${AT}'), ('B', 'b', 'C', 'message', '', '', 0, 'raw', '${AT}')`);
    tabs[0] = { id: 't-new', sessionKey: 'NEW', workspaceId: 'w2', lastCwd: '/new' };
    desk.inheritTab('t-a', 't-new');
    const copied = row('NEW')!;
    assert.equal([copied.tab_id, copied.workspace_id, copied.duty_label, copied.goal, copied.progress_state, copied.progress_summary, copied.progress_reported_at,
      copied.agent_note, copied.user_memo, copied.supervisor_session_key, copied.closed_at].join('|'), `t-new|w2|d|g|review|s|${AT}|n|memo|LEAD|`);
    assert.equal([copied.project_source, copied.duty_source, copied.goal_source, copied.progress_source, copied.agent_note_source, copied.user_memo_source].join('|'),
      'user|supervisor|supervisor|self|self|user');
    assert.equal(desk.browserGet('NEW')?.project?.name, 'P');
    assert.equal(row('A')?.closed_at, AT);
    assert.equal(lineageOf(db), `A|NEW|t-a|t-new|restore|${AT}`);
    assert.equal(row('B')?.supervisor_session_key, 'NEW');
    const recipients = db.prepare('SELECT recipient_session_key AS k FROM session_reports ORDER BY id').all() as Array<{ k: string }>;
    assert.equal(recipients.map((report) => report.k).join(), 'NEW,C');
  });
});

test('FR-SBOARD-005 AC-2 a tab nobody wrote about hands over nothing', async () => {
  await withDesk(({ desk, db, tabs, row }) => {
    tabs.push({ id: 't-new', sessionKey: 'NEW', workspaceId: 'w1' });
    desk.inheritTab('t-a', 't-new');
    assert.equal(row('NEW'), undefined);
    assert.equal(lineageOf(db), '');
  });
});

test('FR-SBOARD-005 AC-6 while the saved tab is still open it keeps its fields, reports and sessions, and the copy starts empty', async () => {
  await withDesk(({ desk, db, tabs, write, row }) => {
    tabs.push({ id: 't-b', sessionKey: 'B', workspaceId: 'w1' }, { id: 't-new', sessionKey: 'NEW', workspaceId: 'w1' });
    write('A', LEAD, { goal: 'g' });
    write('B', LEAD, { supervisor: 'A' });
    db.exec(`INSERT INTO session_reports (sender_session_key, sender_alias, recipient_session_key, kind, summary, body, body_chars, delivery, received_at)
      VALUES ('B', 'b', 'A', 'message', '', '', 0, 'raw', '${AT}')`);
    desk.inheritTab('t-a', 't-new');
    assert.equal(`${row('A')?.goal} ${row('A')?.closed_at} ${row('NEW') === undefined}`, 'g null true');
    assert.equal(row('B')?.supervisor_session_key, 'A');
    assert.equal((db.prepare('SELECT recipient_session_key AS key FROM session_reports').get() as { key: string }).key, 'A');
    assert.equal(lineageOf(db), '');
  });
});

/** Closes the only tab and opens another one that replaces the saved tab t-a. */
function restoreAgain({ desk, tabs }: Bench, key: string) {
  const [closed] = tabs.splice(0);
  desk.tabsRemoved([closed.sessionKey!]);
  tabs.push({ id: `t-${key}`, sessionKey: key, workspaceId: 'w1' });
  desk.inheritTab('t-a', `t-${key}`);
}

test('FR-SBOARD-005 AC-7 restoring the same save again hands over from the session it became last', async () => {
  await withDesk((bench) => {
    const { db, write, row } = bench;
    write('A', LEAD, { goal: 'first' });
    restoreAgain(bench, 'T2');
    write('T2', LEAD, { goal: 'second' });
    db.exec(`INSERT INTO session_reports (sender_session_key, sender_alias, recipient_session_key, kind, summary, body, body_chars, delivery, received_at)
      VALUES ('B', 'b', 'T2', 'message', '', '', 0, 'raw', '${AT}')`);
    restoreAgain(bench, 'T3');
    assert.equal(row('T3')?.goal, 'second');
    assert.equal((db.prepare('SELECT recipient_session_key AS key FROM session_reports').get() as { key: string }).key, 'T3');
    write('T3', LEAD, { goal: 'third' });
    restoreAgain(bench, 'T4');
    assert.equal(row('T4')?.goal, 'third');
    assert.equal(lineageOf(db).split('\n').map((line) => line.split('|').slice(0, 2).join('>')).join(), 'A>T2,T2>T3,T3>T4');
  });
});

test('FR-SBOARD-005 AC-6 AC-7 while the session a save became is open it keeps everything', async () => {
  await withDesk((bench) => {
    const { desk, tabs, write, row } = bench;
    write('A', LEAD, { goal: 'first' });
    restoreAgain(bench, 'T2');
    tabs.push({ id: 't-T3', sessionKey: 'T3', workspaceId: 'w1' });
    desk.inheritTab('t-a', 't-T3');
    assert.equal(`${row('T2')?.goal} ${row('T2')?.closed_at} ${row('T3') === undefined}`, 'first null true');
  });
});

test('FR-SBOARD-005 AC-7 a lineage that leads back to itself ends', async () => {
  await withDesk((bench) => {
    const { db, write, row } = bench;
    write('A', LEAD, { goal: 'g' });
    db.exec(`INSERT INTO session_key_lineage VALUES ('A', 'gone', 't-a', 't-a', 'rekey', '${AT}'), ('gone', 'A', 't-a', 't-a', 'rekey', '${AT}')`);
    restoreAgain(bench, 'T2');
    assert.equal(row('T2')?.goal, 'g');
  });
});

test('FR-SBOARD-005 AC-4 a tab that carries another sessionKey takes its row and history along', async () => {
  await withDesk(({ db, tabs, tick, write, row }) => {
    tabs.push({ id: 't-b', sessionKey: 'B', workspaceId: 'w1' });
    write('A', LEAD, { goal: 'g' });
    write('B', LEAD, { supervisor: 'A' });
    tabs[0].sessionKey = 'A2';
    tick(60_000);
    assert.equal(row('A'), undefined);
    assert.equal(row('A2')?.goal, 'g');
    assert.equal(row('A2')?.closed_at, null);
    assert.equal(lineageOf(db), `A|A2|t-a|t-a|rekey|${AT}`);
    assert.equal(row('B')?.supervisor_session_key, 'A2');
    assert.equal((db.prepare("SELECT count(*) AS n FROM board_history WHERE session_key = 'A2'").get() as { n: number }).n, 1);
  });
});

test('FR-SBOARD-005 AC-4 a new key that was already written to keeps its own values and takes the rest', async () => {
  await withDesk(({ db, tabs, tick, write, row }) => {
    write('A', LEAD, { goal: 'old goal', duty: 'old duty' });
    tabs[0].sessionKey = 'A2';
    write('A2', LEAD, { goal: 'new goal' });
    tick(60_000);
    assert.equal(`${row('A2')?.goal}|${row('A2')?.duty_label}`, 'new goal|old duty');
    assert.equal(row('A')?.closed_at, AT);
    assert.equal(lineageOf(db), `A|A2|t-a|t-a|rekey|${AT}`);
  });
});

test('FR-SBOARD-005 AC-4 a row whose key and tab are gone is closed at the second check in a row', async () => {
  await withDesk(({ tabs, tick, write, row }) => {
    write('A', USER, { goal: 'g' });
    const [tab] = tabs.splice(0);
    tick(60_000);
    assert.equal(row('A')?.closed_at, null);
    tabs.push(tab);
    tick(60_000);
    tabs.length = 0;
    tick(60_000);
    assert.equal(row('A')?.closed_at, null, 'it was back in between');
    tick(60_000);
    assert.equal(row('A')?.closed_at, AT);
  });
});

test('FR-SBOARD-005 AC-4 a row closed while its tab is open is open again after the next check', async () => {
  await withDesk(({ desk, tick, write, row }) => {
    write('A', USER, { goal: 'g' });
    desk.tabsRemoved(['A']);
    tick(60_000);
    assert.equal(row('A')?.closed_at, null);
  });
});

test('FR-SBOARD-005 AC-5 FR-SBOARD-019 AC-7 the check follows the tab to another workspace and folder', async () => {
  await withDesk(({ desk, tabs, tick, write, row }) => {
    write('A', USER, { goal: 'g' });
    tabs[0].workspaceId = 'w2';
    tabs[0].lastCwd = '/b';
    assert.equal(desk.browserGet('A')?.cwd, '/b', 'an answer shows the folder of the open tab');
    tick(60_000);
    assert.equal(`${row('A')?.workspace_id} ${row('A')?.last_cwd}`, 'w2 /b');
    tabs[0].lastCwd = undefined;
    tick(60_000);
    assert.equal(row('A')?.last_cwd, '/b', 'a tab that reports none takes nothing away');
  });
});

test('DR-SBOARD-002 AC-7 the purge runs every hour', async () => {
  await withDesk(({ db, tick }) => {
    db.exec("INSERT INTO session_key_lineage VALUES ('x', 'y', 't', 't', 'restore', '2020-01-01T00:00:00.000Z')");
    tick(3_600_000);
    assert.equal(lineageOf(db), '');
  });
});

test('IR-SBOARD-001 AC-5 only changed rows are sent, a check without a change sends nothing', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withDesk(({ tabs, sent, tick, write }) => {
    tabs.push({ id: 't-b', sessionKey: 'B', workspaceId: 'w1' });
    write('A', USER, { project: 'P', userMemo: 'memo' });
    write('B', USER, { goal: 'b' });
    tick(60_000);
    t.mock.timers.tick(250);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].type, 'session-meta:changed');
    assert.equal(sent[0].data.sessions.map((row: { sessionKey: string }) => row.sessionKey).join(), 'A,B');
    assert.equal(sent[0].data.sessions[0].userMemo, 'memo');
    assert.equal(sent[0].data.projects[0].name, 'P');
    tick(60_000);
    t.mock.timers.tick(1000);
    assert.equal(sent.length, 1);
    tabs[1].workspaceId = 'w2';
    tick(60_000);
    t.mock.timers.tick(250);
    assert.equal(sent[1].data.sessions.map((row: { sessionKey: string }) => row.sessionKey).join(), 'B');
    assert.equal(sent[1].data.projects.length, 0);
  });
});

test('IR-SBOARD-001 AC-5 a renamed project is sent with the open sessions that show its name', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withDesk(({ desk, sent, write }) => {
    write('A', USER, { project: 'P' });
    t.mock.timers.tick(250);
    desk.updateProject(desk.projects()[0].id, { name: 'Q' });
    t.mock.timers.tick(250);
    assert.equal(`${sent[1].data.projects[0].name} ${sent[1].data.sessions[0].project.name}`, 'Q Q');
  });
});

test('IR-SBOARD-001 AC-5 a session that changes its project is sent with both projects, whose counts changed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withDesk(({ sent, write }) => {
    write('A', USER, { project: 'P' });
    t.mock.timers.tick(250);
    write('A', USER, { project: 'Q', goal: 'g' });
    t.mock.timers.tick(250);
    assert.equal(sent[1].data.projects.map((project: { name: string; openSessions: number }) => project.name + project.openSessions).join(), 'P0,Q1');
    write('A', USER, { project: 'Q', goal: 'h' });
    t.mock.timers.tick(250);
    assert.equal(sent[2].data.projects.length, 0);
  });
});

test('FR-SBOARD-018 AC-1 a merge names the moved sessions and the project that stays', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await withDesk(({ desk, sent, write }) => {
    write('A', USER, { project: 'P' });
    const into = desk.createProject({ name: 'Q' });
    assert.equal(into.ok, true);
    t.mock.timers.tick(250);
    assert.equal(desk.mergeProjects(desk.projects()[0].id, desk.projects()[1].id).ok, true);
    t.mock.timers.tick(250);
    assert.equal(`${sent[1].data.sessions[0].sessionKey} ${sent[1].data.sessions[0].project.name} ${sent[1].data.projects.map((project: { name: string; openSessions: number }) => project.name + project.openSessions).join()}`, 'A Q Q1');
  });
});

test('IR-SBOARD-001 AC-6 what the desk answers for agents carries no trace of the user memo', async () => {
  await withDesk(({ desk, write }) => {
    write('A', USER, { goal: 'g', userMemo: 'private words' });
    const answer = JSON.stringify(desk.get('A'));
    assert.equal(answer.includes('"goal":"g"'), true);
    assert.equal(/private words|memo/i.test(answer), false);
    assert.equal(desk.browserGet('A')?.userMemo, 'private words');
  });
});
