// FR-SBOARD-003: the session board panel under jsdom: the sessions that need a hand, the way to each of them, the
// refresh by session-board:changed, and the three ways of having nothing to show. The socket and the API are faked.
// Runs through test:unit:side-dock (tsx + module mocks).
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const handlers = new Set<() => void>();
let status = 'connected';
mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status, clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: () => void) => {
        if (type !== 'session-board:changed') return () => {};
        handlers.add(handler);
        return () => { handlers.delete(handler); };
      },
    }),
  },
});
let answer: () => Promise<unknown> = async () => null;
mock.module('../../src/services/api.ts', { namedExports: { sessionBoardApi: { waiting: () => answer() } } });

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { SessionBoardButton, SessionBoardPanel } = await import('../../src/components/SessionBoard/SessionBoardPanel.tsx');
const { sessionBoardPanelStore, createSessionBoardPanelStore } = await import('../../src/components/SessionBoard/sessionBoardPanelStore.ts');
const { useSessionBoard } = await import('../../src/components/SessionBoard/useSessionBoard.ts');
const { limitText, waitedText } = await import('../../src/components/SessionBoard/sessionBoardModel.ts');
const h = React.createElement;

const row = (over: Record<string, unknown> = {}) => ({
  sessionKey: 'A', tabId: 't-a', name: 'Alpha', workspaceId: 'w1', workspaceName: 'One',
  state: 'waiting_input', reason: null, decisionIds: [], limit: null, issue: 418, since: '2026-12-22T00:00:00.000Z', ...over,
});
// The server clock is 72 minutes past `since`, whatever this computer's clock says.
const board = (...sessions: unknown[]) => ({ sessions, now: '2026-12-22T01:12:00.000Z' });

const went: string[] = [];
const openedDecisions: string[] = [];
function Desk({ isMobile = false }: { isMobile?: boolean }) {
  const state = useSessionBoard();
  return h(React.Fragment, null,
    h(SessionBoardButton, { board: state }),
    h(SideDockArea, { side: 'right' }),
    h(SessionBoardPanel, { board: state, isMobile, onGoToTerminal: (key: string) => { went.push(key); }, onOpenDecision: (id: string) => { openedDecisions.push(id); } }));
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
let root: ReturnType<typeof createRoot> | null = null;
async function mount(props: { isMobile?: boolean } = {}) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(h(Desk, props)); });
  await settle();
}
test.afterEach(async () => {
  await act(async () => { root?.unmount(); sessionBoardPanelStore.setOpen(false); });
  root = null;
  document.body.replaceChildren();
  went.length = 0;
  openedDecisions.length = 0;
  status = 'connected';
});
const press = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { (element as HTMLElement).click(); });
  await settle();
};
const panel = () => document.querySelector<HTMLElement>('.session-board');
const rows = () => [...document.querySelectorAll<HTMLElement>('.session-board__row')];

test('FR-SBOARD-003 AC-1 AC-4 the header button counts the waiting sessions and opens the panel with a row for each', async () => {
  answer = async () => board(row({ sessionKey: 'D', name: 'Delta', state: 'decision_pending', reason: 'DR-0009 Pick one', decisionIds: ['DR-0009', 'DR-0010'] }), row(), row({ sessionKey: 'F', name: 'Fox', state: 'failed', reason: 'build broke', issue: null }));
  await mount();
  const button = document.querySelector('[data-session-board-button]');
  assert.equal(button?.querySelector('.ui-badge')?.textContent, '3');
  assert.equal(panel(), null);
  await press(button);
  assert.deepEqual(rows().map((node) => node.querySelector('.session-board__name')?.textContent), ['Delta', 'Alpha', 'Fox'], 'in the order the server gave');
  const [delta, alpha, fox] = rows().map((node) => node.textContent ?? '');
  assert.match(delta, /One/);
  assert.match(delta, /Waiting for a decision/);
  assert.match(delta, /DR-0009 Pick one/);
  assert.match(delta, /\+1 more/);
  assert.match(alpha, /Waiting for input/);
  assert.match(alpha, /#418/);
  assert.match(alpha, new RegExp(waitedText(72 * 60_000)));
  assert.match(fox, /Reported a failure/);
  assert.match(fox, /build broke/);
  assert.doesNotMatch(fox, /#/);
});

test('FR-SBOARD-003 AC-2 a row goes to its session, and a decision row also opens its oldest request', async () => {
  answer = async () => board(row(), row({ sessionKey: 'D', state: 'decision_pending', reason: 'DR-0009 Pick', decisionIds: ['DR-0009'] }));
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  await press(rows()[0].querySelector('.session-board__go'));
  assert.deepEqual(went, ['A']);
  assert.equal(rows()[0].querySelector('.session-board__decision'), null);
  await press(rows()[1].querySelector('.session-board__decision'));
  assert.deepEqual(openedDecisions, ['DR-0009']);
  assert.deepEqual(went, ['A'], 'opening the request does not also move to the tab');
  assert.ok(panel(), 'the panel stays beside the terminals');
});

test('FR-SBOARD-003 AC-3 a broadcast reads the list again, and a late older answer does not replace a newer one', async () => {
  answer = async () => board(row());
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  let releaseOld: (value: unknown) => void = () => {};
  answer = () => new Promise((resolve) => { releaseOld = resolve; });
  await act(async () => { for (const handler of handlers) handler(); });
  answer = async () => board(row({ name: 'New' }));
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  await act(async () => { releaseOld(board(row({ name: 'Old' }))); });
  await settle();
  assert.equal(rows()[0].querySelector('.session-board__name')?.textContent, 'New');
});

test('FR-SBOARD-003 AC-3 the waited time grows by itself', () => {
  assert.equal(waitedText(30_000), en['sessionBoard.waited.justNow']);
  assert.equal(waitedText(-5_000), en['sessionBoard.waited.justNow']);
  assert.notEqual(waitedText(60_000), waitedText(120_000));
  assert.notEqual(waitedText(60 * 60_000), waitedText(25 * 60 * 60_000));
});

test('FR-SBOARD-003 AC-4 on a phone the panel is a full page that closes when it leads somewhere', async () => {
  answer = async () => board(row());
  await mount({ isMobile: true });
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  assert.ok(panel()?.classList.contains('session-board--mobile'));
  await press(rows()[0].querySelector('.session-board__go'));
  assert.deepEqual(went, ['A']);
  assert.equal(panel(), null);
});

test('FR-SBOARD-003 AC-4 the open panel is kept across a reload on a PC, not on a phone', () => {
  const kept = new Map<string, string>();
  const storage = { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); } };
  createSessionBoardPanelStore(storage, true).setOpen(true);
  assert.equal(createSessionBoardPanelStore(storage, true).getState(), true);
  assert.equal(createSessionBoardPanelStore(storage, false).getState(), false);
  const throwing = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
  const store = createSessionBoardPanelStore(throwing, true);
  store.setOpen(true);
  assert.equal(store.getState(), true);
});

test('FR-SBOARD-003 AC-5 nothing waiting, a board that is off and a failed read are told apart; a failed read keeps the last rows', async () => {
  answer = async () => board();
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  assert.match(panel()?.textContent ?? '', new RegExp(en['sessionBoard.empty'].slice(0, 20)));
  answer = async () => null;
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.off']));
  answer = async () => board(row());
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  answer = async () => { throw new Error('no network'); };
  await act(async () => { for (const handler of handlers) handler(); });
  await settle();
  assert.ok(panel()?.textContent?.includes(en['sessionBoard.failed']));
  assert.equal(rows().length, 1);
  answer = async () => board();
  await press(panel()?.querySelector('.ui-banner button') ?? [...panel()!.querySelectorAll('button')].find((node) => node.textContent === en['sessionBoard.retry']));
  assert.equal(rows().length, 0);
  assert.ok(!panel()?.textContent?.includes(en['sessionBoard.failed']));
});

test('FR-SBOARD-004 AC-4 a limited session says when the limit resets, that it has, or that the agent goes on by itself', async () => {
  const limited = (over: Record<string, unknown>, limit: unknown) => row({ state: 'limited', reason: 'RAW NOTICE', limit, ...over });
  answer = async () => board(
    limited({ sessionKey: 'soon' }, { resetsAt: '2026-12-22T02:00:00.000Z', continues: false }),
    limited({ sessionKey: 'past' }, { resetsAt: '2026-12-22T01:00:00.000Z', continues: false }),
    limited({ sessionKey: 'self' }, { resetsAt: '2026-12-22T02:00:00.000Z', continues: true }),
    limited({ sessionKey: 'unsaid' }, { resetsAt: null, continues: false }),
  );
  await mount();
  await act(async () => { sessionBoardPanelStore.setOpen(true); });
  await settle();
  const [soon, past, self, unsaid] = rows().map((node) => node.textContent ?? '');
  const time = new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(new Date('2026-12-22T02:00:00.000Z'));
  assert.match(soon, /Stopped by the usage limit/);
  assert.ok(soon.includes(`The limit resets at ${time}.`), soon);
  assert.match(past, /The limit has reset\. Tell the agent in this tab to go on\./);
  assert.ok(self.includes(`The agent goes on by itself at ${time}.`), self);
  assert.match(unsaid, /RAW NOTICE/);
  for (const text of [soon, past, self]) assert.doesNotMatch(text, /RAW NOTICE/);
  const far = limitText({ resetsAt: '2026-12-26T02:00:00.000Z', continues: false }, Date.parse('2026-12-22T01:12:00.000Z'));
  assert.equal(limitText({ resetsAt: '2026-12-22T01:00:00.000Z', continues: true }, Date.parse('2026-12-22T01:12:00.000Z')), 'The limit has reset. The agent goes on by itself.');
  assert.match(far ?? '', /Dec 26/, 'a reset on another day names the day');
});
