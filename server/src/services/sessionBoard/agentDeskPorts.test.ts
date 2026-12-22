// The connections of the agent desk to the role registry, the input gateway and index.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { RoleItem, RoleSnapshot } from '../roles/RoleRegistry.js';
import { reportDelivery, rolesOf } from './agentDeskPorts.js';

const holder = (sessionKey: string, workspaceId: string) => ({ sessionKey, workspaceId }) as RoleItem;

test('FR-SBOARD-010 AC-2 the desk reads every coordinator of a workspace from the registry, and nobody while it is off', () => {
  const snapshot: RoleSnapshot = { lead: holder('L', 'w1'), coordinators: [holder('A', 'w1'), holder('B', 'w2'), holder('C', 'w1')] };
  const roles = rolesOf(() => snapshot);
  assert.equal(`${roles.leadSessionKey()} ${roles.coordinatorsOf('w1').join()}`, 'L A,C');
  const off = rolesOf(() => undefined);
  assert.equal(`${off.leadSessionKey()} ${off.coordinatorsOf('w1').length}`, 'null 0');
});

test('FR-SBOARD-008 AC-3 AC-5 a waiting report goes through the input gateway, and its answer is told', async () => {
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
  const broken = reportDelivery(async () => { throw new Error('gone'); });
  assert.equal(await broken('LEAD', 'text', true), 'refused');
});

test('FR-SBOARD-006 FR-SBOARD-008 AC-1 SEC-SBOARD-001 OBS-SBOARD-001 AC-2 index.ts connects the desk to the tools, the terminals and the route', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  for (const line of [
    'roles: rolesOf(() => (memoryFeature?.ok ? memoryFeature.roles.snapshot() : undefined)),',
    'holdReasons: (sessionKey) => decisionHoldReasons(readDecisionTerminal(sessionKey), false),',
    'deliver: reportDelivery(createMcpGatewayDelivery()),',
    'sessionBoard: sessionDesk?.agents,',
    'setClaudeCompactHook: (on) => usageSources.setClaudeCompactHook(on),',
  ]) assert.equal(index.includes(line), true, line);
  const diagnostics = index.indexOf("app.use('/api/session-meta/diagnostics', authMiddleware, createLeadInputRoutes(sessionDesk?.agents));");
  assert.equal(diagnostics > 0 && diagnostics < index.indexOf("app.use('/api/session-meta', "), true, 'before the route that takes any sessionKey');
});
