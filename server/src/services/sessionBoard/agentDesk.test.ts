// FR-SBOARD-007, FR-SBOARD-010, FR-SBOARD-011: the inbox, progress, mission and board a session sees.
import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDesk, type TestDesk } from './testDesk.js';

const FREE = { includeClosed: false, needsHandOnly: false, limit: 50 };

function report({ agents }: TestDesk, sender: string, recipient: string, prompt: string, role?: 'lead' | 'coordinator'): void {
  const taken = agents.takeMessage({ sender, recipient, role, prompt, raw: prompt, tag: undefined, submit: true });
  assert.equal(taken !== undefined, true);
}

const ids = ({ agents }: TestDesk, caller: string, status: 'unread' | 'unhandled' | 'all' = 'all') => agents.listReports(caller, status, 20).reports.map((item) => item.id).join();

test('FR-SBOARD-007 AC-1 the list is oldest first, without bodies, with the counts of the whole inbox', async () => {
  await withTestDesk((bench) => {
    const { agents, roles } = bench;
    roles.lead = 'LEAD';
    for (const prompt of ['first', 'second', 'third']) report(bench, 'W', 'LEAD', prompt);
    agents.markReports('LEAD', [1], 'handled', null);
    agents.markReports('LEAD', [2], 'read', null);
    const page = agents.listReports('LEAD', 'unhandled', 1);
    assert.equal(JSON.stringify(page), JSON.stringify({
      reports: [{ id: 'R-2', sender: { sessionKey: 'W', alias: 'name-W' }, kind: 'message', state: null, summary: 'second', receivedAt: bench.clock.at, readAt: bench.clock.at, handledAt: null }],
      unreadCount: 1, unhandledCount: 2,
    }));
    assert.equal(`${ids(bench, 'LEAD', 'unread')} ${ids(bench, 'LEAD', 'unhandled')} ${ids(bench, 'LEAD')}`, 'R-3 R-2,R-3 R-1,R-2,R-3');
  });
});

test('FR-SBOARD-007 AC-2 read gives the whole body and sets the read time once', async () => {
  await withTestDesk((bench) => {
    bench.roles.lead = 'LEAD';
    report(bench, 'W', 'LEAD', 'long\n' + 'x'.repeat(2_000));
    const first = bench.agents.readReport('LEAD', 1);
    assert.equal(first?.body, 'long\n' + 'x'.repeat(2_000));
    const at = bench.clock.at;
    bench.clock.at = '2026-12-22T09:00:00.000Z';
    assert.equal(bench.agents.readReport('LEAD', 1)?.readAt, at);
  });
});

test('FR-SBOARD-007 AC-3 mark sets only empty times, keeps the note and answers per id', async () => {
  await withTestDesk((bench) => {
    const { agents, clock, reports } = bench;
    bench.roles.lead = 'LEAD';
    report(bench, 'W', 'LEAD', 'a');
    const at = clock.at;
    assert.equal(agents.markReports('LEAD', [1, 9], 'read', null).map((row) => `${row.id} ${row.result}`).join(), 'R-1 ok,R-9 REPORT_NOT_FOUND');
    clock.at = '2026-12-22T09:00:00.000Z';
    agents.markReports('LEAD', [1], 'handled', 'merged');
    clock.at = '2026-12-22T10:00:00.000Z';
    agents.markReports('LEAD', [1], 'handled', null);
    const [row] = reports();
    assert.equal(`${row.read_at} ${row.handled_at} ${row.handled_note}`, `${at} 2026-12-22T09:00:00.000Z merged`);
  });
});

test('FR-SBOARD-007 AC-4 a session sees its own reports and those of the role it holds now', async () => {
  await withTestDesk((bench) => {
    const { agents, roles } = bench;
    roles.lead = 'LEAD';
    roles.coordinators = ['C1', 'X'];
    report(bench, 'W', 'LEAD', 'to the lead role', 'lead');
    report(bench, 'V', 'LEAD', 'to that session');
    report(bench, 'W', 'C1', 'to the coordinator of w1', 'coordinator');
    assert.equal(`${ids(bench, 'LEAD')}|${ids(bench, 'C1')}|${ids(bench, 'X')}|${ids(bench, 'V')}`, 'R-1,R-2|R-3||');
    roles.lead = 'V';
    roles.coordinators = ['C2', 'X'];
    assert.equal(`${ids(bench, 'LEAD')}|${ids(bench, 'V')}|${ids(bench, 'C2')}|${ids(bench, 'X')}`, 'R-1,R-2|R-1|R-3|');
    assert.equal(agents.readReport('X', 3), undefined);
    assert.equal(agents.markReports('W', [3], 'handled', null)[0].result, 'REPORT_NOT_FOUND');
    assert.equal(bench.reports()[2].handled_at, null);
  });
});

test('FR-SBOARD-010 AC-1 progress is kept on the session with a history row, apart from the agent status', async () => {
  await withTestDesk(async (bench) => {
    bench.tabs.find((tab) => tab.sessionKey === 'W')!.agentStatus = 'busy';
    await bench.agents.setProgress('W', '', { state: 'review', summary: 'look at it', detail: 'details' });
    const row = bench.row("SELECT * FROM session_meta WHERE session_key = 'W'")!;
    assert.equal([row.progress_state, row.progress_summary, row.progress_reported_at, row.progress_source].join('|'), `review|look at it|${bench.clock.at}|self`);
    assert.equal(bench.row("SELECT new_value FROM board_history WHERE field = 'progress'")?.new_value, 'review: look at it');
    assert.equal(bench.tabs.find((tab) => tab.sessionKey === 'W')!.agentStatus, 'busy');
    assert.equal(`${bench.reports()[0].kind} ${bench.reports()[0].state} ${bench.reports()[0].summary} ${bench.reports()[0].body}`, 'progress review look at it look at it\n\ndetails');
  });
});

test('FR-MCP-031 AC-10 the assigned supervisor of a session is told only while its tab is open, and no fallback stands in for it', async () => {
  await withTestDesk(({ agents, roles, tabs }) => {
    roles.lead = 'LEAD';
    roles.coordinators = ['C1'];
    assert.equal(agents.assignedSupervisorOf('W'), null, 'C1 is only the fallback');
    agents.assign('LEAD', 'W', { goal: 'g' });
    assert.equal(agents.assignedSupervisorOf('W'), 'LEAD');
    tabs.splice(tabs.findIndex((tab) => tab.sessionKey === 'LEAD'), 1);
    assert.equal(agents.assignedSupervisorOf('W'), null);
  });
});

test('FR-SBOARD-010 AC-2 the supervisor is the last assigner while open, else the only other coordinator, else the lead, never itself', async () => {
  await withTestDesk((bench) => {
    const { agents, roles, tabs } = bench;
    const supervisorOf = (key: string) => { const { supervisor } = agents.mission(key); return supervisor && `${supervisor.sessionKey} ${supervisor.alias} ${supervisor.via}`; };
    roles.lead = 'LEAD';
    assert.equal(`${supervisorOf('W')}|${supervisorOf('LEAD')}`, 'LEAD name-LEAD lead|null');
    roles.coordinators = ['C1', 'X'];
    assert.equal(`${supervisorOf('W')}|${supervisorOf('C1')}|${supervisorOf('X')}`, 'C1 name-C1 coordinator|LEAD name-LEAD lead|LEAD name-LEAD lead');
    agents.assign('LEAD', 'W', { note: 'only a note' });
    assert.equal(supervisorOf('W'), 'C1 name-C1 coordinator');
    agents.assign('LEAD', 'W', { goal: 'g' });
    assert.equal(supervisorOf('W'), 'LEAD name-LEAD assigned');
    agents.assign('C1', 'W', { duty: 'd' });
    assert.equal(supervisorOf('W'), 'C1 name-C1 assigned');
    tabs.splice(tabs.findIndex((tab) => tab.sessionKey === 'C1'), 1);
    assert.equal(supervisorOf('W'), 'LEAD name-LEAD lead');
  });
});

test('FR-SBOARD-010 AC-3 a report reaches the supervisor, a long one as a notice', async () => {
  await withTestDesk(async (bench) => {
    bench.roles.coordinators = ['C1'];
    const answer = await bench.agents.setProgress('W', '[from: W]', { state: 'done', summary: 'all green', detail: 'x'.repeat(800) });
    assert.equal(JSON.stringify(answer), JSON.stringify({ ok: true, report: { id: 'R-1', delivery: 'notice' }, deliveredTo: { sessionKey: 'C1', alias: 'name-C1', via: 'coordinator' } }));
    assert.equal(bench.typed[0].text.startsWith('[from: W] report R-1 · done · "all green xxx'), true);
    assert.equal(`${bench.reports()[0].recipient_role} ${bench.reports()[0].recipient_workspace_id}`, 'coordinator w1');
  });
});

test('FR-SBOARD-010 AC-4 shared by several coordinators it is stored for the role, only a blocked one goes to the lead', async () => {
  await withTestDesk(async (bench) => {
    const { agents, roles, typed, reports } = bench;
    roles.coordinators = ['C1', 'C2'];
    const shared = await agents.setProgress('W', '', { state: 'blocked', summary: 'stuck' });
    assert.equal(shared.ok && JSON.stringify(shared.deliveredTo), JSON.stringify({ role: 'coordinator', candidates: [{ sessionKey: 'C1', alias: 'name-C1' }, { sessionKey: 'C2', alias: 'name-C2' }] }));
    assert.equal(`${typed.length} ${reports()[0].delivery} ${reports()[0].recipient_session_key} ${reports()[0].recipient_role} ${reports()[0].recipient_workspace_id}`, '0 stored null coordinator w1');
    assert.equal(`${ids(bench, 'C1')} ${ids(bench, 'C2')}`, 'R-1 R-1');
    roles.lead = 'LEAD';
    await agents.setProgress('W', '', { state: 'done', summary: 'ok' });
    assert.equal(typed.length, 0);
    await agents.setProgress('W', '', { state: 'blocked', summary: 'stuck' });
    assert.equal(`${typed[0].to} ${reports()[2].recipient_role}`, 'LEAD lead');
  });
});

test('FR-SBOARD-010 AC-5 with nobody to tell, the report is stored and deliveredTo is null', async () => {
  await withTestDesk(async (bench) => {
    const answer = await bench.agents.setProgress('W', '', { state: 'done', summary: 'ok' });
    assert.equal(JSON.stringify(answer), JSON.stringify({ ok: true, report: { id: 'R-1', delivery: 'stored' }, deliveredTo: null }));
    assert.equal(`${bench.typed.length} ${bench.reports().length}`, '0 1');
  });
});

test('FR-SBOARD-011 AC-1 the mission names the project, the supervisor, progress and unread reports, and never the memo', async () => {
  await withTestDesk(async (bench) => {
    const { agents, desk, roles } = bench;
    assert.equal(JSON.stringify(agents.mission('W')), JSON.stringify({ project: null, duty: null, goal: null, supervisor: null, progress: null, agentNote: null, unreadReports: 0 }));
    roles.lead = 'LEAD';
    roles.coordinators = ['C1', 'C2'];
    desk.write('W', { source: 'user', sessionKey: null }, { project: 'P', duty: 'd', goal: 'g', userMemo: 'private' });
    agents.assign('W', 'W', { note: 'n' });
    await agents.setProgress('W', '', { state: 'review', summary: 's' });
    assert.equal(JSON.stringify(agents.mission('W')), JSON.stringify({
      project: 'P', duty: 'd', goal: 'g', supervisor: null,
      supervisorCandidates: [{ sessionKey: 'C1', alias: 'name-C1' }, { sessionKey: 'C2', alias: 'name-C2' }],
      progress: { state: 'review', summary: 's', reportedAt: bench.clock.at }, agentNote: 'n', unreadReports: 0,
    }));
    assert.equal(agents.mission('C1').unreadReports, 1);
  });
});

test('FR-SBOARD-011 AC-2 assign writes the given fields as the supervisor, or as the session itself, and null clears', async () => {
  await withTestDesk((bench) => {
    const { agents, roles, desk } = bench;
    roles.lead = 'LEAD';
    agents.assign('LEAD', 'W', { project: 'P', duty: 'd', goal: 'g', note: 'n' });
    const meta = desk.get('W')!;
    assert.equal(`${meta.project?.name} ${meta.duty} ${meta.goal} ${meta.agentNote} ${meta.sources.goal} ${meta.supervisorSessionKey}`, 'P d g n supervisor LEAD');
    agents.assign('LEAD', 'W', { duty: null });
    assert.equal(`${desk.get('W')!.duty} ${desk.get('W')!.goal}`, 'null g');
    assert.equal(JSON.stringify(agents.assign('V', 'V', { project: 'Mine' })), '{"ok":true}');
    assert.equal(desk.get('V')!.sources.project, 'self');
    assert.equal(JSON.stringify(agents.assign('V', 'V', { goal: 'x' })), JSON.stringify({ ok: false, code: 'FIELD_NOT_SELF_WRITABLE', field: 'goal' }));
  });
});

test('FR-SBOARD-011 AC-3 only the lead, a coordinator of that workspace and the stored supervisor may assign to another session', async () => {
  await withTestDesk((bench) => {
    const { agents, roles } = bench;
    roles.lead = 'LEAD';
    roles.coordinators = ['C1', 'X'];
    const code = (caller: string, target: string) => { const answer = agents.assign(caller, target, { goal: 'g' }); return answer.ok ? 'ok' : answer.code; };
    assert.equal([code('LEAD', 'X'), code('C1', 'W'), code('X', 'W'), code('V', 'W'), code('LEAD', 'gone')].join(), 'ok,ok,TARGET_OUTSIDE_WORKSPACE,NOT_SUPERVISOR,TARGET_NOT_FOUND');
    agents.setUp('W', 'V', { goal: 'from V' });
    assert.equal(code('V', 'W'), 'ok');
  });
});

test('FR-SBOARD-005 AC-2 a session that only supervises keeps its sessions after a restore', async () => {
  await withTestDesk((bench) => {
    bench.agents.setUp('W', 'V', { goal: 'g' });
    bench.tabs[bench.tabs.findIndex((tab) => tab.sessionKey === 'V')] = { id: 't-new', sessionKey: 'NEW', workspaceId: 'w1' };
    bench.desk.inheritTab('t-V', 't-new');
    assert.equal(bench.desk.get('W')!.supervisorSessionKey, 'NEW');
  });
});

test('FR-SBOARD-011 AC-4 the board of a supervisor holds its open sessions, shared ones marked', async () => {
  await withTestDesk((bench) => {
    const { agents, roles } = bench;
    const board = (caller: string) => { const answer = agents.board(caller, { ...FREE, scope: 'supervised' }); return answer.ok ? answer.sessions.map((row) => row.sessionKey + (row.supervision ? ':' + row.supervision : '')).join() : answer.code; };
    roles.coordinators = ['C1', 'C2'];
    agents.setUp('V', 'C1', { goal: 'g' });
    assert.equal(`${board('C1')}|${board('C2')}|${board('W')}`, 'V,C2,LEAD:shared,W:shared|C1,LEAD:shared,W:shared|');
  });
});

test('FR-SBOARD-011 AC-5 the wider scopes are for the lead, and for a coordinator in its own workspace', async () => {
  await withTestDesk((bench) => {
    const { agents, roles } = bench;
    roles.lead = 'LEAD';
    roles.coordinators = ['C1'];
    const board = (caller: string, scope: 'workspace' | 'all', workspace?: string) => { const answer = agents.board(caller, { ...FREE, scope, workspace }); return answer.ok ? answer.sessions.length : answer.code; };
    assert.equal([board('LEAD', 'all'), board('LEAD', 'workspace', 'Two'), board('LEAD', 'workspace', 'w1'), board('C1', 'workspace'), board('C1', 'workspace', 'One')].join(), '6,1,5,5,5');
    assert.equal([board('C1', 'all'), board('C1', 'workspace', 'w2'), board('W', 'workspace'), board('W', 'workspace', 'nowhere')].join(), Array(4).fill('BOARD_SCOPE_NOT_ALLOWED').join());
    assert.equal(board('LEAD', 'workspace', 'nowhere'), 'TARGET_NOT_FOUND');
  });
});

test('FR-SBOARD-011 AC-6 a row tells what the session does and why it needs a hand', async () => {
  await withTestDesk(async (bench) => {
    const { agents, roles, waiting, clock, tabs, desk } = bench;
    roles.lead = 'LEAD';
    tabs.find((tab) => tab.sessionKey === 'W')!.agentStatus = 'busy';
    agents.assign('LEAD', 'W', { project: 'P', duty: 'd', goal: 'g' });
    await agents.setProgress('W', '', { state: 'blocked', summary: 's' });
    clock.at = '2026-12-22T08:11:30.000Z';
    const rows = (over = {}) => { const answer = agents.board('LEAD', { ...FREE, scope: 'all', ...over }); return answer.ok ? answer.sessions : []; };
    assert.equal(JSON.stringify(rows().find((row) => row.sessionKey === 'W')), JSON.stringify({
      sessionKey: 'W', alias: 'name-W', workspace: 'One', project: 'P', duty: 'd', goal: 'g',
      progress: { state: 'blocked', summary: 's', reportedAt: '2026-12-22T08:10:00.000Z', ageSeconds: 90 },
      agentStatus: 'busy', cwd: '/W', closedAt: null,
      needsHand: { awaitingInput: false, decisionPending: false, limited: false, failed: false, blocked: true, any: true }, limit: null,
    }));
    for (const [sessionKey, state] of [['V', 'waiting_input'], ['C1', 'decision_pending'], ['C2', 'failed']] as const) waiting.push({ sessionKey, state, reason: null, limit: null });
    const needing = rows({ needsHandOnly: true });
    assert.equal(needing.map((row) => row.sessionKey + Object.values(row.needsHand).map(Number).join('')).sort().join(), 'C1010001,C2000101,V100001,W000011');
    assert.equal(rows({ limit: 2 }).length, 2);
    tabs.splice(tabs.findIndex((tab) => tab.sessionKey === 'W'), 1);
    desk.tabsRemoved(['W']);
    assert.equal(rows().some((row) => row.sessionKey === 'W'), false);
    assert.equal(rows({ includeClosed: true }).find((row) => row.sessionKey === 'W')?.closedAt, clock.at);
  });
});

test('FR-SBOARD-011 AC-7 needsHandOnly gives a session stopped at its usage limit, with the notice and the reset time', async () => {
  await withTestDesk(({ agents, roles, waiting }) => {
    roles.lead = 'LEAD';
    const limit = { resetsAt: '2026-12-22T11:00:00.000Z', continues: false };
    waiting.push({ sessionKey: 'W', state: 'limited', reason: "You've hit your session limit", limit });
    const answer = agents.board('LEAD', { ...FREE, scope: 'supervised', needsHandOnly: true });
    const rows = answer.ok ? answer.sessions : [];
    assert.equal(rows.map((row) => `${row.sessionKey} ${row.needsHand.limited} ${row.needsHand.any} ${JSON.stringify(row.limit)}`).join(),
      `W true true ${JSON.stringify({ reason: "You've hit your session limit", ...limit })}`);
  });
});

test('FR-SBOARD-011 AC-7 every state the board of the user lists as waiting needs a hand for agents too', async () => {
  for (const state of ['waiting_input', 'decision_pending', 'limited', 'failed'] as const) {
    await withTestDesk(({ agents, roles, waiting }) => {
      roles.lead = 'LEAD';
      waiting.push({ sessionKey: 'W', state, reason: null, limit: null });
      const answer = agents.board('LEAD', { ...FREE, scope: 'all', needsHandOnly: true });
      assert.equal(answer.ok && answer.sessions.map((row) => row.sessionKey).join(), 'W', state);
    });
  }
});
