// FR-DEC-007: the target session picker of the decision window, without React. Candidates are ordered same cwd and
// agent kind, same cwd, same workspace, rest; one is preselected only when exactly one meets the first rule.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isDeliveryTargetGone,
  rankDecisionTargets,
} from '../../src/components/decision/decisionTargetModel.ts';
import type { DecisionDeliveryView, DecisionTargetCandidate } from '../../src/components/decision/decisionModel.ts';

const origin = { cwd: '/work/api', agentKind: 'claude', workspaceId: 'w1' };
const candidate = (sessionKey: string, fields: Partial<DecisionTargetCandidate> = {}): DecisionTargetCandidate => ({
  sessionKey, alias: 'alias-' + sessionKey, cwd: null, agentKind: null, workspaceId: null, ...fields,
});

const delivery = (fields: Partial<DecisionDeliveryView> = {}): DecisionDeliveryView => ({
  id: 'DR-0042', state: 'failed', targetSessionKey: 'k-api', enter: false, reason: null, reasons: [], waitingSince: null,
  elapsedMs: null, insertNowEmphasised: false, failure: 'SESSION_GONE', deliveredAt: null, text: 'typed', actions: ['retry', 'choose-session', 'record-only', 'copy-text'],
  ...fields,
});

test('FR-DEC-007 AC-4: candidates are ordered same cwd and agent kind, same cwd, same workspace, then the rest, keeping their order within a rule', () => {
  const ranked = rankDecisionTargets(origin, [
    candidate('rest-1'),
    candidate('ws-1', { workspaceId: 'w1', cwd: '/elsewhere' }),
    candidate('cwd-1', { cwd: '/work/api', agentKind: 'codex' }),
    candidate('both-1', { cwd: '/work/api', agentKind: 'claude', workspaceId: 'w9' }),
    candidate('rest-2', { agentKind: 'claude' }),
    candidate('cwd-2', { cwd: '/work/api' }),
    candidate('ws-2', { workspaceId: 'w1' }),
  ]);
  assert.deepEqual(ranked.targets.map((target) => target.sessionKey), ['both-1', 'cwd-1', 'cwd-2', 'ws-1', 'ws-2', 'rest-1', 'rest-2']);
  assert.deepEqual(ranked.targets.map((target) => target.rule), ['cwd-and-agent', 'cwd', 'cwd', 'workspace', 'workspace', 'rest', 'rest']);
});

test('FR-DEC-007 AC-4: a session is preselected only when exactly one candidate meets the first rule', () => {
  const one = rankDecisionTargets(origin, [candidate('cwd-1', { cwd: '/work/api' }), candidate('both-1', { cwd: '/work/api', agentKind: 'claude' })]);
  assert.equal(one.preselected, 'both-1');
  const two = rankDecisionTargets(origin, [
    candidate('both-1', { cwd: '/work/api', agentKind: 'claude' }),
    candidate('both-2', { cwd: '/work/api', agentKind: 'claude' }),
  ]);
  assert.equal(two.preselected, null, 'two sessions meet the first rule');
  const none = rankDecisionTargets(origin, [candidate('cwd-1', { cwd: '/work/api' }), candidate('ws-1', { workspaceId: 'w1' })]);
  assert.equal(none.preselected, null, 'no session meets the first rule');
});

test('FR-DEC-007 AC-4: an unknown cwd or agent kind never counts as the same, and the session being replaced is not offered', () => {
  const ranked = rankDecisionTargets({ cwd: null, agentKind: null, workspaceId: null }, [candidate('a'), candidate('b', { cwd: '/x', agentKind: 'claude' })]);
  assert.deepEqual(ranked.targets.map((target) => target.rule), ['rest', 'rest']);
  assert.equal(ranked.preselected, null);
  const without = rankDecisionTargets(origin, [candidate('k-api', { cwd: '/work/api', agentKind: 'claude' }), candidate('k-new', { cwd: '/work/api', agentKind: 'claude' })], 'k-api');
  assert.deepEqual(without.targets.map((target) => target.sessionKey), ['k-new']);
  assert.equal(without.preselected, 'k-new');
});

test('FR-DEC-007 AC-4: a trailing path separator does not make two working directories differ', () => {
  const ranked = rankDecisionTargets({ ...origin, cwd: '/work/api/' }, [candidate('a', { cwd: '/work/api', agentKind: 'claude' }), candidate('b', { cwd: 'C:\\work\\api\\' })]);
  assert.deepEqual(ranked.targets.map((target) => target.rule), ['cwd-and-agent', 'rest']);
});

test('FR-DEC-007 AC-7: the session that recovery put in place of the gone requester is preselected', () => {
  const ranked = rankDecisionTargets(origin, [
    candidate('k-other', { cwd: '/work/web', agentKind: 'claude', workspaceId: 'w1' }),
    candidate('k-recovered', { cwd: '/work/api', agentKind: 'claude', workspaceId: 'w1' }),
  ], 'k-api');
  assert.equal(ranked.preselected, 'k-recovered');
  assert.equal(ranked.targets[0]?.sessionKey, 'k-recovered');
});

test('FR-DEC-007 AC-4: the target is gone when the delivery failed because its session closed, or the requester it types into is gone', () => {
  assert.equal(isDeliveryTargetGone({ requesterAlive: true, requesterSessionKey: 'k-api' }, delivery()), true);
  assert.equal(isDeliveryTargetGone({ requesterAlive: false, requesterSessionKey: 'k-api' }, delivery({ state: 'waiting', failure: null, reasons: ['AGENT_NOT_FOREGROUND'] })), true);
  assert.equal(isDeliveryTargetGone({ requesterAlive: false, requesterSessionKey: 'k-api' }, delivery({ state: 'waiting', failure: null, targetSessionKey: 'k-new' })), false,
    'the delivery already types into another session');
  assert.equal(isDeliveryTargetGone({ requesterAlive: true, requesterSessionKey: 'k-api' }, delivery({ failure: 'PASTE_NOT_ACCEPTED' })), false);
});
