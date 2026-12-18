// FR-MEM-019 AC-9: at start the decision feature hands its search index the count of decision_search_parts the worker
// would analyze again, so the shared search worker starts at boot when either corpus has items to re-analyze.
// decisions.db is real; the search index is a stand-in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { decisionDataPaths, openDecisionDatabase } from './decisionDatabase.js';
import { startDecisionFeature, type DecisionFeature } from './decisionFeature.js';
import type { DecisionIndexAnswer, DecisionSearchIndex } from './decisionSearch.js';

const body = JSON.stringify({ title: 'Pick a deploy plan', background: 'Rolling or blue green', items: [{ title: 'Which?', type: 'single', options: [{ key: 'a', label: 'A' }, { key: 'b', label: 'B' }] }] });
const requester = { sessionKey: 'A', alias: 'Alpha', tabId: 't-a', agentKind: 'claude', workspaceId: 'w1', workspaceName: 'One', cwd: '/w' };
const workspaces = { getState: () => ({ tabs: [{ sessionKey: 'A' }] }) as never, onTabsRemoved: () => undefined };

class BootRecordingIndex implements DecisionSearchIndex {
  boots: Array<(analyzerId: string) => number> = [];
  changed(): void {}
  removed(): void {}
  async search(): Promise<DecisionIndexAnswer> { return { mode: 'substring' }; }
  async locate(): Promise<null> { return null; }
  boot(countStale: (analyzerId: string) => number): void { this.boots.push(countStale); }
  close(): void {}
}

async function start(cwd: string) {
  const index = new BootRecordingIndex();
  const feature = await startDecisionFeature({ cwd, workspaces, broadcast: () => undefined, now: () => new Date('2026-12-18T00:00:00.000Z'), searchIndex: () => index });
  assert.equal(feature.ok, true);
  return { index, feature: feature as Extract<DecisionFeature, { ok: true }> };
}

async function withDb<T>(cwd: string, run: (db: Awaited<ReturnType<typeof openDecisionDatabase>> & { ok: true }) => T): Promise<T> {
  const opened = await openDecisionDatabase(decisionDataPaths(cwd).database);
  assert.equal(opened.ok, true);
  const ok = opened as Awaited<ReturnType<typeof openDecisionDatabase>> & { ok: true };
  try {
    return run(ok);
  } finally {
    ok.db.close();
  }
}

test('FR-MEM-019 AC-9: the decision feature boots its search index once with the count of parts the given analyzer has not analyzed', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-search-boot-'));
  try {
    const first = await start(cwd);
    assert.equal(first.index.boots.length, 1, 'booted once at start');
    assert.equal(first.index.boots[0]('kiwi-1'), 0, 'an empty store has nothing to re-analyze');
    first.feature.service.register({ body, requester });
    await first.feature.close();

    const parts = await withDb(cwd, ({ db }) => Number((db.prepare('SELECT count(*) AS n FROM decision_search_parts').get() as { n: number }).n));
    assert.equal(parts > 1, true, 'the request was split into parts');
    const second = await start(cwd);
    assert.equal(second.index.boots[0]('kiwi-1'), parts, 'parts never analyzed (NULL terms) count');
    await second.feature.close();

    await withDb(cwd, ({ db }) => {
      db.prepare("UPDATE decision_search_parts SET search_terms = 'deploy plan', search_analyzer = 'kiwi-1'").run();
      db.prepare("UPDATE decision_search_parts SET search_analyzer = 'basic-1' WHERE id = (SELECT min(id) FROM decision_search_parts)").run();
    });
    const third = await start(cwd);
    const counted = { sameAnalyzer: third.index.boots[0]('kiwi-1'), otherAnalyzer: third.index.boots[0]('basic-1') };
    assert.equal(JSON.stringify(counted), JSON.stringify({ sameAnalyzer: 1, otherAnalyzer: parts - 1 }), 'a part made by another analyzer counts; one made by the given analyzer does not');
    await third.feature.close();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('FR-MEM-019 AC-9: a request stored without parts, as in a file upgraded from version 6, is split before the boot count', async () => {
  const cwd = mkdtempSync(path.join(os.tmpdir(), 'bg-decision-search-boot-'));
  try {
    const first = await start(cwd);
    first.feature.service.register({ body, requester });
    await first.feature.close();
    await withDb(cwd, ({ db }) => { db.prepare('DELETE FROM decision_search_parts').run(); });
    const second = await start(cwd);
    assert.equal(second.index.boots[0]('kiwi-1') > 1, true, 'the parts written at start are counted at boot');
    await second.feature.close();
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
