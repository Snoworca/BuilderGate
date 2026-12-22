// FR-SBOARD-021, DR-SBOARD-010: how the recorded stretches become pieces of work, on a real sessions.db.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openSessionBoardDatabase } from './sessionBoardDatabase.js';
import { HandoffLog } from './handoffLog.js';
import { readWorkTimeline, type TimelineGroup, type TimelineInput, type TimelineWork } from './workTimeline.js';

const T0 = Date.parse('2026-12-22T00:00:00.000Z');
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const MIN = 60_000;

interface Span { key?: string; name?: string; ws?: string; state?: string; reason?: string; repo?: string | null; issue?: number | null; branch?: string | null; from: number; to?: number }

async function board(spans: Span[], over: Partial<Omit<TimelineInput, 'tabs'>> & { nowMin?: number; tabs?: Record<string, string>; hand?: (log: HandoffLog, clock: (minutes: number) => void) => void } = {}) {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.ok(opened.ok);
  const { db } = opened;
  const insert = db.prepare(`INSERT INTO session_state_spans (session_key, tab_name, workspace_id, workspace_name, state, reason, repo, issue, branch, started_at, ended_at, end_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  for (const span of spans) {
    const { key = 'A', name = key, ws = 'w1', state = 'working', reason = null, repo = '/r', issue = 101, branch = null, from, to } = span;
    insert.run(key, name, ws, `Space ${ws}`, state, reason, repo, issue, branch, at(from), to === undefined ? null : at(to), to === undefined ? null : 'changed');
  }
  let minutes = 0;
  over.hand?.(new HandoffLog(db, () => new Date(T0 + minutes * MIN)), (to) => { minutes = to; });
  const tabs = new Map(Object.entries(over.tabs ?? {}).map(([key, name]) => [key, { name, workspaceId: 'w1', workspaceName: 'Space w1' }]));
  return readWorkTimeline(db, { from: new Date(T0), now: new Date(T0 + (over.nowMin ?? 600) * MIN), merges: over.merges ?? (() => []), tabs });
}
const only = (groups: TimelineGroup[]): TimelineWork => {
  assert.equal(groups.length, 1, JSON.stringify(groups));
  assert.equal(groups[0].works.length, 1, JSON.stringify(groups[0].works));
  return groups[0].works[0];
};
const bars = (work: { segments: TimelineWork['segments'] }) => work.segments.map((segment) => [segment.kind, (Date.parse(segment.from) - T0) / MIN, (Date.parse(segment.to) - T0) / MIN]);

test('FR-SBOARD-021 AC-1 the issue, then the branch, then the tab tells one work from another', async () => {
  const groups = await board([
    { key: 'A', from: 0, to: 10 },
    { key: 'B', from: 20, to: 30 },
    { key: 'C', repo: '/other', from: 0, to: 10 },
    { key: 'D', issue: null, branch: 'feat/x', from: 0, to: 10 },
    { key: 'E', issue: null, branch: 'feat/x', from: 10, to: 20 },
    { key: 'F', issue: null, branch: 'main', from: 0, to: 10 },
    { key: 'G', issue: null, branch: 'main', from: 0, to: 10 },
    { key: 'H', issue: null, branch: 'release/v1', from: 0, to: 10 },
    { key: 'I', issue: null, repo: null, from: 0, to: 10 },
  ]);
  assert.deepEqual(groups[0].works.map((work) => work.sessions.map((session) => session.sessionKey).join('')).sort(), ['AB', 'C', 'DE', 'F', 'G', 'H', 'I']);
});

test('FR-SBOARD-021 AC-3 AC-4 a work with no merge: running, waiting, resting, and closed at its last work', async () => {
  const running = only(await board([{ from: 0 }], { nowMin: 30 }));
  assert.equal(running.state, 'active');
  assert.equal(running.end, at(30));
  const waiting = only(await board([{ from: 0, to: 10 }, { state: 'waiting_input', from: 10 }], { nowMin: 30 }));
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.waitedMs, 20 * MIN);
  const resting = only(await board([{ state: 'idle', from: 0, to: 5 }, { from: 5, to: 10 }, { state: 'idle', from: 10 }], { nowMin: 500 }));
  assert.deepEqual([resting.state, resting.start, resting.end], ['resting', at(5), at(10)]);
  const closed = only(await board([{ from: 5, to: 10 }, { state: 'idle', from: 10, to: 500 }]));
  assert.deepEqual([closed.state, closed.end], ['closed', at(10)]);
});

test('FR-SBOARD-021 AC-4 a merge ends the work unless it went on half an hour later', async () => {
  const merges = () => [{ pr: 7, at: at(60), branch: 'fix/101', issues: [101] }];
  const merged = only(await board([{ from: 0, to: 20 }, { state: 'idle', from: 20, to: 55 }, { from: 55, to: 80 }, { state: 'idle', from: 80 }], { merges }));
  assert.deepEqual([merged.state, merged.end, merged.merges], ['merged', at(60), [{ pr: 7, at: at(60) }]]);
  assert.equal(merged.workedMs, 25 * MIN, 'work after the end is not counted');
  const wentOn = only(await board([{ from: 0, to: 20 }, { state: 'idle', from: 20, to: 120 }, { from: 120, to: 140 }, { state: 'idle', from: 140 }], { merges }));
  assert.deepEqual([wentOn.state, wentOn.end, wentOn.merges.length], ['resting', at(140), 1]);
  const before = only(await board([{ from: 100, to: 120 }], { merges }));
  assert.deepEqual([before.state, before.merges], ['closed', []], 'a merge before the work began is another piece of work');
});

test('FR-SBOARD-022 AC-2 a merge is joined by the branch or the closed issue, never by a shared branch', async () => {
  const merge = (branch: string, issues: number[] = []) => () => [{ pr: 7, at: at(20), branch, issues }];
  assert.equal(only(await board([{ issue: null, branch: 'feat/x', from: 0, to: 10 }], { merges: merge('feat/x') })).state, 'merged');
  assert.equal(only(await board([{ branch: 'other', from: 0, to: 10 }], { merges: merge('x', [101]) })).state, 'merged');
  assert.equal(only(await board([{ branch: 'fix/101', from: 0, to: 10 }], { merges: merge('fix/101') })).state, 'merged');
  assert.equal(only(await board([{ issue: null, branch: 'main', from: 0, to: 10 }], { merges: merge('main') })).state, 'closed');
  assert.equal(only(await board([{ branch: 'main', from: 0, to: 10 }], { merges: merge('main', [9]) })).state, 'closed');
});

test('FR-SBOARD-021 AC-5 sessions that overlap are counted once, and one that works outweighs one that waits', async () => {
  const work = only(await board([
    { key: 'A', from: 0, to: 30 }, { key: 'A', state: 'waiting_input', from: 30, to: 60 },
    { key: 'B', from: 20, to: 40 }, { key: 'B', state: 'idle', from: 40, to: 60 },
  ]));
  assert.deepEqual([work.workedMs / MIN, work.waitedMs / MIN], [40, 20]);
  assert.deepEqual(bars(work), [['work', 0, 40], ['wait', 40, 60]]);
  assert.deepEqual(work.sessions.map((session) => [session.sessionKey, session.workedMs / MIN, session.waitedMs / MIN]), [['A', 30, 30], ['B', 20, 0]]);
});

test('FR-SBOARD-021 AC-6 an issue counts from its beginning, a tab only inside the range, and nothing done in the range is left out', async () => {
  const issue = only(await board([{ from: -120, to: -60 }, { from: 0, to: 10 }]));
  assert.deepEqual([issue.start, issue.workedMs / MIN], [at(-120), 70]);
  assert.deepEqual(bars(issue), [['work', 0, 10]]);
  const tab = only(await board([{ issue: null, from: -120, to: -60 }, { issue: null, from: -10, to: 10 }]));
  assert.deepEqual([tab.start, tab.workedMs / MIN], [at(0), 10]);
  assert.deepEqual(await board([{ from: -120, to: -60 }]), []);
  assert.deepEqual(await board([{ from: -120, to: -60 }, { state: 'idle', from: -60 }]), []);
});

test('FR-SBOARD-023 AC-4 a wait keeps what it waited for; a short pause between work is not drawn but still counted', async () => {
  const work = only(await board([
    { from: 0, to: 10 }, { state: 'idle', from: 10, to: 10.5 }, { from: 10.5, to: 20 },
    { state: 'decision_pending', reason: 'DR-1 Merge?', from: 20, to: 50 }, { from: 50, to: 60 },
  ]));
  assert.deepEqual(bars(work), [['work', 0, 20], ['wait', 20, 50], ['work', 50, 60]]);
  assert.deepEqual([work.segments[1].state, work.segments[1].reason], ['decision_pending', 'DR-1 Merge?']);
  assert.equal(work.workedMs, 29.5 * MIN);
});

test('FR-SBOARD-021 AC-2 AC-3 work is grouped under the session that opened the tab or sent the message, and starts there', async () => {
  const spans: Span[] = [{ key: 'S', from: 10, to: 20 }];
  const byTab = await board(spans, { tabs: { L: 'Lead now' }, hand: (log, clock) => { clock(5); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'tab' }); clock(6); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'message' }); } });
  assert.deepEqual([byTab[0].kind, byTab[0].name, byTab[0].sessionKey, only(byTab).start], ['session', 'Lead now', 'L', at(5)]);
  const oldTab = await board([{ key: 'S', from: 200, to: 210 }], { hand: (log, clock) => { clock(5); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'tab' }); } });
  assert.deepEqual([oldTab[0].name, oldTab[0].sessionKey, only(oldTab).start], ['Lead', null, at(200)], 'a closed session is still named, and an old tab does not set the start');
  const byMessage = await board([{ key: 'S', from: 200, to: 210 }], { hand: (log, clock) => {
    clock(5); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'tab' });
    clock(190); log.record({ from: { key: 'M', name: 'Other' }, to: 'S', via: 'message' });
  } });
  assert.deepEqual([byMessage[0].name, only(byMessage).start], ['Other', at(190)]);
  const none = await board(spans);
  assert.deepEqual([none[0].kind, none[0].name, none[0].key], ['workspace', 'Space w1', 'workspace:w1']);
  const late = await board([{ key: 'S', from: 200, to: 210 }], { hand: (log, clock) => { clock(100); log.record({ from: { key: 'M', name: 'Other' }, to: 'S', via: 'message' }); } });
  assert.equal(late[0].kind, 'workspace');
});

test('FR-SBOARD-021 AC-2 AC-5 an answer hands no work over, nor does a session of the same work', async () => {
  const answered = await board([{ key: 'L', issue: 5, from: 100, to: 110 }], { hand: (log, clock) => {
    clock(10); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'message' });
    clock(60); log.record({ from: { key: 'S', name: 'Worker' }, to: 'L', via: 'message' });
    clock(90); log.record({ from: { key: 'S', name: 'Worker' }, to: 'L', via: 'message' });
  } });
  assert.equal(answered[0].kind, 'workspace');
  const opened = await board([{ key: 'L', issue: 5, from: 1000, to: 1010 }], { nowMin: 1100, hand: (log, clock) => {
    clock(1); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'tab' });
    clock(990); log.record({ from: { key: 'S', name: 'Worker' }, to: 'L', via: 'message' });
  } });
  assert.equal(opened[0].kind, 'workspace');
  const inside = await board([{ key: 'S', from: 10, to: 20 }, { key: 'T', from: 15, to: 30 }], { hand: (log, clock) => {
    clock(5); log.record({ from: { key: 'L', name: 'Lead' }, to: 'S', via: 'tab' });
    clock(12); log.record({ from: { key: 'S', name: 'Worker' }, to: 'T', via: 'tab' });
  } });
  assert.equal(inside[0].name, 'Lead');
  assert.deepEqual(only(inside).sessions.map((session) => session.sessionKey), ['S', 'T']);
});

test('FR-SBOARD-023 AC-2 a tab that went on to other work does not lend its new name to the old one', async () => {
  const groups = await board([
    { name: '#101 login', from: 0, to: 10 },
    { name: '#102 menu', issue: 102, from: 10 },
  ], { nowMin: 30, tabs: { A: '#102 menu, again' } });
  assert.deepEqual(groups[0].works.map((work) => [work.issue, work.name, work.sessions[0].name]), [[101, '#101 login', '#101 login'], [102, '#102 menu, again', '#102 menu, again']]);
});

test('FR-SBOARD-021 AC-4 AC-6 a moment of work alone in its hour is a redrawn screen: neither work of the day nor its end', async () => {
  assert.deepEqual(await board([{ from: -2880, to: -2860 }, { state: 'idle', from: -2860, to: 100 }, { from: 100, to: 100.25 }, { state: 'idle', from: 100.25 }]), []);
  const ended = only(await board([{ from: 0, to: 20 }, { state: 'idle', from: 20, to: 300 }, { from: 300, to: 300.25 }, { state: 'idle', from: 300.25 }]));
  assert.equal(ended.end, at(20));
  const talk = only(await board([{ from: 0, to: 0.5 }, { state: 'idle', from: 0.5, to: 5 }, { from: 5, to: 5.5 }, { state: 'idle', from: 5.5 }]));
  assert.deepEqual([talk.end, talk.workedMs], [at(5.5), MIN], 'short turns near each other are a talk');
  assert.equal(only(await board([{ from: 599.75 }])).state, 'active', 'one that goes on now counts at once');
});

test('FR-SBOARD-023 AC-4 a short wait stays while the drawn part is short, whatever the asked range', async () => {
  const work = only(await board([{ from: 9900, to: 9950 }, { state: 'waiting_input', reason: 'ok?', from: 9950, to: 9965 }, { from: 9965, to: 10020 }], { nowMin: 10080 }));
  assert.deepEqual(bars(work).map(([kind]) => kind), ['work', 'wait', 'work']);
});

test('DR-SBOARD-010 AC-2 a hand-over keeps who, to whom, how and when, and nothing that was said', async () => {
  const opened = await openSessionBoardDatabase(':memory:');
  assert.ok(opened.ok);
  const log = new HandoffLog(opened.db, () => new Date(T0));
  log.record({ from: { key: 'L', name: 'Lead' }, to: 'A', via: 'tab' });
  log.record({ from: { key: 'A', name: 'A' }, to: 'A', via: 'message' });
  assert.deepEqual(opened.db.prepare('SELECT * FROM session_handoffs').all().map((row) => ({ ...(row as object) })),
    [{ id: 1, from_key: 'L', from_name: 'Lead', to_key: 'A', via: 'tab', at: at(0) }]);
});
