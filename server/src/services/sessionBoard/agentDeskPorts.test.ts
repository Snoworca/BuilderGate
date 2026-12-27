// The connections of the agent desk to the role registry, the input gateway and index.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reportDelivery, reportHoldReasons, rolesOf } from './agentDeskPorts.js';

test('FR-SBOARD-010 AC-2 the desk reads every coordinator of a workspace from the registry, and nobody while it is off', () => {
  const roles = rolesOf(() => ({ leadSessionKey: () => 'L', coordinatorsOf: (workspaceId) => (workspaceId === 'w1' ? ['A', 'C'] : ['B']) }));
  assert.equal(`${roles.leadSessionKey()} ${roles.coordinatorsOf('w1').join()}`, 'L A,C');
  const off = rolesOf(() => undefined);
  assert.equal(`${off.leadSessionKey()} ${off.coordinatorsOf('w1').length}`, 'null 0');
});

test('FR-SBOARD-008 AC-3 AC-5 AC-8 a waiting report goes through the input gateway, and its answer is told', async () => {
  const sent: Array<Record<string, any>> = [];
  let answer: Record<string, unknown> = { ok: true, status: 'delivered' };
  const deliver = reportDelivery(async (delivery) => { sent.push(delivery); return answer; });
  assert.equal(await deliver('LEAD', 'text', true), 'typed');
  assert.equal([sent[0].sessionKey, sent[0].source, sent[0].prompt, sent[0].deliveryMode, sent[0].actor.scopes.join()].join('|'), 'LEAD|mcp-message-send|text|submit|mcp:message.paste,mcp:message.submit');
  answer = { ok: true, status: 'held' };
  assert.equal(await deliver('LEAD', 'text', false), 'held');
  assert.equal(sent[1].deliveryMode, 'paste');
  answer = { ok: false, code: 'TARGET_NOT_LIVE' };
  assert.equal(await deliver('LEAD', 'text', true), 'refused');
  answer = { ok: false, code: 'INPUT_REJECTED_REPLAY_PENDING', textWritten: true };
  assert.equal(await deliver('LEAD', 'text', true), 'unentered', 'FR-SBOARD-008 AC-8');
  const broken = reportDelivery(async () => { throw new Error('gone'); });
  assert.equal(await broken('LEAD', 'text', true), 'refused');
});

test('FR-SBOARD-008 AC-7 a busy state only the agent declared holds a report for 5 idle minutes of its screen', () => {
  const now = Date.parse('2026-12-22T08:10:00.000Z');
  const idleFor = (seconds: number) => ({ status: 'idle', lastActiveAt: new Date(now - seconds * 1_000).toISOString() });
  const held = (reasons: string[], screen: Parameters<typeof reportHoldReasons>[1]) => reportHoldReasons(reasons, screen, now).join();
  assert.equal(held(['SESSION_BUSY'], idleFor(300)), '');
  assert.equal(held(['SESSION_BUSY'], idleFor(299)), 'SESSION_BUSY');
  assert.equal(held(['SESSION_BUSY'], { ...idleFor(900), status: 'running' }), 'SESSION_BUSY');
  assert.equal(held(['SESSION_BUSY'], null), 'SESSION_BUSY');
  assert.equal(held(['AWAITING_INPUT', 'SESSION_BUSY'], idleFor(900)), 'AWAITING_INPUT,SESSION_BUSY');
  assert.equal(held(['AWAITING_INPUT'], idleFor(900)), 'AWAITING_INPUT');
});

test('FR-SBOARD-006 FR-SBOARD-008 AC-1 SEC-SBOARD-001 OBS-SBOARD-001 AC-2 index.ts connects the desk to the tools, the terminals and the route', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  for (const line of [
    'roles: rolesOf(() => (memoryFeature?.ok ? memoryFeature.roles : undefined)),',
    'assignedSupervisorOf: (sessionKey) => sessionDesk?.agents.assignedSupervisorOf(sessionKey) ?? null,',
    'holdReasons: (sessionKey) => reportHoldReasons(decisionHoldReasons(readDecisionTerminal(sessionKey, { forReport: true }), false), sessionManager.getSession(mcpCurrentSessionId(sessionKey))),',
    'textNow: (sessionKey, line) => heldSessionLines().textNow(sessionKey, line),',
    'done: (sessionKey, line, outcome) => heldSessionLines().done(sessionKey, line, outcome),',
    'const heldSessionLines = (): HeldLines => sessionDesk?.agents.heldLines ?? sessionGatewayLines;',
    'deliver: reportDelivery(createMcpGatewayDelivery()),',
    'agentForTyping: sessionAgentForTyping,',
    'sessionBoard: openAgentDesk,',
    'setClaudeCompactHook: (on) => usageSources.setClaudeCompactHook(on),',
  ]) assert.equal(index.includes(line), true, line);
  const diagnostics = index.indexOf("app.use('/api/session-meta/diagnostics', authMiddleware, createLeadInputRoutes(openAgentDesk));");
  assert.equal(diagnostics > 0 && diagnostics < index.indexOf("app.use('/api/session-meta', "), true, 'before the route that takes any sessionKey');
});
