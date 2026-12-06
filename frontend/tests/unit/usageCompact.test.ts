import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { compactUsage } from '../../src/components/UsageLimits/usageLimitsModel.ts';
import type { UsageAccountView, UsageState } from '../../src/components/UsageLimits/usageLimitsTypes.ts';

type UsageView = UsageState['view'];

// FR-USAGE-007 AC-1 AC-2 (#299): one cell per agent -- icon, thin bar, percent.

function account(partial: Partial<UsageAccountView> & { windows: UsageAccountView['windows'] }): UsageAccountView {
  return { accountKey: 'a', unknownAccount: false, label: 'a@x', source: 'local', observedAt: 1000, stale: false, loggedOut: false, ...partial };
}
const win = (kind: 'fiveHour' | 'weekly', usedPercent: number, level: 'plenty' | 'low' | 'critical' = 'plenty', reset = false) =>
  ({ kind, usedPercent, remainingPercent: 100 - usedPercent, level, resetsAt: 5000, reset });

test('FR-USAGE-007 AC-1: each agent shows the window closest to its limit, from the newest logged-in account', () => {
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [
      account({ accountKey: 'old', observedAt: 100, windows: [win('weekly', 90, 'critical')] }),
      account({ accountKey: 'new', observedAt: 900, windows: [win('fiveHour', 12), win('weekly', 44, 'low')] }),
      account({ accountKey: 'gone', observedAt: 999, loggedOut: true, windows: [win('weekly', 99, 'critical')] }),
    ] },
    { agent: 'codex', accounts: [account({ stale: true, windows: [win('fiveHour', 3)] })] },
  ] };
  assert.deepEqual(compactUsage(view), [
    { agent: 'claude', kind: 'weekly', usedPercent: 44, level: 'low', resetsAt: 5000, stale: false },
    { agent: 'codex', kind: 'fiveHour', usedPercent: 3, level: 'plenty', resetsAt: 5000, stale: true },
  ]);
});

test('FR-USAGE-007 AC-1: a window that has reset counts as empty; an agent with nothing known shows an empty cell', () => {
  const view: UsageView = { agents: [
    { agent: 'claude', accounts: [account({ windows: [win('fiveHour', 80, 'critical', true), win('weekly', 20)] })] },
    { agent: 'codex', accounts: [account({ windows: [] })] },
  ] };
  assert.deepEqual(compactUsage(view).map((cell) => [cell.agent, cell.kind, cell.usedPercent]), [['claude', 'weekly', 20], ['codex', null, null]]);
});

test('FR-USAGE-007 AC-1: with no readings at all both agents keep their place, Claude first', () => {
  assert.deepEqual(compactUsage({ agents: [] }), [
    { agent: 'claude', kind: null, usedPercent: null, level: 'plenty', resetsAt: null, stale: false },
    { agent: 'codex', kind: null, usedPercent: null, level: 'plenty', resetsAt: null, stale: false },
  ]);
});

const panel = () => readFileSync(new URL('../../src/components/UsageLimits/UsageLimitsPanel.tsx', import.meta.url), 'utf8');

test('FR-USAGE-005 AC-4: the panel reloads when the tab comes back and ticks its clock', () => {
  const source = panel();
  assert.match(source, /addEventListener\('visibilitychange'/);
  assert.match(source, /addEventListener\('focus'/);
  assert.match(source, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 30_000\)/);
});

test('FR-USAGE-007 AC-3: the compact row opens the detail dialog', () => {
  const source = panel();
  assert.match(source, /className="usage-compact"/);
  assert.match(source, /dialogId="usage-limits-detail"/);
});

test('FR-USAGE-007 AC-1: the agent marks are the official Claude and Codex marks, with their sources', () => {
  const source = readFileSync(new URL('../../src/components/UsageLimits/AgentMark.tsx', import.meta.url), 'utf8');
  assert.match(source, /Simple Icons[\s\S]*CC0/);
  assert.match(source, /LobeHub Icons[\s\S]*MIT License/);
  assert.match(source, /fill="currentColor"/);
  assert.doesNotMatch(source, /CLAUDE_RAYS|ellipse/);
});

test('FR-USAGE-007 AC-1: an unknown cell reads -% and the row is shown even with nothing known', () => {
  const source = panel();
  assert.match(source, /cell\.usedPercent === null \? '-%'/);
  assert.doesNotMatch(source, /if \(agents\.length === 0 && !claudeOff && !anyLoggedOut\) return null;/);
});

// FR-USAGE-005 AC-3 AC-4 (#365): the server announces a new record at once; the browser follows it,
// keeps its own poll as a fallback, and asks for a re-read when the tab comes back.
test('FR-USAGE-005 AC-3: the panel reloads on the server usage:changed event and still polls each interval', () => {
  const source = panel();
  assert.match(source, /USAGE_PUSH_EVENT = 'usage:changed'/);
  assert.match(source, /registerAppEventHandler\(USAGE_PUSH_EVENT, load\)/);
  assert.match(source, /setInterval\(load, pollMs\)/);
});

test('FR-USAGE-005 AC-4: coming back to the tab asks the server to re-read instead of reading the last value', () => {
  const source = panel();
  assert.match(source, /const reread = useCallback\(\(\) => apply\(usageLimitsApi\.refresh\(\)\)/);
  assert.match(source, /visibilityState === 'visible'\) reread\(\)/);
  assert.match(source, /addEventListener\('focus', reread\)/);
});
