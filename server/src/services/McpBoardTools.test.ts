// FR-SBOARD-006..FR-SBOARD-012, SEC-SBOARD-001: the session board over MCP, on a real desk.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpAgentLifecycleService } from './AgentLifecycleService.js';
import { MCP_BOARD_INSTRUCTIONS, MCP_BOARD_TOOL_NAMES } from './McpBoardTools.js';
import { takesServerArgument } from './McpFederation.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import { createMcpToolService } from './McpToolService.js';
import { withTestDesk, type TestDesk } from './sessionBoard/testDesk.js';

type Rec = Record<string, any>;
interface Mcp {
  call(caller: string | undefined, name: string, args?: Rec, actor?: Rec): Promise<Rec>;
  delivered: Rec[];
  audited: Rec[];
  created: string[];
  opened: Rec[];
  tools: Rec[];
  instructions: string;
  /** What the server says now: its board is switched off while a test runs. */
  service: { listTools: () => { tools: Rec[] }; getInstructions: () => string };
  setting: { on: boolean };
  answer: Rec;
}

const SCOPES = [...getDefaultMcpSessionScopes(), 'mcp:message.submit', 'mcp:session.open', 'mcp:terminals.write'];
const WAIT = 'End your turn and wait for it';

async function withMcp(run: (mcp: Mcp, bench: TestDesk) => Promise<void>, { board = true, find }: { board?: boolean; find?: Rec } = {}) {
  await withTestDesk(async (bench) => {
    const mcp = { delivered: [], audited: [], created: [], opened: [], setting: { on: true }, answer: { ok: true, status: 'delivered' } } as unknown as Mcp;
    const { tabs } = bench;
    const open = (key: string) => { mcp.created.push(key); tabs.push({ id: 't-' + key, sessionKey: key, workspaceId: 'w1', name: 'name-' + key }); };
    const service = createMcpToolService({
      listSessions: () => tabs.map((tab) => ({ sessionKey: tab.sessionKey, alias: tab.name, sessionId: 's-' + tab.sessionKey, leaderSessionKey: tab.leaderSessionKey ?? undefined, bindingLifecycle: 'live' })),
      deliverMessage: (delivery: Rec) => { mcp.delivered.push(delivery); return mcp.answer; },
      audit: (event: Rec) => { mcp.audited.push(event); },
      agentLifecycle: { openAgent: async (request: unknown) => { mcp.opened.push(request as Rec); open('NEW'); return { ok: true, sessionKey: 'NEW' }; } },
      workspaceControl: {
        listWorkspaces: () => [{ id: 'w1', name: 'One', sortOrder: 0, activeTabId: null }], listTerminals: () => [],
        createTerminal: async () => { open('TERM'); return { id: 't-TERM', workspaceId: 'w1', sessionId: 's', sessionKey: 'TERM', name: 'term', shellType: 'auto', lifecycleState: 'live', cwd: null }; },
      } as never,
      ...(find ? { findRoleRecipient: () => find as never } : {}),
      ...(board ? { sessionBoard: () => (mcp.setting.on ? bench.agents : 'SESSION_BOARD_DISABLED') } : {}),
    }) as { callTool: (request: unknown) => Promise<Rec>; listTools: () => { tools: Rec[] }; getInstructions: () => string };
    mcp.call = (caller, name, args = {}, actor = {}) => service.callTool({ name: `buildergate.${name}`, arguments: args, actor: { type: 'mcp', sessionKey: caller, scopes: SCOPES, ...actor } });
    mcp.service = service;
    mcp.tools = service.listTools().tools;
    mcp.instructions = service.getInstructions();
    await run(mcp, bench);
  });
}

const reportOf = (answer: Rec) => (answer.report ? `${answer.report.id} ${answer.report.delivery}` : 'none');
const errorOf = (answer: Rec) => `${answer.code} ${Object.keys(answer.fieldErrors ?? {}).join()}`;

test('FR-SBOARD-006 AC-1 AC-5 AC-7 a message to the lead answers with its report, one to a plain session does not', async () => {
  await withMcp(async ({ call, delivered }, { roles, reports }) => {
    roles.lead = 'LEAD';
    const answer = await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hello', deliveryMode: 'submit' });
    assert.equal(`${answer.ok} ${answer.status} ${reportOf(answer)}`, 'true delivered R-1 raw');
    assert.equal(delivered[0].prompt, '[from: name-W · sessionKey W · sessionId s-W] hello');
    assert.equal(reports()[0].body, 'hello');
    assert.equal(reportOf(await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'x'.repeat(801) })), 'R-2 notice');
    assert.equal(delivered[1].prompt.startsWith('[from: name-W · sessionKey W · sessionId s-W] report R-2 · message · "xxx'), true);
    const plain = await call('W', 'message.send', { sessionKey: 'V', prompt: 'hi' });
    assert.equal(`${plain.ok} ${reportOf(plain)}`, 'true none');
  });
});

test('FR-SBOARD-006 AC-1 AC-4 a message by role and a reply to the leader are reports too', async () => {
  await withMcp(async ({ call, delivered }, { roles, reports, tabs }) => {
    roles.lead = 'LEAD';
    const byRole = await call('W', 'message.send', { to: 'lead', prompt: 'hi' });
    assert.equal(`${reportOf(byRole)} ${byRole.recipient.sessionKey} ${reports()[0].recipient_role}`, 'R-1 raw LEAD lead');
    tabs.find((tab) => tab.sessionKey === 'W')!.leaderSessionKey = 'V';
    const reply = await call('W', 'message.reply_to_leader', { prompt: 'y'.repeat(801), includeSender: false });
    assert.equal(`${reportOf(reply)} ${reports()[1].recipient_session_key}`, 'R-2 notice V');
    assert.equal(delivered[1].prompt.startsWith('report R-2 · message · "yyy'), true);
  }, { find: { ok: true, sessionKey: 'LEAD' } });
});

test('FR-SBOARD-006 AC-6 an unresolved role stores nothing and its answer is unchanged', async () => {
  const refusal = { ok: false, code: 'AMBIGUOUS_TARGET', candidates: ['C1', 'C2'] };
  await withMcp(async ({ call, delivered }, { reports }) => {
    assert.equal(JSON.stringify(await call('W', 'message.send', { to: 'coordinator', prompt: 'hi' })), JSON.stringify(refusal));
    assert.equal(`${delivered.length} ${reports().length}`, '0 0');
  }, { find: refusal });
});

test('FR-SBOARD-006 AC-6 without the board, or from a linked server, a message is delivered as before', async () => {
  await withMcp(async ({ call, delivered }, { roles }) => {
    roles.lead = 'LEAD';
    const answer = await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'x'.repeat(801) });
    assert.equal(`${answer.ok} ${reportOf(answer)} ${delivered[0].prompt.endsWith('x'.repeat(801))}`, 'true none true');
  }, { board: false });
  await withMcp(async ({ call }, { roles, reports }) => {
    roles.lead = 'LEAD';
    const relayed = await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hi', peerSender: { sessionKey: 'W', alias: 'remote' } }, { type: 'mcp-peer', peer: 'other' });
    assert.equal(`${relayed.ok} ${reportOf(relayed)} ${reports().length}`, 'true none 0');
  });
});

test('FR-SBOARD-008 AC-1 AC-5 a held or refused message answers held, is not sent again and says so', async () => {
  await withMcp(async (mcp, { roles, busy }) => {
    roles.lead = 'LEAD';
    busy.add('LEAD');
    const held = await mcp.call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'secret words' });
    assert.equal(`${held.ok} ${held.status} ${reportOf(held)} ${mcp.delivered.length}`, 'true held R-1 held 0');
    assert.equal(held.next.includes('do not send it again') && held.next.includes(WAIT), true);
    assert.equal(`${mcp.audited[0].action} ${mcp.audited[0].result}`, 'buildergate.message.send held');
    assert.equal(JSON.stringify(mcp.audited).includes('secret words'), false);
    busy.clear();
    mcp.answer = { ok: false, code: 'INPUT_REJECTED_REPLAY_PENDING' };
    assert.equal(reportOf(await mcp.call('V', 'message.send', { sessionKey: 'LEAD', prompt: 'hi' })), 'R-2 held');
  });
});

test('FR-SBOARD-008 AC-8 a message whose text is typed but whose Enter is refused is not typed again, and the sender hears it', async () => {
  await withMcp(async (mcp, { roles, typed, tick }) => {
    roles.lead = 'LEAD';
    mcp.answer = { ok: false, code: 'INPUT_REJECTED_REPLAY_PENDING', textWritten: true };
    const sent = await mcp.call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hi', deliveryMode: 'submit' });
    assert.equal(`${sent.ok} ${sent.status} ${reportOf(sent)}`, 'true held R-1 held');
    assert.equal(`${sent.next.includes('do not send it again')} ${sent.next.includes('as soon as')}`, 'true false');
    await tick(2_000);
    assert.equal(typed.length, 0);
  });
});

test('FR-SBOARD-007 AC-1 AC-2 AC-3 the inbox lists, reads and marks', async () => {
  await withMcp(async ({ call }, { roles }) => {
    roles.lead = 'LEAD';
    await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hello' });
    const list = await call('LEAD', 'session.inbox', { action: 'list' });
    assert.equal(`${list.ok} ${list.reports[0].id} ${list.reports[0].body} ${list.unreadCount} ${list.unhandledCount}`, 'true R-1 undefined 0 1');
    const read = await call('LEAD', 'session.inbox', { action: 'read', id: 'R-1' });
    assert.equal(`${read.ok} ${read.report.body}`, 'true hello');
    assert.equal((await call('LEAD', 'session.inbox', { action: 'read', id: 'R-9' })).code, 'REPORT_NOT_FOUND');
    const marked = await call('LEAD', 'session.inbox', { action: 'mark', ids: ['R-1', 'R-9'], as: 'handled', note: 'n' });
    assert.equal(`${marked.ok} ${marked.results.map((row: Rec) => row.result).join()}`, 'true ok,REPORT_NOT_FOUND');
    assert.equal(read.report.handledNote, null);
    assert.equal((await call('LEAD', 'session.inbox', { action: 'read', id: 'R-1' })).report.handledNote, 'n');
  });
});

test('FR-SBOARD-007 AC-5 arguments that do not fit the action are refused and nothing changes', async () => {
  await withMcp(async ({ call }, { roles, reports }) => {
    roles.lead = 'LEAD';
    await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hello' });
    const cases: Array<[Rec, string]> = [
      [{}, 'action'], [{ action: 'drop' }, 'action'],
      [{ action: 'list', limit: 0 }, 'limit'], [{ action: 'list', limit: 101 }, 'limit'], [{ action: 'list', status: 'old' }, 'status'], [{ action: 'list', id: 'R-1' }, 'id'],
      [{ action: 'read' }, 'id'], [{ action: 'read', id: 1 }, 'id'], [{ action: 'read', id: 'R-1', limit: 3 }, 'limit'],
      [{ action: 'mark', as: 'handled' }, 'ids'], [{ action: 'mark', ids: [], as: 'handled' }, 'ids'], [{ action: 'mark', ids: Array(51).fill('R-1'), as: 'handled' }, 'ids'],
      [{ action: 'mark', ids: ['R-1', 'x'], as: 'handled' }, 'ids'], [{ action: 'mark', ids: ['R-1'] }, 'as'],
      [{ action: 'mark', ids: ['R-1'], as: 'read', note: 'n' }, 'note'], [{ action: 'mark', ids: ['R-1'], as: 'handled', note: 'x'.repeat(201) }, 'note'],
    ];
    for (const [args, field] of cases) assert.equal(errorOf(await call('LEAD', 'session.inbox', args)), `VALIDATION_ERROR ${field}`, JSON.stringify(args).slice(0, 80));
    assert.equal(reports()[0].handled_at, null);
  });
});

test('FR-SBOARD-009 AC-1 AC-6 the creating session gives the new one its mission as its supervisor', async () => {
  await withMcp(async ({ call }, { desk }) => {
    const mission = { project: ' P ', duty: 'd', goal: 'g' };
    const terminal = await call('V', 'terminal.create', { workspaceId: 'w1', ...mission });
    assert.equal(`${terminal.ok} ${terminal.metaRefused}`, 'true undefined');
    const agent = await call('V', 'session.open_agent', mission);
    assert.equal(agent.ok, true);
    for (const key of ['TERM', 'NEW']) {
      const meta = desk.get(key)!;
      assert.equal([meta.project?.name, meta.duty, meta.goal, meta.sources.goal, meta.supervisorSessionKey].join('|'), 'P|d|g|supervisor|V');
    }
  });
  await withMcp(async ({ call }) => {
    for (const answer of [await call('V', 'terminal.create', { workspaceId: 'w1' }), await call('V', 'session.open_agent', { duty: 'd' })]) {
      assert.equal(answer.next.includes('buildergate.session.assign') && answer.next.includes(answer.sessionKey ?? answer.terminal.sessionKey), true);
    }
  });
});

test('FR-SBOARD-009 AC-2 a wrong mission is refused before any tab opens', async () => {
  await withMcp(async ({ call, created }) => {
    const wrong: Array<[Rec, string]> = [[{ project: 'x'.repeat(81) }, 'project'], [{ duty: ' ' }, 'duty'], [{ duty: 'x'.repeat(41) }, 'duty'], [{ goal: 'x'.repeat(501) }, 'goal'], [{ goal: 5 }, 'goal'], [{ goal: null }, 'goal']];
    for (const [args, field] of wrong) {
      assert.equal(errorOf(await call('V', 'terminal.create', { workspaceId: 'w1', ...args })), `VALIDATION_ERROR ${field}`);
      assert.equal(errorOf(await call('V', 'session.open_agent', args)), `VALIDATION_ERROR ${field}`);
    }
    assert.equal(created.length, 0);
  });
});

test('FR-SBOARD-009 AC-3 a mission that cannot be stored leaves the session open and says why', async () => {
  await withMcp(async ({ call, created }) => {
    const answer = await call(undefined, 'terminal.create', { workspaceId: 'w1', goal: 'g' });
    assert.equal(`${answer.ok} ${answer.metaRefused.code} ${created.join()}`, 'true UNBOUND_ACTOR TERM');
  });
  await withMcp(async ({ call }) => {
    const answer = await call('V', 'session.open_agent', { goal: 'g' });
    assert.equal(`${answer.ok} ${answer.metaRefused.code}`, 'true SESSION_BOARD_UNAVAILABLE');
  }, { board: false });
});

test('FR-SBOARD-009 AC-4 AC-5 the mission line reaches the kickoff of an agent and is never typed into a terminal', async () => {
  await withMcp(async ({ call, opened, delivered }, { typed }) => {
    await call('V', 'session.open_agent', { project: 'P', duty: 'd', goal: 'g' });
    assert.equal(opened[0].missionText, 'Mission from BuilderGate — project: P; duty: d; goal: g. Report with buildergate.session.set_progress when your phase changes.');
    await call('V', 'session.open_agent', { goal: 'only\nthis' });
    assert.equal(opened[1].missionText, 'Mission from BuilderGate — goal: only this. Report with buildergate.session.set_progress when your phase changes.');
    await call('V', 'session.open_agent', {});
    assert.equal(opened[2].missionText, undefined);
    const terminal = await call('V', 'terminal.create', { workspaceId: 'w1', goal: 'g' });
    assert.equal(terminal.next.includes('stored') && terminal.next.includes('not typed'), true);
    assert.equal(delivered.length + typed.length, 0);
  });
});

test('FR-SBOARD-009 AC-4 the kickoff is one input: the prompt, a blank line and the mission, or the mission alone', async () => {
  const kickoffOf = async (kickoffPrompt: string | undefined) => {
    const inputs: Rec[] = [];
    const service = createMcpAgentLifecycleService({
      profiles: { getProfile: () => ({ id: 'p', displayName: 'p', command: 'claude', enabled: true, kickoffPrompt, mcpClientConfigMode: 'manual' }) },
      inputGateway: { submitInput: async (request: unknown) => { inputs.push(request as Rec); return { accepted: true }; } },
      agents: { untilKickoff: async () => 'ready', isOpen: () => true },
    } as never) as { openAgent: (request: unknown) => Promise<Rec> };
    const answer = await service.openAgent({ profileId: 'p', workspaceId: 'w1', missionText: 'MISSION', leaderSessionKey: 'V', actor: { type: 'mcp', sessionKey: 'V', scopes: ['mcp:session.open'] } });
    assert.equal(answer.ok, true, String(answer.code));
    await new Promise((resolve) => setImmediate(resolve)); // it is typed behind the answer
    return inputs.filter((input) => input.source === 'open-agent-kickoff').map((input) => String(input.data).trimEnd()).join('|');
  };
  assert.equal(await kickoffOf('Start.'), 'Start.\n\nMISSION');
  assert.equal(await kickoffOf(undefined), 'MISSION');
});

test('FR-SBOARD-010 AC-1 AC-3 AC-4 AC-5 set_progress reports to the supervisor and says who got it', async () => {
  await withMcp(async ({ call }, { roles, typed }) => {
    const alone = await call('W', 'session.set_progress', { state: 'review', summary: 'look' });
    assert.equal(`${alone.ok} ${reportOf(alone)} ${alone.deliveredTo}`, 'true R-1 stored null');
    roles.coordinators = ['C1', 'C2'];
    const shared = await call('W', 'session.set_progress', { state: 'review', summary: 'look' });
    assert.equal(`${shared.deliveredTo.role} ${typed.length} ${shared.next.includes('buildergate.session.assign')}`, 'coordinator 0 true');
    roles.coordinators = ['C1'];
    const one = await call('W', 'session.set_progress', { state: 'done', summary: ' all green ', detail: 'more' });
    assert.equal(`${one.deliveredTo.sessionKey} ${reportOf(one)}`, 'C1 R-3 raw');
    assert.equal(typed[0].text, '[from: name-W · sessionKey W · sessionId s-W] progress done: all green\n\nmore');
  });
});

test('FR-SBOARD-010 AC-6 a progress report with a wrong summary, state or detail stores nothing', async () => {
  await withMcp(async ({ call }, { reports, row }) => {
    const wrong: Array<[Rec, string]> = [
      [{ state: 'done', summary: '  ' }, 'summary'], [{ state: 'done', summary: 'x'.repeat(201) }, 'summary'], [{ state: 'done' }, 'summary'],
      [{ state: 'busy', summary: 's' }, 'state'], [{ state: 'done', summary: 's', detail: 'x'.repeat(20_001) }, 'detail'],
    ];
    for (const [args, field] of wrong) assert.equal(errorOf(await call('W', 'session.set_progress', args)), `VALIDATION_ERROR ${field}`);
    assert.equal(`${reports().length} ${row("SELECT 1 FROM session_meta WHERE session_key = 'W'")}`, '0 undefined');
  });
});

test('FR-SBOARD-011 AC-1 whoami adds the board and changes nothing else', async () => {
  await withMcp(async ({ call }, { desk, roles }) => {
    roles.lead = 'LEAD';
    desk.write('W', { source: 'user', sessionKey: null }, { project: 'P', goal: 'g', userMemo: 'private' });
    const { board, ...rest } = await call('W', 'session.whoami');
    assert.equal(`${board.project} ${board.goal} ${board.supervisor.alias} ${board.unreadReports}`, 'P g name-LEAD 0');
    assert.equal(JSON.stringify(board).includes('private'), false);
    assert.equal(`${rest.sessionKey} ${rest.alias} ${rest.sessionId}`, 'W name-W s-W');
  });
  await withMcp(async ({ call }) => { assert.equal((await call('W', 'session.whoami')).board, null); }, { board: false });
});

test('FR-SBOARD-011 AC-2 AC-3 SEC-SBOARD-001 AC-5 assign takes text or null and answers the refusals by code', async () => {
  await withMcp(async ({ call }, { roles, desk }) => {
    roles.lead = 'LEAD';
    roles.coordinators = ['X'];
    assert.equal((await call('LEAD', 'session.assign', { sessionKey: 'W', duty: 'd', goal: 'g', note: 'n' })).ok, true);
    assert.equal((await call('LEAD', 'session.assign', { sessionKey: 'W', duty: null })).ok, true);
    assert.equal(`${desk.get('W')!.duty} ${desk.get('W')!.goal} ${desk.get('W')!.agentNote}`, 'null g n');
    assert.equal((await call('V', 'session.assign', { project: 'Mine' })).ok, true);
    assert.equal(desk.get('V')!.project?.name, 'Mine');
    for (const [args, field] of [[{ sessionKey: 'W' }, 'project,duty,goal,note'], [{ goal: 'x'.repeat(501) }, 'goal'], [{ note: 'x'.repeat(201) }, 'note'], [{ duty: '' }, 'duty'], [{ sessionKey: 5, goal: 'g' }, 'sessionKey']] as Array<[Rec, string]>) {
      assert.equal(errorOf(await call('LEAD', 'session.assign', args)), `VALIDATION_ERROR ${field}`);
    }
    desk.write('W', { source: 'user', sessionKey: null }, { goal: 'by the user' });
    const code = async (caller: string, args: Rec) => (await call(caller, 'session.assign', args)).code;
    assert.equal([await code('LEAD', { sessionKey: 'W', goal: 'g' }), await code('W', { goal: 'g' }), await code('W', { note: 'mine' }), await code('X', { sessionKey: 'W', goal: 'g' }), await code('V', { sessionKey: 'W', goal: 'g' }), await code('LEAD', { sessionKey: 'gone', goal: 'g' })].join(),
      'FIELD_SET_BY_USER,FIELD_NOT_SELF_WRITABLE,FIELD_SET_BY_SUPERVISOR,TARGET_OUTSIDE_WORKSPACE,NOT_SUPERVISOR,TARGET_NOT_FOUND');
  });
});

test('FR-SBOARD-011 AC-4 AC-5 AC-6 the board answers the supervised sessions, or a wider scope to who may ask', async () => {
  await withMcp(async ({ call }, { roles }) => {
    roles.lead = 'LEAD';
    assert.equal((await call('LEAD', 'session.board')).sessions.map((row: Rec) => row.sessionKey).join(), 'C1,C2,W,V,X');
    assert.equal((await call('LEAD', 'session.board', { scope: 'workspace', workspace: 'Two' })).sessions.length, 1);
    assert.equal((await call('W', 'session.board', { scope: 'all' })).code, 'BOARD_SCOPE_NOT_ALLOWED');
    for (const [args, field] of [[{ scope: 'mine' }, 'scope'], [{ workspace: 'w1' }, 'workspace'], [{ limit: 201 }, 'limit'], [{ includeClosed: 'yes' }, 'includeClosed'], [{ needsHandOnly: 1 }, 'needsHandOnly']] as Array<[Rec, string]>) {
      assert.equal(errorOf(await call('LEAD', 'session.board', args)), `VALIDATION_ERROR ${field}`);
    }
  });
});

test('SEC-SBOARD-001 AC-1 the four tools are listed with their schemas also while the board is off', async () => {
  assert.equal(MCP_BOARD_TOOL_NAMES.join(), 'buildergate.session.set_progress,buildergate.session.assign,buildergate.session.board,buildergate.session.inbox');
  await withMcp(async ({ call, tools }) => {
    for (const name of MCP_BOARD_TOOL_NAMES) {
      const tool = tools.find((entry) => entry.name === name);
      assert.equal(`${tool?.inputSchema.type} ${tool?.description !== name}`, 'object true', name);
      const answer = await call('W', name.replace('buildergate.', ''), { action: 'list' });
      assert.equal(answer.code, 'SESSION_BOARD_UNAVAILABLE');
    }
  }, { board: false });
});

test('SEC-SBOARD-001 AC-2 AC-4 reading and writing take their own scopes, held by session tokens and never by the fixed key', async () => {
  const session = getDefaultMcpSessionScopes();
  const fixed = getFixedMcpAccessKeyScopes();
  assert.equal(['mcp:board.read', 'mcp:board.write', 'mcp:session.open'].map((scope) => `${session.includes(scope)} ${fixed.includes(scope)}`).join(), 'true false,true false,false false');
  await withMcp(async ({ call }) => {
    const needs: Array<[string, Rec, string]> = [
      ['session.board', {}, 'mcp:board.read'], ['session.inbox', { action: 'list' }, 'mcp:board.read'], ['session.inbox', { action: 'read', id: 'R-1' }, 'mcp:board.read'],
      ['session.inbox', { action: 'mark', ids: ['R-1'], as: 'read' }, 'mcp:board.write'], ['session.assign', { note: 'n' }, 'mcp:board.write'], ['session.set_progress', { state: 'done', summary: 's' }, 'mcp:board.write'],
    ];
    for (const [name, args, scope] of needs) {
      const other = scope === 'mcp:board.read' ? 'mcp:board.write' : 'mcp:board.read';
      assert.equal((await call('W', name, args, { scopes: [other] })).code, 'INVALID_SCOPE', name);
      assert.equal((await call('W', name, args, { scopes: [scope] })).code === 'INVALID_SCOPE', false, name);
    }
  });
});

test('SEC-SBOARD-001 AC-3 a caller without a session and a linked server are refused', async () => {
  await withMcp(async ({ call }) => {
    for (const name of MCP_BOARD_TOOL_NAMES) {
      const tool = name.replace('buildergate.', '');
      assert.equal(takesServerArgument(name), false);
      assert.equal((await call(undefined, tool, { action: 'list' })).code, 'UNBOUND_ACTOR');
      assert.equal((await call('W', tool, { action: 'list' }, { type: 'mcp-peer' })).code, 'INVALID_SCOPE');
    }
  });
});

test('FR-SBOARD-012 AC-1 the instructions say how to give a mission, report, and recover after a compaction', async () => {
  assert.equal([...MCP_BOARD_INSTRUCTIONS].length <= 600, true);
  for (const word of ['project, duty and goal', 'set_progress', 'blocked', 'the reason', 'inbox', 'whoami', 'compact']) assert.equal(MCP_BOARD_INSTRUCTIONS.includes(word), true, word);
  await withMcp(async ({ instructions }) => { assert.equal(instructions.includes(MCP_BOARD_INSTRUCTIONS) && instructions.length <= 4_096, true); });
});

test('FR-SBOARD-012 AC-2 each description says what its tool does for the board', async () => {
  const says: Record<string, string> = {
    'session.set_progress': 'when your phase changes', 'session.assign': 'supervisor', 'session.board': 'needsHand', 'session.inbox': 'whole', 'session.whoami': 'mission',
    'session.open_agent': 'goal', 'terminal.create': 'not typed', 'message.send': 'buildergate.session.inbox', 'message.reply_to_leader': 'buildergate.session.inbox',
  };
  await withMcp(async ({ tools }) => {
    for (const [name, words] of Object.entries(says)) assert.equal(tools.find((tool) => tool.name === `buildergate.${name}`)!.description.includes(words), true, name);
    for (const name of ['session.open_agent', 'terminal.create']) assert.equal(Object.keys(tools.find((tool) => tool.name === `buildergate.${name}`)!.inputSchema.properties).filter((key) => ['project', 'duty', 'goal'].includes(key)).length, 3);
  });
});

test('FR-SBOARD-011 AC-7 the board tool says that a session at its usage limit needs a hand', async () => {
  await withMcp(async ({ tools }) => {
    assert.equal(tools.find((tool) => tool.name === 'buildergate.session.board')!.description.includes('usage limit'), true);
  });
});

test('FR-SBOARD-012 AC-3 a message kept in an inbox recommends set_progress and keeps the wait text', async () => {
  await withMcp(async ({ call }, { roles }) => {
    roles.lead = 'LEAD';
    const kept = await call('W', 'message.send', { sessionKey: 'LEAD', prompt: 'hi', deliveryMode: 'submit' });
    assert.equal(kept.next.includes('buildergate.session.set_progress') && kept.next.includes(WAIT), true);
    const plain = await call('W', 'message.send', { sessionKey: 'V', prompt: 'hi', deliveryMode: 'submit' });
    assert.equal(plain.next.includes('set_progress'), false);
  });
});

test('FR-SBOARD-024 AC-4 switched off, no tool, schema, description or instruction names the board; on again, all are as before', async () => {
  await withMcp(async ({ service, setting }) => {
    const said = () => JSON.stringify([service.listTools().tools, service.getInstructions()]);
    const on = said();
    setting.on = false;
    const { tools } = service.listTools();
    assert.equal(tools.some((tool) => (MCP_BOARD_TOOL_NAMES as readonly string[]).includes(tool.name)), false);
    for (const name of ['buildergate.session.open_agent', 'buildergate.terminal.create']) {
      const fields = Object.keys(tools.find((tool) => tool.name === name)!.inputSchema.properties);
      assert.equal(fields.length > 0 && !fields.some((field) => ['project', 'duty', 'goal'].includes(field)), true, name);
    }
    for (const word of ['set_progress', 'session.assign', 'session.board', 'session.inbox', 'session board', 'inbox', 'your mission', 'project, duty and goal']) assert.equal(said().includes(word), false, word);
    assert.equal(tools.some((tool) => tool.name === 'buildergate.session.whoami'), true);
    setting.on = true;
    assert.equal(said(), on);
  });
});

test('FR-SBOARD-024 AC-4 switched off, the four tools answer SESSION_BOARD_DISABLED and whoami has no board', async () => {
  await withMcp(async ({ call, setting }) => {
    setting.on = false;
    for (const [tool, args] of [['set_progress', { state: 'done', summary: 's' }], ['assign', { goal: 'g' }], ['board', {}], ['inbox', { action: 'list' }]] as Array<[string, Rec]>) {
      assert.equal((await call('W', `session.${tool}`, args)).code, 'SESSION_BOARD_DISABLED', tool);
    }
    const me = await call('W', 'session.whoami');
    assert.equal(`${me.sessionKey} ${me.board}`, 'W null');
  });
});

test('FR-SBOARD-024 AC-4 switched off, a session still opens when a mission is given, and the answer says it was not taken', async () => {
  await withMcp(async ({ call, setting, opened, created }) => {
    setting.on = false;
    for (const [tool, args] of [['session.open_agent', { goal: 'g' }], ['terminal.create', { workspaceId: 'w1', duty: 'x'.repeat(5_000) }]] as Array<[string, Rec]>) {
      const answer = await call('V', tool, args);
      assert.equal(`${answer.ok} ${answer.metaRefused.code}`, 'true SESSION_BOARD_DISABLED', tool);
      assert.equal(answer.next.includes('buildergate.message.send') && !answer.next.includes('session.assign'), true, tool);
    }
    assert.equal(`${created.join()} ${opened[0].missionText}`, 'NEW,TERM undefined', 'the mission line names a tool that is gone');
    const plain = await call('V', 'terminal.create', { workspaceId: 'w1' });
    assert.equal(`${plain.ok} ${plain.metaRefused} ${plain.next}`, 'true undefined undefined');
  });
});

test('FR-SBOARD-024 AC-5 switched off, a long message to the lead and to a leader is typed whole and stored nowhere', async () => {
  await withMcp(async ({ call, setting, delivered }, { roles, tabs, busy, reports }) => {
    roles.lead = 'LEAD';
    busy.add('LEAD');
    tabs.find((tab) => tab.sessionKey === 'W')!.leaderSessionKey = 'LEAD';
    setting.on = false;
    const prompt = 'long '.repeat(400).trim();
    const sent = await call('W', 'message.send', { sessionKey: 'LEAD', prompt, deliveryMode: 'submit' });
    const replied = await call('W', 'message.reply_to_leader', { prompt, deliveryMode: 'submit' });
    assert.equal(`${sent.ok} ${reportOf(sent)} ${replied.ok} ${reportOf(replied)}`, 'true none true none');
    assert.equal(delivered.map((delivery) => delivery.prompt.endsWith(` ${prompt}`)).join(), 'true,true');
    assert.equal(reports().length, 0);
  });
});
