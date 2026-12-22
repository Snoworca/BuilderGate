// FR-SBOARD-014: which sessions the board shows where: the ones that need the user on top, the rest by project, and
// what search and the progress filter leave of them. Nothing here touches the DOM.
import test from 'node:test';
import assert from 'node:assert/strict';
import { boardSessions, boardView, handCount, needsHand, progressCounts, type BoardFilter, type BoardSession, type WaitingSession } from '../../src/components/SessionBoard/sessionBoardModel.ts';
import { FOLD_HAND, FOLD_NO_PROJECT, foldKeyOf, readFolded, writeFolded } from '../../src/components/SessionBoard/sessionBoardFolds.ts';
import type { ProgressState, SessionMeta } from '../../src/components/SessionMeta/sessionMetaTypes.ts';

const at = (hhmm: string) => `2026-12-22T${hhmm}:00.000Z`;
const session = (name: string, over: Partial<BoardSession> = {}): BoardSession => ({
  sessionKey: name, name, workspaceName: 'One', cwd: '/w', project: null, duty: null, goal: null, progress: null, waiting: null, ...over,
});
const progress = (state: ProgressState, reported = '01:00') => ({ state, summary: '', reportedAt: at(reported) });
const waiting = (sessionKey: string, since: string, over: Partial<WaitingSession> = {}): WaitingSession => ({
  sessionKey, tabId: 't', name: sessionKey, workspaceId: 'w1', workspaceName: 'One', state: 'waiting_input', reason: null, decisionIds: [], issue: null, since: at(since), ...over,
});
const alpha = { id: 1, name: 'alpha' };
const beta = { id: 2, name: 'Beta' };
const all: BoardFilter = { query: '', states: new Set() };
const names = (sessions: readonly BoardSession[]) => sessions.map((one) => one.name).join(',');
const shown = (sessions: BoardSession[], filter: Partial<BoardFilter> = {}) => {
  const { hand, groups } = boardView(sessions, { ...all, ...filter }, 'en');
  return [`hand:${names(hand)}`, ...groups.map((group) => `${group.project?.name ?? '-'}:${names(group.sessions)}^${group.above}`)];
};

test('FR-SBOARD-014 AC-1 waiting, blocked and review sessions are on top once, the longest wait first', () => {
  assert.deepEqual(['in_progress', 'blocked', 'review', 'done'].map((state) => needsHand(session('x', { progress: progress(state as ProgressState) }))), [false, true, true, false]);
  assert.deepEqual(shown([
    session('review', { progress: progress('review', '03:00') }),
    session('input', { waiting: waiting('input', '02:00'), progress: progress('in_progress', '00:01') }),
    session('both', { waiting: waiting('both', '04:00'), progress: progress('blocked', '01:00') }),
    session('busy', { progress: progress('in_progress') }),
  ]), ['hand:both,input,review', '-:busy^3']);
});

test('FR-SBOARD-014 AC-1 the sessions are the open tabs with their fields; a waiting one without a tab here still shows', () => {
  const tabs = [{ sessionKey: 'A', name: 'Tab A', workspaceId: 'w2', cwd: '/live' }, { sessionKey: 'B', name: 'Tab B', workspaceId: 'w1', cwd: '' }, { name: 'no key', workspaceId: 'w1', cwd: '' }];
  const meta = { project: alpha, duty: 'API', goal: 'ship', progress: progress('blocked'), cwd: '/kept' } as unknown as SessionMeta;
  const sessions = boardSessions({ tabs, workspaces: [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }], metas: new Map([['B', meta], ['closed', meta]]), waiting: [waiting('A', '01:00'), waiting('Z', '01:00')] });
  assert.deepEqual(sessions.map((one) => [one.name, one.workspaceName, one.cwd, one.project?.name ?? null, one.duty, one.progress?.state ?? null, one.waiting?.state ?? null].join('|')), [
    'Tab A|Two|/live||||waiting_input', 'Tab B|One|/kept|alpha|API|blocked|', 'Z|One|||||waiting_input',
  ]);
  assert.equal(handCount(sessions), 3);
});

test('FR-SBOARD-014 AC-2 the rest is grouped by project, latest report first, groups with nothing left and no project last', () => {
  assert.deepEqual(shown([
    session('none'),
    session('b-quiet', { project: beta }),
    session('b-old', { project: beta, progress: progress('in_progress', '01:00') }),
    session('b-new', { project: beta, progress: progress('done', '02:00') }),
    session('a-hand', { project: alpha, progress: progress('blocked') }),
    session('g', { project: { id: 3, name: 'gamma' } }),
  ]), ['hand:a-hand', 'Beta:b-new,b-old,b-quiet^0', 'gamma:g^0', 'alpha:^1', '-:none^0']);
});

test('FR-SBOARD-014 AC-2 two projects of one name stay two groups', () => {
  assert.deepEqual(shown([session('x', { project: alpha }), session('y', { project: { id: 9, name: 'alpha' } })]), ['hand:', 'alpha:x^0', 'alpha:y^0']);
});

test('FR-SBOARD-014 AC-4 the filter and the search leave only what matches both, and no empty group', () => {
  const sessions = [
    session('server', { project: alpha, cwd: '/home/Work', duty: 'API', goal: 'Ship it', progress: progress('in_progress') }),
    session('stuck', { project: alpha, progress: progress('blocked') }),
    session('plain', { project: beta }),
  ];
  assert.deepEqual(progressCounts(sessions), { in_progress: 1, blocked: 1, review: 0, done: 0, none: 1 });
  assert.deepEqual(shown(sessions, { states: new Set(['blocked', 'none']) }), ['hand:stuck', 'Beta:plain^0']);
  for (const query of ['SERV', 'work', 'api', ' ship it ']) assert.deepEqual(shown(sessions, { query }), ['hand:', 'alpha:server^0'], query);
  assert.deepEqual(shown(sessions, { query: 'alpha' }), ['hand:'], 'the project name is a heading, not a searched field');
  assert.deepEqual(shown(sessions, { query: 'server', states: new Set(['blocked']) }), ['hand:']);
});

test('FR-SBOARD-014 AC-2 folded groups are kept in the browser, and storage that fails or holds something else folds nothing', () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  assert.deepEqual([...readFolded(storage)], []);
  writeFolded(storage, new Set([FOLD_HAND, foldKeyOf(alpha), foldKeyOf(null)]));
  assert.deepEqual([...readFolded(storage)], ['hand', 'project-1', FOLD_NO_PROJECT]);
  for (const bad of ['{', '{"a":1}', '3']) assert.equal(readFolded({ getItem: () => bad }).size, 0);
  const blocked = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  assert.equal(readFolded(blocked).size, 0);
  assert.doesNotThrow(() => writeFolded(blocked, new Set()));
});
