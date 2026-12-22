// IR-DEC-001 AC-5: the decision feature tells every screen through decisions:changed, with the id and the pending count,
// when a request is superseded, marked as applied (FR-DEC-025 ack) or revised (FR-DEC-026). The other causes are pinned
// in decisionFeature.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DECISIONS_CHANGED_EVENT, startDecisionFeature, type DecisionFeature } from './decisionFeature.js';

const body = (title: string) => JSON.stringify({ title, items: [{ title: 'Which?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] });
const requester = { sessionKey: 'A', alias: 'Alpha', tabId: 't-a', agentKind: 'claude', workspaceId: 'w1', workspaceName: 'One', cwd: '/w' };

function fakeWorkspaces() {
  const state = { tabs: [{ sessionKey: 'A' }, { sessionKey: 'B' }] };
  return { getState: () => state as never, onTabsRemoved: () => undefined };
}

async function withFeature(run: (ready: Extract<DecisionFeature, { ok: true }>, seen: (from: number) => string, mark: () => number) => Promise<void>): Promise<void> {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-changed-'));
  const broadcasts: string[] = [];
  const feature = await startDecisionFeature({
    cwd,
    workspaces: fakeWorkspaces(),
    broadcast: (type, data) => { broadcasts.push(JSON.stringify({ type, data })); },
    now: () => new Date('2026-12-02T00:00:00.000Z'),
  });
  assert.equal(feature.ok, true, JSON.stringify(feature));
  const ready = feature as Extract<DecisionFeature, { ok: true }>;
  try {
    await run(ready, (from) => JSON.stringify(broadcasts.slice(from).map((entry) => JSON.parse(entry))), () => broadcasts.length);
  } finally {
    await ready.close();
    rmSync(cwd, { recursive: true, force: true });
  }
}

const changed = (id: string, pending: number) => ({ type: DECISIONS_CHANGED_EVENT, data: { id, pending } });

test('IR-DEC-001 AC-5 a request superseded by its replacement broadcasts decisions:changed with its id and the pending count', async () => {
  await withFeature(async (ready, seen, mark) => {
    const first = ready.service.register({ body: body('Pick one'), requester });
    assert.equal(first.ok, true);
    const firstId = first.ok ? first.decision.id : '';
    const from = mark();
    const second = ready.service.register({ body: body('Pick one, again'), requester, replacesId: firstId });
    assert.equal(second.ok, true);
    const secondId = second.ok ? second.decision.id : '';
    const events = JSON.parse(seen(from)) as Array<{ type: string; data: Record<string, unknown> }>;
    const superseded = events.filter((event) => event.data.id === firstId);
    assert.equal(JSON.stringify(superseded), JSON.stringify([changed(firstId, 1)]), 'the superseded request is announced once, with the pending count after the change');
    assert.equal(JSON.stringify(events.map((event) => [event.type, event.data.id])), JSON.stringify([[DECISIONS_CHANGED_EVENT, secondId], [DECISIONS_CHANGED_EVENT, firstId]]), 'the replacement is announced, then the request it superseded');
    assert.equal(ready.service.get(firstId).ok && (ready.service.get(firstId) as { ok: true; decision: { status: string } }).decision.status, 'superseded');
  });
});

test('IR-DEC-001 AC-5 an ack (FR-DEC-025) broadcasts decisions:changed with the id and the pending count, and a refused ack broadcasts nothing', async () => {
  await withFeature(async (ready, seen, mark) => {
    const registered = ready.service.register({ body: body('Pick one'), requester });
    const id = registered.ok ? registered.decision.id : '';
    let from = mark();
    const early = ready.service.ack(id, { note: 'done' }, { sessionKey: 'A' });
    assert.equal(early.ok ? 'ok' : early.code, 'DECISION_STATE_CONFLICT');
    assert.equal(seen(from), '[]', 'an ack the state refuses tells no screen');
    assert.equal(ready.service.submit(id, { requestVersion: 1, answers: [{ itemNo: 1, selectedOptionKeys: ['a'] }] }).ok, true);
    await ready.service.deliveriesSettled();
    from = mark();
    const refused = ready.service.ack(id, { note: 'done' }, { sessionKey: 'B' });
    assert.equal(refused.ok, false);
    assert.equal(seen(from), '[]', 'a refused ack tells no screen');
    from = mark();
    const acked = ready.service.ack(id, { note: 'Applied' }, { sessionKey: 'A' });
    assert.equal(acked.ok, true, JSON.stringify(acked).slice(0, 300));
    assert.equal(seen(from), JSON.stringify([changed(id, 0)]));
  });
});

test('IR-DEC-001 AC-5 a revise (FR-DEC-026) broadcasts decisions:changed with the id and the pending count, and a refused revise broadcasts nothing', async () => {
  await withFeature(async (ready, seen, mark) => {
    const registered = ready.service.register({ body: body('Pick one'), requester });
    const id = registered.ok ? registered.decision.id : '';
    const operations = [{ op: 'addOptions', item: 1, options: [{ key: 'c', label: 'C' }] }];
    let from = mark();
    const refused = ready.service.revise(id, { reason: 'C is possible too', operations }, { sessionKey: 'B' });
    assert.equal(refused.ok, false);
    assert.equal(seen(from), '[]', 'a refused revise tells no screen');
    from = mark();
    const revised = ready.service.revise(id, { reason: 'C is possible too', operations }, { sessionKey: 'A' });
    assert.equal(revised.ok, true, JSON.stringify(revised).slice(0, 300));
    assert.equal(seen(from), JSON.stringify([changed(id, 1)]));
  });
});
