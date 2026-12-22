// FR-SBOARD-010: which MCP calls count as one session giving work to another.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpToolService } from '../McpToolService.js';
import type { Handoff } from './handoffLog.js';

type Rec = Record<string, any>;
const SCOPES = ['mcp:message.paste', 'mcp:message.submit', 'mcp:sessions.list', 'mcp:terminals.write', 'mcp:session.open'];
const SESSIONS = [
  { sessionKey: 'L', sessionId: 's-l', alias: 'lead', workspaceId: 'w1', bindingLifecycle: 'live' },
  { sessionKey: 'S', sessionId: 's-s', alias: 'worker', workspaceId: 'w1', bindingLifecycle: 'live' },
];
const terminal = (sessionKey: string, name: string) => ({ id: `t-${sessionKey}`, workspaceId: 'w1', sessionId: `s-${sessionKey}`, sessionKey, name, shellType: 'auto', lifecycleState: 'active', cwd: null });

function harness(over: { delivery?: Rec; opened?: Rec; handedOver?: (handoff: Handoff) => void } = {}) {
  const handed: Handoff[] = [];
  const service = createMcpToolService({
    listSessions: () => SESSIONS,
    deliverMessage: () => over.delivery ?? { ok: true, status: 'delivered' },
    handedOver: over.handedOver ?? ((handoff: Handoff) => { handed.push(handoff); }),
    agentLifecycle: { openAgent: () => over.opened ?? { ok: true, sessionKey: 'N' } },
    findRoleRecipient: () => ({ ok: true, sessionKey: 'L' }),
    workspaceControl: {
      listWorkspaces: () => [{ id: 'w1', name: 'One', sortOrder: 0, activeTabId: null }],
      listTerminals: () => [terminal('L', 'Lead tab')],
      createTerminal: async () => terminal('N', 'New'),
    },
  } as never) as { callTool: (request: unknown) => Promise<Rec> };
  const call = (name: string, args: Rec, actor: Rec = { type: 'mcp', sessionKey: 'L', scopes: SCOPES }) => service.callTool({ name: `buildergate.${name}`, arguments: args, actor });
  return { handed, call };
}

test('FR-SBOARD-010 AC-1 a tab a session opened is handed over by it, whichever tool opened it', async () => {
  const { handed, call } = harness();
  assert.equal((await call('terminal.create', { workspaceId: 'w1' })).ok, true);
  assert.equal((await call('session.open_agent', { profileId: 'p' })).ok, true);
  assert.deepEqual(handed, [
    { from: { key: 'L', name: 'Lead tab' }, to: 'N', via: 'tab' },
    { from: { key: 'L', name: 'L' }, to: 'N', via: 'tab' },
  ]);
  const failed = harness({ opened: { ok: false, code: 'AGENT_PROFILE_NOT_FOUND', sessionKey: 'N' } });
  await failed.call('session.open_agent', {});
  assert.deepEqual(failed.handed, []);
});

test('FR-SBOARD-010 AC-2 a message that arrived or is held is recorded, one that failed is not', async () => {
  const { handed, call } = harness();
  assert.equal((await call('message.send', { sessionKey: 'S', prompt: 'do it' })).ok, true);
  assert.equal((await call('message.send', { to: 'lead', prompt: 'done' }, { type: 'mcp', sessionKey: 'S', scopes: SCOPES })).ok, true);
  assert.equal((await call('message.send', { sessionKey: 'S', prompt: 'do it', fromSessionKey: 'L' }, { type: 'mcp', scopes: SCOPES })).ok, true);
  assert.deepEqual(handed, [
    { from: { key: 'L', name: 'lead' }, to: 'S', via: 'message' },
    { from: { key: 'S', name: 'worker' }, to: 'L', via: 'message' },
    { from: { key: 'L', name: 'lead' }, to: 'S', via: 'message' },
  ]);
  assert.ok(!JSON.stringify(handed).includes('do it'));
  const held = harness({ delivery: { ok: true, accepted: true, status: 'held' } });
  await held.call('message.send', { sessionKey: 'S', prompt: 'x' });
  assert.equal(held.handed.length, 1);
  const failed = harness({ delivery: { ok: false, code: 'TARGET_NOT_LIVE' } });
  assert.equal((await failed.call('message.send', { sessionKey: 'S', prompt: 'x' })).ok, false);
  assert.deepEqual(failed.handed, []);
});

test('FR-SBOARD-010 AC-3 a connection tied to no session opens a tab without a record', async () => {
  const { handed, call } = harness();
  assert.equal((await call('terminal.create', { workspaceId: 'w1' }, { type: 'mcp', scopes: SCOPES })).ok, true);
  assert.equal((await call('session.open_agent', { leaderSessionKey: 'L' }, { type: 'mcp', scopes: SCOPES })).ok, true);
  assert.deepEqual(handed, []);
});

test('FR-SBOARD-010 AC-2 a message from a linked server is not recorded: what went the other way is not known here', async () => {
  const { handed, call } = harness();
  const relayed = await call('message.send', { sessionKey: 'S', prompt: 'the answer', peerSender: { alias: 'bob', sessionKey: 'B' } }, { type: 'mcp-peer', peer: 'office', scopes: SCOPES });
  assert.equal(relayed.ok, true, JSON.stringify(relayed));
  assert.deepEqual(handed, []);
});
