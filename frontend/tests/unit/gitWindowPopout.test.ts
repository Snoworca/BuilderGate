// FR-GIT-014: what a Git window taken out into a separate browser window changes in the window
// list and in the polling: it is shown whatever the workspace, is outside the open-window limit,
// and keeps its session polled while its own window is visible.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_OPEN_PER_WORKSPACE, emptyGitWindows, gitPopoutId, minimizeGitWindow, openGitWindow, shownGitWindows,
} from '../../src/components/Git/gitWindowModel.ts';
import { createGitSummaryStore } from '../../src/components/Git/gitSummaryStore.ts';

const open = (s: ReturnType<typeof emptyGitWindows>, sessionId: string, now: number, workspaceId = 'w1', detached: ReadonlySet<string> = new Set()) =>
  openGitWindow(s, { sessionId, workspaceId, repoRoot: `C:/r/${sessionId}`, target: 'auto', now, detached });
const ids = (list: ReadonlyArray<{ sessionId: string }>) => list.map((w) => w.sessionId);

// @req FR-GIT-014 AC-1
test('FR-GIT-014 AC-1: each session has its own pop-out id', () => {
  assert.equal(gitPopoutId('s1'), 'git-window-s1');
  assert.notEqual(gitPopoutId('s1'), gitPopoutId('s2'));
});

// @req FR-GIT-014 AC-2
test('FR-GIT-014 AC-2: a window that is out is shown whatever the active workspace; the others follow the workspace', () => {
  let s = open(emptyGitWindows(), 'a1', 1, 'w1').state;
  s = open(s, 'a2', 2, 'w1').state;
  s = open(s, 'b1', 3, 'w2').state;
  assert.deepEqual(ids(shownGitWindows(s, 'w1', new Set())), ['a1', 'a2']);
  assert.deepEqual(ids(shownGitWindows(s, 'w2', new Set())), ['b1']);
  assert.deepEqual(ids(shownGitWindows(s, 'w2', new Set(['a1']))), ['a1', 'b1'], 'a1 is out, so it stays while w2 is active');
  assert.deepEqual(ids(shownGitWindows(minimizeGitWindow(s, 'a2'), 'w1', new Set())), ['a1'], 'a minimized window is not shown');
});

// @req FR-GIT-014 AC-3
test('FR-GIT-014 AC-3: a window that is out is not counted in the four per workspace and is never minimized to make room', () => {
  let s = emptyGitWindows();
  for (let i = 1; i <= MAX_OPEN_PER_WORKSPACE; i += 1) s = open(s, `s${i}`, i).state;
  const out = new Set(['s1']);
  let r = open(s, 's5', 10, 'w1', out);
  assert.equal(r.minimized, null, 'four in the page and one out: nothing is minimized');
  r = open(r.state, 's6', 11, 'w1', out);
  assert.equal(r.minimized, 's2', 'the least recently used window in the page goes, not the one that is out');
  assert.equal(r.state.windows.find((w) => w.sessionId === 's1')?.minimized, false);
});

// @req FR-GIT-004
test('FR-GIT-004: with no window out, the fifth open window still minimizes the least recently used one', () => {
  let s = emptyGitWindows();
  for (let i = 1; i <= MAX_OPEN_PER_WORKSPACE; i += 1) s = open(s, `s${i}`, i).state;
  assert.equal(open(s, 's5', 10).minimized, 's1');
});

function harness(visibility: { hidden: () => boolean; onChange: (fn: () => void) => void }) {
  let now = 0;
  const timers: Array<{ id: number; at: number; fn: () => void }> = [];
  let nextId = 1;
  const calls: Array<{ resolve: (v: unknown) => void; signal: AbortSignal }> = [];
  const store = createGitSummaryStore({
    fetchSummary: (_sessionId, signal) => new Promise((resolve) => { calls.push({ resolve: resolve as (v: unknown) => void, signal }); }),
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.push({ id, at: now + ms, fn }); return id; },
    clearTimer: (id) => { const i = timers.findIndex((t) => t.id === id); if (i >= 0) timers.splice(i, 1); },
    visibility,
  });
  const flush = () => new Promise((r) => setImmediate(r));
  const advance = async (ms: number) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => t.at <= now).sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      timers.splice(timers.indexOf(due), 1);
      due.fn();
      await flush();
    }
  };
  const answer = async (i: number, paths: number) => { now += 50; calls[i].resolve({ repo: true, branch: 'main', counts: { paths }, checkedAt: 1 }); await flush(); };
  return { store, calls, timers, advance, answer, flush };
}

// @req FR-GIT-014 AC-5
test('FR-GIT-014 AC-5: with the main tab hidden, a window that is out and visible keeps its session polled; the chips do not', async () => {
  let hidden = false;
  let changed: () => void = () => {};
  const h = harness({ hidden: () => hidden, onChange: (fn) => { changed = fn; } });
  h.store.subscribe('s1', { visible: true, running: true, mode: 'chip' }, () => {});
  const out = h.store.subscribe('s1', { visible: true, running: false, mode: 'window', detached: true }, () => {});
  h.store.subscribe('s2', { visible: true, running: true, mode: 'chip' }, () => {});
  await h.flush();
  assert.equal(h.calls.length, 2);
  await h.answer(0, 1);
  await h.answer(1, 1);
  hidden = true; changed();
  await h.flush();
  await h.advance(3_000);
  assert.equal(h.calls.length, 3, 's1 is still asked for: its window is out and visible; s2 is not');
  await h.answer(2, 2);
  // The separate window is hidden too: nothing is asked for any more.
  out.update({ visible: false, running: false, mode: 'window', detached: true });
  await h.advance(60_000);
  assert.equal(h.calls.length, 3, 'no request once the separate window is hidden as well');
  out.update({ visible: true, running: false, mode: 'window', detached: true });
  await h.flush();
  assert.equal(h.calls.length, 4, 'visible again: asked at once');
});

// @req REL-BGSTAB-052 AC-4
test('REL-BGSTAB-052 AC-4: a Git window in the page still stops with the hidden main tab', async () => {
  let hidden = false;
  let changed: () => void = () => {};
  const h = harness({ hidden: () => hidden, onChange: (fn) => { changed = fn; } });
  h.store.subscribe('s1', { visible: true, running: false, mode: 'window' }, () => {});
  await h.flush();
  await h.answer(0, 1);
  hidden = true; changed();
  await h.advance(60_000);
  assert.equal(h.calls.length, 1);
});

// @req FR-UIDS-032 AC-2
test('FR-UIDS-032 AC-2: a window opened again from another workspace belongs to that workspace, so it is drawn where the chip is', () => {
  let s = open(emptyGitWindows(), 's1', 1, 'w1').state;
  // The terminal tab was moved to w2; its chip there opens the window again.
  s = open(s, 's1', 2, 'w2').state;
  assert.deepEqual(ids(shownGitWindows(s, 'w2', new Set())), ['s1']);
  assert.deepEqual(ids(shownGitWindows(s, 'w1', new Set())), []);
});

// @req FR-UIDS-032 AC-2
test('FR-UIDS-032 AC-2: a window that came back takes room in the page again, so the oldest one makes way', () => {
  let s = emptyGitWindows();
  for (let i = 1; i <= MAX_OPEN_PER_WORKSPACE; i += 1) s = open(s, `s${i}`, i).state;
  // s9 was out and is opened again: counted as out it would leave five windows in the page.
  s = open(s, 's9', 20, 'w1', new Set(['s9'])).state;
  assert.equal(shownGitWindows(s, 'w1', new Set()).length, MAX_OPEN_PER_WORKSPACE + 1, 'while it is out it is outside the limit');
  const back = open(s, 's9', 30, 'w1', new Set());
  assert.equal(back.minimized, 's1', 'back in the page, the least recently used window is minimized');
  assert.equal(shownGitWindows(back.state, 'w1', new Set()).length, MAX_OPEN_PER_WORKSPACE);
});
