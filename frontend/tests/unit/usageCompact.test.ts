import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// FR-USAGE-007 (#364 superseded the #299 one-line row; usageCells.test.ts covers the cells).

const panel = () => readFileSync(new URL('../../src/components/UsageLimits/UsageLimitsPanel.tsx', import.meta.url), 'utf8');

test('FR-USAGE-005 AC-4: the panel reloads when the tab comes back and ticks its clock', () => {
  const source = panel();
  assert.match(source, /addEventListener\('visibilitychange'/);
  assert.match(source, /addEventListener\('focus'/);
  assert.match(source, /setInterval\(\(\) => setNow\(Date\.now\(\)\), 30_000\)/);
});

test('FR-USAGE-007 AC-3: pressing a cell opens the detail dialog', () => {
  const source = panel();
  assert.match(source, /className="usage-grid"/);
  assert.match(source, /dialogId="usage-limits-detail"/);
});

test('FR-USAGE-007 AC-1: the agent marks are the official Claude and Codex marks, with their sources', () => {
  const source = readFileSync(new URL('../../src/components/UsageLimits/AgentMark.tsx', import.meta.url), 'utf8');
  assert.match(source, /Simple Icons[\s\S]*CC0/);
  assert.match(source, /LobeHub Icons[\s\S]*MIT License/);
  assert.match(source, /fill="currentColor"/);
  assert.doesNotMatch(source, /CLAUDE_RAYS|ellipse/);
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
