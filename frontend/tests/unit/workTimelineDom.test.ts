// FR-SBOARD-023: the timeline under jsdom: the two views of the board, the list, the bars of the wide window, what a
// wait waited for, the ways to a tab, and the three ways of having nothing to show. The socket and the API are faked.
// Runs through test:unit:side-dock (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const handlers = new Map<string, Set<() => void>>();
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: () => void) => {
        const known = handlers.get(type) ?? new Set();
        handlers.set(type, known.add(handler));
        return () => { known.delete(handler); };
      },
    }),
  },
});
const asked: string[] = [];
let answer: (from: string) => Promise<unknown> = async () => null;
mock.module('../../src/services/api.ts', { namedExports: { sessionBoardApi: { waiting: async () => ({ sessions: [], now: new Date().toISOString() }), timeline: (from: string) => { asked.push(from); return answer(from); } }, sessionMetaApi: {} } });

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { SessionBoardPanel } = await import('../../src/components/SessionBoard/SessionBoardPanel.tsx');
const { sessionBoardPanelStore } = await import('../../src/components/SessionBoard/sessionBoardPanelStore.ts');
const { sessionMetaStore } = await import('../../src/components/SessionMeta/sessionMetaStore.ts');
const { useSessionBoard } = await import('../../src/components/SessionBoard/useSessionBoard.ts');
const { axisTicks, drawnFrom, rangeStart } = await import('../../src/components/SessionBoard/workTimelineModel.ts');
const h = React.createElement;

const at = (hour: number, minute = 0) => new Date(2026, 11, 22, hour, minute).toISOString();
const HOUR = 3_600_000;
const work = (over: Record<string, unknown> = {}) => ({
  key: 'issue:/r#101', repo: 'app', issue: 101, branch: 'fix/101', name: 'Fix login', state: 'merged', start: at(9), end: at(12), workedMs: 2 * HOUR, waitedMs: HOUR,
  segments: [
    { kind: 'work', from: at(9), to: at(10) },
    { kind: 'wait', from: at(10), to: at(11), state: 'decision_pending', reason: 'DR-0009 Merge it?' },
    { kind: 'work', from: at(11), to: at(12) },
  ],
  merges: [{ pr: 7, at: at(12) }],
  sessions: [{ sessionKey: 'A', name: 'Fix login', open: true, workedMs: 2 * HOUR, waitedMs: HOUR, segments: [] }], ...over,
});
const timeline = (...groups: unknown[]) => ({ from: at(0), now: at(13), groups });
const lead = (...works: unknown[]) => ({ key: 'session:L', kind: 'session', name: 'Lead', sessionKey: 'L', works });

const went: string[] = [];
function Desk({ isMobile = false }: { isMobile?: boolean }) {
  return h(React.Fragment, null,
    h(SideDockArea, { side: 'right' }),
    h(SessionBoardPanel, { board: useSessionBoard(), tabs: [], workspaces: [], count: 0, isMobile, onGoToTerminal: (key: string) => { went.push(key); }, onOpenDecision: () => {} }));
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
let root: ReturnType<typeof createRoot> | null = null;
async function openTimeline(props: { isMobile?: boolean } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await act(async () => { root!.render(h(Desk, props)); });
  await settle();
  await press(byText('[role="tab"]', 'Timeline'));
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); sessionBoardPanelStore.setOpen(false); });
  root = null;
  document.body.replaceChildren();
  went.length = 0;
  asked.length = 0;
});
const all = (selector: string, within: ParentNode = document) => [...within.querySelectorAll<HTMLElement>(selector)];
const byText = (selector: string, text: string) => all(selector).find((node) => node.textContent?.includes(text)) ?? null;
const press = async (node: HTMLElement | null) => {
  assert.ok(node);
  await act(async () => { node.click(); });
  await settle();
};

test('FR-SBOARD-023 AC-1 the board starts with the sessions, and the timeline is asked for only when it is shown', async () => {
  answer = async () => timeline(lead(work()));
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await act(async () => { root!.render(h(Desk, {})); });
  await settle();
  assert.equal(all('[role="tab"]').find((node) => node.getAttribute('aria-selected') === 'true')?.textContent, 'Sessions');
  assert.deepEqual(asked, []);
  await press(byText('[role="tab"]', 'Timeline'));
  assert.deepEqual(asked, [rangeStart('today', new Date()).toISOString()]);
  await press(byText('button', 'Last 7 days'));
  assert.equal(asked.at(-1), rangeStart('week', new Date()).toISOString());
  assert.equal(new Date(rangeStart('week', new Date(2026, 0, 3, 15))).getTime(), new Date(2025, 11, 28).getTime());
});

test('FR-SBOARD-023 AC-2 AC-5 a row says what the work is, how long it took and waited, and leads to its tab', async () => {
  answer = async () => timeline(
    lead(work(), work({ key: 'branch:/r@feat/x', issue: null, branch: 'feat/x', name: 'Closed one', state: 'closed', waitedMs: 0, merges: [], sessions: [{ sessionKey: 'B', name: 'Closed one', open: false, workedMs: HOUR, waitedMs: 0, segments: [] }] })),
    { key: 'workspace:w1', kind: 'workspace', name: 'Bugs', sessionKey: null, works: [work({ key: 'tab:C', state: 'waiting', merges: [] })] },
  );
  await openTimeline();
  assert.deepEqual(all('.work-timeline__giver').map((node) => node.textContent), ['Lead2 tasks', 'Bugs1 task']);
  const [first, second, third] = all('.work-timeline__work');
  assert.match(first.textContent!, /#101Fix loginappMerged3 h 0 min · waited 1 h 0 min/);
  assert.match(second.textContent!, /Closed oneapp · feat\/xEnded \(estimate\)3 h 0 min$/);
  assert.match(third.textContent!, /Waiting/);
  assert.equal(second.querySelector('button.work-timeline__name'), null, 'no tab is open to go to');
  await press(first.querySelector('button.work-timeline__name'));
  await press(document.querySelector('.work-timeline__giver button'));
  assert.deepEqual(went, ['A', 'L']);
  assert.equal(document.querySelector('.work-timeline__bar'), null, 'no bars in the narrow panel');
});

test('FR-SBOARD-023 AC-3 AC-4 the wide window draws the bars, marks the merge, and tells what a wait waited for', async () => {
  answer = async () => timeline(lead(work()));
  await openTimeline();
  await press(byText('button', 'Open wide'));
  const bars = all('.work-timeline__bar');
  assert.deepEqual(bars.map((bar) => bar.className.split('is-')[1]), ['work', 'wait', 'work']);
  assert.deepEqual([bars[1].style.left, bars[1].style.width], ['25%', '25%'], 'the axis begins with the first work, at nine');
  assert.match(document.querySelector('.work-timeline__merge')!.getAttribute('aria-label')!, /PR #7 merged/);
  assert.equal(document.querySelector('.work-timeline__detail'), null);
  await press(bars[1]);
  assert.match(document.querySelector('.work-timeline__detail')!.textContent!, /Waiting for a decision10:00 – 11:00 · 1 h 0 minDR-0009 Merge it\?|Waiting for a decision.*1 h 0 min.*DR-0009 Merge it\?/);
  await press(bars[1]);
  assert.equal(document.querySelector('.work-timeline__detail'), null);
  const wide = document.querySelector('.work-timeline.is-wide');
  await press(byText('.is-wide button', 'Last 7 days'));
  await act(async () => { sessionBoardPanelStore.setOpen(false); });
  await settle();
  assert.ok(document.querySelector('.work-timeline.is-wide') === wide, 'closing the panel leaves the window as it is');
  assert.equal(byText('.is-wide [aria-pressed="true"]', 'Last 7 days')?.textContent, 'Last 7 days');
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  assert.ok(document.querySelector('.work-timeline.is-wide') === wide);
  await press(byText('[role="tab"]', 'Timeline'));
  await press(byText('button', 'Open wide'));
  assert.equal(byText('.is-wide [aria-pressed="true"]', 'Today')?.textContent, 'Today', 'asked for again, it takes the range of the panel');
});

test('FR-SBOARD-023 AC-5 a work of several sessions unfolds into them', async () => {
  const session = (sessionKey: string, open: boolean) => ({ sessionKey, name: `Part ${sessionKey}`, open, workedMs: HOUR, waitedMs: 0, segments: [{ kind: 'work', from: at(9), to: at(10) }] });
  answer = async () => timeline(lead(work({ sessions: [session('A', true), session('B', false)] })));
  await openTimeline();
  assert.equal(document.querySelector('.work-timeline__sessions'), null);
  await press(document.querySelector('.work-timeline__unfold'));
  assert.deepEqual(all('.work-timeline__sessions li').map((node) => node.textContent), ['Part Aworked 1 h 0 min', 'Part Bworked 1 h 0 min']);
  await press(document.querySelector('.work-timeline__sessions button'));
  assert.deepEqual(went, ['A']);
});

test('FR-SBOARD-023 AC-3 a phone shows the list and leaves the page for the tab', async () => {
  answer = async () => timeline(lead(work()));
  await openTimeline({ isMobile: true });
  assert.equal(byText('button', 'Open wide'), null);
  assert.equal(document.querySelector('.work-timeline__bar'), null);
  await press(document.querySelector('.work-timeline__work button.work-timeline__name'));
  assert.deepEqual(went, ['A']);
  assert.equal(document.querySelector('.session-board'), null);
});

test('FR-SBOARD-023 AC-6 nothing done, a board that is off, and a failed read say so in words of their own', async () => {
  answer = async () => timeline();
  await openTimeline();
  const body = () => document.querySelector('.work-timeline__body')!.textContent!;
  assert.equal(body(), en['sessionTimeline.empty']);
  const reread = async () => {
    await act(async () => { for (const handler of handlers.get('session-board:timeline')!) handler(); });
    await settle();
  };
  answer = async () => null;
  await reread();
  assert.equal(body(), en['sessionBoard.off']);
  answer = async () => timeline(lead(work()));
  await reread();
  answer = async () => { throw new Error('down'); };
  await reread();
  assert.match(body(), new RegExp(en['sessionTimeline.failed']));
  assert.match(body(), /Fix login/, 'what was read before stays');
});

test('FR-SBOARD-023 AC-3 the axis has at most nine round local times, and midnight carries its day', () => {
  const day = axisTicks(new Date(2026, 11, 22, 8, 20).getTime(), new Date(2026, 11, 22, 17).getTime());
  assert.deepEqual(day.map((tick) => tick.label), ['09:00', '10:00', '11:00', '12:00', '13:00', '14:00', '15:00', '16:00', '17:00']);
  const week = axisTicks(new Date(2026, 11, 16).getTime(), new Date(2026, 11, 22, 17).getTime());
  assert.deepEqual(week.map((tick) => tick.label), ['12/16', '12/17', '12/18', '12/19', '12/20', '12/21', '12/22']);
  assert.ok(axisTicks(0, 60_000).length <= 9);
  assert.equal(drawnFrom(timeline(lead(work({ segments: [{ kind: 'work', from: at(9, 40), to: at(10) }] }))) as never), new Date(at(9)).getTime());
  assert.equal(drawnFrom(timeline() as never), new Date(at(0)).getTime());
});

test('FR-SBOARD-024 AC-7 switched off, the wide timeline closes and nothing asks for it any more', async () => {
  answer = async () => timeline(lead(work()));
  await openTimeline();
  await press(byText('button', 'Open wide'));
  assert.equal(all('.work-timeline.is-wide').length, 1);
  await act(async () => { sessionMetaStore.update((view) => ({ ...view, kind: 'disabled' })); });
  assert.equal(all('.work-timeline').length, 0, 'its reader and the clock of that go with it');
  await act(async () => { sessionMetaStore.update((view) => ({ ...view, kind: 'ready' })); });
  assert.equal(all('.work-timeline.is-wide').length, 0, 'the window stays closed');
});
