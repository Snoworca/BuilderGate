// FR-DEC-008: the list of decision requests. The pure list model (decisionListModel.ts), the list store, the list
// client of services/api.ts, and the list drawn under jsdom from the decisions:changed feed. Runs through tsx with
// module mocks and the asset stub loader, as the other decision suites do.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
const emit = (type: string, data: unknown) => { for (const handler of handlers.get(type) ?? []) handler(data); };

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        const set = handlers.get(type) ?? new Set<Handler>();
        set.add(handler);
        handlers.set(type, set);
        return () => { set.delete(handler); };
      },
    }),
  },
});

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

/** A catalog value the tests compare with; a missing key fails here instead of matching anything. */
function msg(key: string, params: Record<string, string | number> = {}): string {
  const value = en[key];
  assert.ok(typeof value === 'string' && value !== '', 'the catalog lacks ' + key);
  return Object.entries(params).reduce((text, [name, param]) => text.split('{' + name + '}').join(String(param)), value);
}

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const listModel = await import('../../src/components/decision/decisionListModel.ts');
const { DecisionList } = await import('../../src/components/decision/DecisionList.tsx');
const { DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
const { useDecisions } = await import('../../src/components/decision/useDecisions.ts');
const store = await import('../../src/components/decision/decisionWindowStore.ts');
type DecisionListRow = import('../../src/components/decision/decisionModel.ts').DecisionListRow;
type DecisionClient = import('../../src/components/decision/decisionModel.ts').DecisionClient;
type DecisionCallResult = import('../../src/components/decision/decisionModel.ts').DecisionCallResult;
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;
type View = Window & typeof globalThis;

const h = React.createElement;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-03T12:00:00.000Z');
const at = (msBeforeNow: number) => new Date(NOW - msBeforeNow).toISOString();

function row(fields: Partial<DecisionListSource> & { id: string }): DecisionListSource {
  return {
    title: 'Title of ' + fields.id, status: 'pending', requesterAlias: 'api-server', createdAt: at(HOUR), itemCount: 3,
    stale: false, requesterAlive: true, pendingQuestions: 0, urlPath: '/?decision=' + fields.id,
    agentKind: 'claude', workspaceId: 'w1', workspaceName: 'Alpha', deliveryState: 'none', decidedAt: null, draftAnswered: 0,
    ...fields,
  };
}

const ids = (entries: ReadonlyArray<{ id: string }>) => entries.map((entry) => entry.id).join(',');

const rows: DecisionListSource[] = [
  row({ id: 'DR-0001', createdAt: at(2 * HOUR) }),
  row({ id: 'DR-0002', createdAt: at(5 * HOUR) }),
  row({ id: 'DR-0003', status: 'decided', deliveryState: 'waiting', createdAt: at(12 * HOUR), decidedAt: at(3 * HOUR) }),
  row({ id: 'DR-0004', status: 'decided', deliveryState: 'failed', createdAt: at(9 * HOUR), decidedAt: at(4 * HOUR) }),
  row({ id: 'DR-0005', status: 'decided', deliveryState: 'delivered', createdAt: at(20 * HOUR), decidedAt: at(10 * HOUR) }),
  row({ id: 'DR-0006', status: 'dismissed', createdAt: at(30 * HOUR), decidedAt: null }),
  row({ id: 'DR-0007', workspaceId: 'w2', workspaceName: 'Beta', createdAt: at(1 * HOUR) }),
];

// ---- the model --------------------------------------------------------------------------------

test('FR-DEC-008 AC-1: needs a decision first by longest wait, then waiting deliveries, then finished requests', () => {
  const view = listModel.decisionListView([...rows].reverse(), { nowMs: NOW, workspaceId: null });
  assert.equal(ids(view.needsDecision), 'DR-0002,DR-0001,DR-0007', 'longest wait first');
  assert.equal(ids(view.waitingDelivery), 'DR-0004,DR-0003', 'a waiting or failed delivery, longest wait since decided first, not since created');
  assert.equal(ids(view.finished), 'DR-0005,DR-0006', 'the rest, latest first');
});

test('FR-DEC-008 AC-1: This workspace only keeps the requests of the given workspace', () => {
  const view = listModel.decisionListView(rows, { nowMs: NOW, workspaceId: 'w2' });
  assert.equal(ids(view.needsDecision), 'DR-0007');
  assert.equal(view.waitingDelivery.length + view.finished.length, 0);
});

test('FR-DEC-008 AC-2: a row carries title, item count and draft progress, agent kind, session and workspace names and wait time', () => {
  const [entry] = listModel.decisionListView([row({ id: 'DR-0010', title: 'Login persistence', itemCount: 4, draftAnswered: 2, agentKind: 'codex', requesterAlias: 'web-ui', workspaceName: 'Gamma', createdAt: at(3 * HOUR) })], { nowMs: NOW, workspaceId: null }).needsDecision;
  assert.deepEqual(
    { title: entry.title, itemCount: entry.itemCount, draftAnswered: entry.draftAnswered, agentKind: entry.agentKind, sessionName: entry.sessionName, workspaceName: entry.workspaceName, waitMs: entry.waitMs },
    { title: 'Login persistence', itemCount: 4, draftAnswered: 2, agentKind: 'codex', sessionName: 'web-ui', workspaceName: 'Gamma', waitMs: 3 * HOUR },
  );
});

test('FR-DEC-008 AC-2: the wait time reads in the UI language, minutes, then hours, then days', () => {
  const format = (value: number, unit: Intl.RelativeTimeFormatUnit) => new Intl.RelativeTimeFormat('en', { numeric: 'auto', style: 'short' }).format(-value, unit);
  assert.equal(listModel.decisionWaitText(5 * 60 * 1000, 'en'), format(5, 'minute'));
  assert.equal(listModel.decisionWaitText(3 * HOUR + 59 * 60 * 1000, 'en'), format(3, 'hour'));
  assert.equal(listModel.decisionWaitText(50 * HOUR, 'en'), format(2, 'day'));
  assert.equal(listModel.decisionWaitText(-1000, 'en'), format(0, 'minute'), 'a clock behind the server reads as no wait');
});

test('FR-DEC-008 AC-3: a request whose session is gone stays in the list, marked, and can be opened', () => {
  const [entry] = listModel.decisionListView([row({ id: 'DR-0011', requesterAlive: false })], { nowMs: NOW, workspaceId: null }).needsDecision;
  assert.equal(entry.noSession, true);
  assert.equal(entry.actions.includes('open'), true);
  const [alive] = listModel.decisionListView([row({ id: 'DR-0012' })], { nowMs: NOW, workspaceId: null }).needsDecision;
  assert.equal(alive.noSession, false);
});

test('FR-DEC-008 AC-4: only a pending request older than 24 hours is marked stale', () => {
  const day = 24 * HOUR;
  const view = listModel.decisionListView([
    row({ id: 'DR-0020', createdAt: at(day) }),
    row({ id: 'DR-0021', createdAt: at(day + 1) }),
    row({ id: 'DR-0022', status: 'decided', deliveryState: 'waiting', createdAt: at(3 * day), decidedAt: at(2 * day) }),
    row({ id: 'DR-0023', createdAt: at(HOUR), stale: true }),
  ], { nowMs: NOW, workspaceId: null });
  const stale = (id: string) => [...view.needsDecision, ...view.waitingDelivery].find((entry) => entry.id === id)?.stale;
  assert.equal(stale('DR-0020'), false, 'exactly 24 hours is not older than 24 hours');
  assert.equal(stale('DR-0021'), true);
  assert.equal(stale('DR-0022'), false, 'a decided request is not stale');
  assert.equal(stale('DR-0023'), true, 'the server flag counts too');
});

test('FR-DEC-008 AC-5: the row menu of a pending request offers Close without deciding, a decided one does not', () => {
  const view = listModel.decisionListView(rows, { nowMs: NOW, workspaceId: null });
  assert.deepEqual(view.needsDecision[0].actions, ['open', 'dismiss']);
  assert.deepEqual(view.waitingDelivery[0].actions, ['open']);
  assert.deepEqual(view.finished[0].actions, ['open']);
});

test('FR-DEC-008 AC-6: opening the list while exactly one request is pending opens that request instead', () => {
  try {
    const one = [row({ id: 'DR-0030' }), row({ id: 'DR-0031', status: 'decided', deliveryState: 'waiting' })];
    listModel.openDecisionList(one);
    assert.equal(listModel.isDecisionListOpen(), false);
    assert.equal(store.openDecisionIds().includes('DR-0030'), true);
    store.closeDecision('DR-0030');

    listModel.openDecisionList([row({ id: 'DR-0032' }), row({ id: 'DR-0033' })]);
    assert.equal(listModel.isDecisionListOpen(), true, 'two pending requests open the list');
    assert.equal(store.openDecisionIds().includes('DR-0032') || store.openDecisionIds().includes('DR-0033'), false);
    listModel.closeDecisionList();
    assert.equal(listModel.isDecisionListOpen(), false);

    listModel.openDecisionList([row({ id: 'DR-0034', status: 'decided', deliveryState: 'delivered' })]);
    assert.equal(listModel.isDecisionListOpen(), true, 'no pending request opens the list');
  } finally {
    listModel.closeDecisionList();
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-008 AC-1 AC-7: the feed the list draws reads requests in every state through the list client', async () => {
  let listed = 0;
  const base = { list: async () => { throw new Error('the pending-only list is not the feed'); } } as unknown as DecisionClient;
  const listClient: DecisionListClient = {
    listAll: async () => { listed += 1; return [row({ id: 'DR-0035', status: 'decided', deliveryState: 'waiting' })]; },
    dismiss: async () => ({ ok: false, code: 'NOT_IN_TEST', message: '' }),
  };
  const feed = listModel.decisionFeedClient(base, listClient);
  assert.equal(ids((await feed.list()) ?? []), 'DR-0035');
  assert.equal(listed, 1);
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /const decisionFeed = decisionFeedClient\(decisionApi, decisionListApi\);/, 'App builds the feed client once, outside the component');
  assert.match(app, /useDecisions\(decisionFeed\)/, 'App reads the feed through it');
});

// ---- the HTTP client ------------------------------------------------------------------------------

test('FR-DEC-008 AC-1 AC-5: the list client reads every state and closes a request through POST /dismiss', async () => {
  const { decisionListApi } = await import('../../src/services/api.ts');
  const calls: Array<{ url: string; method: string; auth: string | null }> = [];
  const replies: Response[] = [];
  const originalFetch = globalThis.fetch;
  const win = document.defaultView as View;
  win.localStorage.setItem('cws_auth_token', 'jwt-for-decisions');
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('Authorization') });
    return replies.shift()!;
  };
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  try {
    replies.push(
      json(200, { decisions: [{ id: 'DR-0042' }] }),
      json(503, { error: { code: 'DECISION_STORE_UNAVAILABLE' } }),
      json(200, { decision: { id: 'DR-0042', status: 'dismissed' } }),
    );
    assert.deepEqual(await decisionListApi.listAll(), [{ id: 'DR-0042' }]);
    assert.equal(await decisionListApi.listAll(), null, 'a server without the store has no list');
    const closed = await decisionListApi.dismiss('DR-0042');
    assert.equal(closed.ok, true);
    assert.equal(closed.ok && closed.decision.status, 'dismissed');
    assert.deepEqual(calls.map((call) => call.method + ' ' + call.url), [
      'GET /api/decisions?status=all',
      'GET /api/decisions?status=all',
      'POST /api/decisions/DR-0042/dismiss',
    ]);
    assert.equal(calls.every((call) => call.auth === 'Bearer jwt-for-decisions'), true);
  } finally {
    globalThis.fetch = originalFetch;
    win.localStorage.removeItem('cws_auth_token');
  }
});

// ---- the list drawn ------------------------------------------------------------------------------

const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, cleanup };
}

async function click(element: Element | null | undefined) {
  assert.ok(element, 'nothing to click');
  const win = element.ownerDocument.defaultView as View;
  await act(async () => { element.dispatchEvent(new win.MouseEvent('click', { bubbles: true, cancelable: true })); });
  await settle();
}

interface FakeListClient extends DecisionListClient {
  dismissed: string[];
  listCalls: number;
}

function fakeListClient(): FakeListClient {
  const client: FakeListClient = {
    dismissed: [],
    listCalls: 0,
    listAll: async () => { client.listCalls += 1; return []; },
    dismiss: async (id: string): Promise<DecisionCallResult> => {
      client.dismissed.push(id);
      return { ok: false, code: 'NOT_IN_TEST', message: 'not in test' };
    },
  };
  return client;
}

const rowEl = (container: Element, id: string) => container.querySelector('[data-decision-row="' + id + '"]');

test('FR-DEC-008 AC-1: the list draws needs a decision, then waiting deliveries, then finished requests folded', async () => {
  const { container, cleanup } = await render(h(DecisionList, { rows, workspaceId: 'w1', client: fakeListClient(), nowMs: NOW }));
  try {
    const order = [...container.querySelectorAll('[data-decision-row]')].map((el) => el.getAttribute('data-decision-row')).join(',');
    assert.equal(order, 'DR-0002,DR-0001,DR-0007,DR-0004,DR-0003,DR-0005,DR-0006');
    const headings = [...container.querySelectorAll('.decision-list-group-title')].map((el) => el.textContent ?? '');
    assert.equal(headings[0].includes(msg('decision.list.group.needsDecision')), true);
    assert.equal(headings[1].includes(msg('decision.list.group.waitingDelivery')), true);
    const folded = rowEl(container, 'DR-0005')?.closest('details');
    assert.ok(folded, 'finished requests sit in a fold');
    assert.equal((folded as HTMLDetailsElement).open, false, 'the fold starts closed');
    assert.equal((folded.querySelector('summary')?.textContent ?? '').includes(msg('decision.list.group.finished')), true);
  } finally {
    await cleanup();
  }
});

test('FR-DEC-008 AC-1: This workspace only hides the requests of other workspaces', async () => {
  const { container, cleanup } = await render(h(DecisionList, { rows, workspaceId: 'w1', client: fakeListClient(), nowMs: NOW }));
  try {
    const filter = container.querySelector('input.decision-list-filter') as HTMLInputElement | null;
    assert.ok(filter);
    assert.equal((filter.closest('label')?.textContent ?? '').includes(msg('decision.list.thisWorkspaceOnly')), true);
    assert.equal(filter.checked, false, 'every workspace is shown at first');
    await click(filter);
    assert.equal(rowEl(container, 'DR-0007'), null);
    assert.ok(rowEl(container, 'DR-0001'));
  } finally {
    await cleanup();
  }
});

test('FR-DEC-008 AC-2: a drawn row shows title, item count and draft progress, agent kind, session, workspace and wait', async () => {
  const one = [row({ id: 'DR-0040', title: 'Login persistence', itemCount: 4, draftAnswered: 1, agentKind: 'codex', requesterAlias: 'web-ui', workspaceName: 'Gamma', createdAt: at(3 * HOUR) })];
  const { container, cleanup } = await render(h(DecisionList, { rows: one, workspaceId: null, client: fakeListClient(), nowMs: NOW }));
  try {
    const text = rowEl(container, 'DR-0040')?.textContent ?? '';
    for (const part of ['Login persistence', msg('decision.list.row.progress', { answered: 1, total: 4 }), 'codex', 'web-ui', 'Gamma', listModel.decisionWaitText(3 * HOUR, 'en')]) {
      assert.equal(text.includes(part), true, JSON.stringify(text) + ' lacks ' + part);
    }
  } finally {
    await cleanup();
  }
});

test('FR-DEC-008 AC-3 AC-4: a row marks a gone session and a stale request, and a gone session row still opens', async () => {
  const marked = [row({ id: 'DR-0050', requesterAlive: false, createdAt: at(25 * HOUR) }), row({ id: 'DR-0051' })];
  const { container, cleanup } = await render(h(DecisionList, { rows: marked, workspaceId: null, client: fakeListClient(), nowMs: NOW }));
  try {
    const el = rowEl(container, 'DR-0050');
    assert.equal((el?.querySelector('.decision-list-no-session')?.textContent ?? '').includes(msg('decision.list.row.noSession')), true);
    assert.equal((el?.querySelector('.decision-list-stale')?.textContent ?? '').includes(msg('decision.list.row.stale')), true);
    const fresh = rowEl(container, 'DR-0051');
    assert.ok(fresh);
    assert.equal(fresh.querySelector('.decision-list-no-session') === null && fresh.querySelector('.decision-list-stale') === null, true, 'a fresh row with a live session has no mark');
    await click(el?.querySelector('.decision-list-open'));
    assert.equal(store.openDecisionIds().includes('DR-0050'), true);
  } finally {
    store.closeDecision('DR-0050');
    await cleanup();
  }
});

test('FR-DEC-008 AC-5: the row menu offers Close without deciding, which closes the request on the server', async () => {
  const client = fakeListClient();
  const { container, cleanup } = await render(h(DecisionList, { rows, workspaceId: null, client, nowMs: NOW }));
  try {
    await click(rowEl(container, 'DR-0001')?.querySelector('.decision-list-menu-button'));
    const items = [...container.querySelectorAll('[role="menuitem"]')];
    const close = items.find((item) => (item.textContent ?? '').includes(msg('decision.list.row.closeWithoutDeciding')));
    assert.ok(close, 'Close without deciding is offered');
    await click(close);
    assert.deepEqual(client.dismissed, ['DR-0001']);
    await click(rowEl(container, 'DR-0005')?.querySelector('.decision-list-menu-button'));
    const finishedItems = [...container.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent ?? '');
    assert.equal(finishedItems.some((text) => text.includes(msg('decision.list.row.closeWithoutDeciding'))), false, 'a finished request cannot be closed again');
  } finally {
    await cleanup();
  }
});

test('FR-DEC-008 AC-7: the list is drawn from the decisions:changed feed and reads no list of its own', async () => {
  let served: DecisionListRow[] = [row({ id: 'DR-0060' }), row({ id: 'DR-0061' })];
  let lists = 0;
  const feedClient = { list: async () => { lists += 1; return served; } } as unknown as DecisionClient;
  const listClient = fakeListClient();
  function Harness() {
    const decisions = useDecisions(feedClient);
    return h(DecisionList, { rows: decisions.rows, workspaceId: null, client: listClient, nowMs: NOW });
  }
  const { container, cleanup } = await render(h(Harness));
  try {
    assert.ok(rowEl(container, 'DR-0061'));
    served = [row({ id: 'DR-0060' })];
    await act(async () => { emit('decisions:changed', { id: 'DR-0061', pending: 1 }); });
    await settle();
    assert.equal(rowEl(container, 'DR-0061'), null, 'the broadcast rereads the list');
    assert.equal(lists, 2, 'one read on mount, one per broadcast');
    assert.equal(listClient.listCalls, 0, 'the list window reads no list of its own');
  } finally {
    await cleanup();
  }
  const app = readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');
  assert.equal(app.match(/useDecisions\(/g)?.length, 1, 'App reads the feed once');
  assert.match(app, /<DecisionListWindow\b(?:(?!\/>)[\s\S])*?rows=\{decisions\.rows\}/, 'the list window draws the rows of that feed');
  for (const path of ['../../src/components/decision/DecisionList.tsx', '../../src/components/decision/decisionListModel.ts']) {
    const source = readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    assert.equal(/useServerFeed|registerAppEventHandler|decisions:changed/.test(source), false, path + ' opens no channel of its own');
  }
});

test('FR-DEC-008 AC-1: the list is a surface of the decision window', async () => {
  for (const surface of ['window', 'page'] as const) {
    let closed = 0;
    const { container, cleanup } = await render(h(DecisionListWindow, { surface, rows, workspaceId: null, client: fakeListClient(), onClose: () => { closed += 1; } }));
    try {
      const list = document.querySelector('.decision-list');
      assert.ok(list, surface + ' draws the list');
      assert.equal(list.closest('[data-decision-surface]')?.getAttribute('data-decision-surface'), surface);
      assert.equal(Boolean(list.closest('.window-dialog-surface')), surface === 'window');
      if (surface === 'page') {
        // FR-DEC-011 AC-9: the bar also holds the theme toggle, so the close button is picked by its label.
        await click(container.querySelector('.decision-surface-bar .icon-button[aria-label="' + en['common.close'] + '"]'));
        assert.equal(closed, 1);
      }
    } finally {
      await cleanup();
    }
  }
});

// ---- FR-DEC-009: header button, tools item, tab marks, title, notices -------------------------------

const { Header } = await import('../../src/components/Header/Header.tsx');
const { DecisionHeaderButton } = await import('../../src/components/decision/DecisionHeaderButton.tsx');
const { DecisionNotice } = await import('../../src/components/decision/DecisionNotice.tsx');
const { WorkspaceTabBar } = await import('../../src/components/Workspace/WorkspaceTabBar.tsx');
const autoOpen = await import('../../src/components/decision/decisionAutoOpen.ts');
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
const appSource = () => readFileSync(new URL('../../src/App.tsx', import.meta.url), 'utf8');

const headerBase = { onLogout: () => {}, onOpenSettings: () => {}, activeWorkspaceName: 'Workspace 1', activeCwd: '/home/u/project' };
const fakeButton = (label: string) => h('button', { type: 'button', className: 'icon-button icon-button-md header-action-button', 'aria-label': label });
const rightButtonNames = (container: Element) =>
  [...(container.querySelector('.header-right')?.querySelectorAll(':scope > button') ?? [])].map((button) => button.getAttribute('aria-label') ?? '').join('|');

test('FR-DEC-009 AC-1: the button shows while requests are pending or a delivery waits or failed, its badge counting pending requests', () => {
  const state = (list: DecisionListSource[]) => listModel.decisionHeaderState(list);
  assert.deepEqual(state(rows), { visible: true, pending: 3, unread: false });
  assert.deepEqual(state([row({ id: 'DR-0101', status: 'decided', deliveryState: 'failed' })]), { visible: true, pending: 0, unread: false }, 'a failed delivery alone shows the button');
  assert.deepEqual(state([row({ id: 'DR-0102', status: 'decided', deliveryState: 'waiting' })]), { visible: true, pending: 0, unread: false }, 'a waiting delivery alone shows the button');
  assert.deepEqual(state([row({ id: 'DR-0103', status: 'decided', deliveryState: 'delivered' }), row({ id: 'DR-0104', status: 'dismissed' })]), { visible: false, pending: 0, unread: false }, 'nothing open hides it');
  assert.deepEqual(state([]), { visible: false, pending: 0, unread: false });
  assert.equal(state([row({ id: 'DR-0105' }), row({ id: 'DR-0106', status: 'decided', deliveryState: 'delivered', unreadAnswers: 2 })]).unread, true, 'unread answers show as a dot');
});

test('FR-DEC-009 AC-1: the header button draws the pending count as a badge and unread answers as a dot, and opens the list', async () => {
  let opened = 0;
  const shown = [row({ id: 'DR-0110' }), row({ id: 'DR-0111' }), row({ id: 'DR-0112', status: 'decided', deliveryState: 'delivered', unreadAnswers: 1 })];
  const { container, cleanup } = await render(h(DecisionHeaderButton, { rows: shown, onOpen: () => { opened += 1; } }));
  try {
    const button = container.querySelector('button.decision-header-button');
    assert.ok(button, 'drawn while requests are pending');
    assert.equal(button.getAttribute('aria-label'), msg('header.tools.decisions'));
    assert.equal(button.querySelector('.decision-header-badge')?.textContent, '2');
    assert.ok(button.querySelector('.decision-header-dot'), 'an unread answer shows a dot');
    assert.ok(button.classList.contains('header-action-button'), 'a header icon button');
    await click(button);
    assert.equal(opened, 1);
  } finally {
    await cleanup();
  }
  const quiet = await render(h(DecisionHeaderButton, { rows: [row({ id: 'DR-0113', status: 'decided', deliveryState: 'failed' })], onOpen: () => {} }));
  try {
    const button = quiet.container.querySelector('button.decision-header-button');
    assert.ok(button, 'a failed delivery keeps the button');
    assert.equal(button.querySelector('.decision-header-badge'), null, 'no pending request, no badge');
    assert.equal(button.querySelector('.decision-header-dot'), null);
  } finally {
    await quiet.cleanup();
  }
  const none = await render(h(DecisionHeaderButton, { rows: [], onOpen: () => {} }));
  try {
    assert.equal(none.container.querySelector('button'), null, 'hidden when nothing is open');
  } finally {
    await none.cleanup();
  }
});

test('FR-DEC-009 AC-1: on a desktop the header draws the decision button beside the to-do and messenger buttons', async () => {
  const { container, cleanup } = await render(h(Header, {
    ...headerBase, isMobile: false, todoButton: fakeButton('To-do'), messengerButton: fakeButton('Messenger'), decisionButton: fakeButton('Decisions'),
  }));
  try {
    assert.match(rightButtonNames(container), /To-do\|Messenger\|Decisions/);
  } finally {
    await cleanup();
  }
  assert.match(appSource(), /decisionButton=\{<DecisionHeaderButton rows=\{decisions\.rows\} onOpen=\{openDecisionListFromFeed\} \/>\}/, 'App gives the header the button drawn from the feed');
});

test('FR-DEC-009 AC-2: a phone header draws no decision button and keeps its button list', async () => {
  const phone = {
    ...headerBase, isMobile: true, onRedrawScreen: () => {}, onOpenFileExplorer: () => {}, hasEditorWindows: true, editorTrayOpenCount: 2,
    todoButton: fakeButton('To-do'), messengerButton: fakeButton('Messenger'), onOpenCommandPresetManager: () => {},
  };
  const without = await render(h(Header, phone));
  const withButton = await render(h(Header, { ...phone, decisionButton: fakeButton('Decisions'), onOpenDecisionList: () => {} }));
  try {
    const names = rightButtonNames(withButton.container);
    assert.equal(names.includes('Decisions'), false);
    assert.equal(names, rightButtonNames(without.container), 'the phone header list stays as it is');
  } finally {
    await withButton.cleanup();
    await without.cleanup();
  }
});

test('FR-DEC-009 AC-3: the Tools menu always carries a Decision requests item that opens the list', async () => {
  let opened = 0;
  const { container, cleanup } = await render(h(Header, { ...headerBase, isMobile: false, onOpenCommandPresetManager: () => {}, onOpenDecisionList: () => { opened += 1; } }));
  try {
    await click(container.querySelector('.header-tools-button'));
    const item = [...document.querySelectorAll('[role="menuitem"]')].find((el) => (el.textContent ?? '').includes(msg('header.tools.decisions')));
    assert.ok(item, 'the Tools menu lists Decision requests');
    await click(item);
    assert.equal(opened, 1);
  } finally {
    await cleanup();
  }
  assert.equal(appSource().match(/onOpenDecisionList=\{openDecisionListFromFeed\}/g)?.length, 2, 'App always passes it, to the header and to the drawer');
});

test('FR-DEC-009 AC-5: a tab whose session has a pending request wears an orange mark, keyed by its session key', async () => {
  const keys = listModel.pendingDecisionSessionKeys([
    row({ id: 'DR-0120', requesterSessionKey: 'key-b' }),
    row({ id: 'DR-0121', requesterSessionKey: 'key-c', status: 'decided', deliveryState: 'waiting' }),
    row({ id: 'DR-0122', requesterSessionKey: null }),
  ]);
  assert.deepEqual([...keys], ['key-b'], 'only a pending request marks its session');

  const tab = (id: string, sortOrder: number) => ({
    id, sessionId: 's-' + id, sessionKey: 'key-' + id, name: 'tab ' + id, colorIndex: 0, cwd: '/work', status: 'idle',
    createdAt: '2026-12-01T00:00:00.000Z', sortOrder, workspaceId: 'w1', shellType: 'bash',
  });
  const props = (decisionSessionKeys: ReadonlySet<string>) => ({
    tabs: [tab('a', 0), tab('b', 1)] as never[], activeTabId: 'a', maxTabs: 8, decisionSessionKeys,
    onSelectTab: () => {}, onCloseTab: () => {}, onRenameTab: () => {}, onAddTab: () => {}, onReorderTabs: () => {},
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const mark = (id: string) => container.querySelector('[data-tab-id="' + id + '"] .workspace-tab-decision');
  try {
    await act(async () => { root.render(h(WorkspaceTabBar, props(keys))); });
    assert.equal(mark('a'), null);
    assert.ok(mark('b'), 'the requester tab is marked');
    assert.equal(mark('b')?.getAttribute('aria-label'), msg('workspace.tabBar.decisionPending'));
    await act(async () => { root.render(h(WorkspaceTabBar, props(new Set()))); });
    assert.equal(mark('b'), null, 'the mark goes once no request is pending');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
  const tabCss = readFileSync(new URL('../../src/components/Workspace/WorkspaceTabBar.css', import.meta.url), 'utf8');
  const background = (css: string, selector: string) => css.match(new RegExp(selector.replace('.', '\\.') + '\\s*\\{[^}]*?background:\\s*([^;]+);'))?.[1];
  assert.ok(background(tabCss, '.workspace-tab-awaiting'));
  assert.equal(background(tabCss, '.workspace-tab-decision'), background(tabCss, '.workspace-tab-awaiting'), 'the orange of the choice-wait mark, styled beside it in WorkspaceTabBar.css');
  assert.match(appSource(), /decisionSessionKeys=\{decisionSessionKeys\}/, 'App marks the tabs from the feed');
});

test('FR-DEC-009 AC-6: n pending requests prefix the browser tab title with (n)', () => {
  assert.equal(listModel.decisionTabTitle('BuilderGate', 3), '(3) BuilderGate');
  assert.equal(listModel.decisionTabTitle('(3) BuilderGate', 5), '(5) BuilderGate', 'the count is replaced, never stacked');
  assert.equal(listModel.decisionTabTitle('(5) BuilderGate', 0), 'BuilderGate', 'no pending request, no prefix');
  assert.equal(listModel.decisionTabTitle('BuilderGate', 0), 'BuilderGate');
  assert.match(appSource(), /useDecisionTabTitle\(decisionHeader\.pending\)/);
});

test('FR-DEC-009 AC-6: the (n) prefix follows the pending count and leaves with the screen, so the login page shows none', async () => {
  const before = document.title;
  document.title = 'BuilderGate';
  function Harness({ pending }: { pending: number }) {
    autoOpen.useDecisionTabTitle(pending);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(Harness, { pending: 3 })); });
    assert.equal(document.title, '(3) BuilderGate');
    await act(async () => { root.render(h(Harness, { pending: 1 })); });
    assert.equal(document.title, '(1) BuilderGate');
    await act(async () => { root.unmount(); });
    assert.equal(document.title, 'BuilderGate', 'logging out takes the count away');
  } finally {
    container.remove();
    document.title = before;
  }
});

test('FR-DEC-009 AC-7: a new request raises one notice naming the session and the title, with Open and Later', async () => {
  const calls: string[] = [];
  const notice = { id: 'DR-0130', session: 'api-server', title: 'Login persistence' };
  const { container, cleanup } = await render(h(DecisionNotice, { notice, onOpen: (id: string) => calls.push('open:' + id), onLater: () => calls.push('later') }));
  try {
    const box = container.querySelector('.decision-notice');
    assert.ok(box);
    assert.equal((box.textContent ?? '').includes(msg('decision.notice.text', { session: 'api-server', title: 'Login persistence' })), true);
    const buttons = [...box.querySelectorAll('button')];
    assert.deepEqual(buttons.map((button) => button.textContent), [msg('decision.notice.open'), msg('decision.notice.later')]);
    await click(buttons[0]);
    await click(buttons[1]);
    assert.deepEqual(calls, ['open:DR-0130', 'later']);
  } finally {
    await cleanup();
  }
  const empty = await render(h(DecisionNotice, { notice: null, onOpen: () => {}, onLater: () => {} }));
  try {
    assert.equal(empty.container.querySelector('.decision-notice'), null);
  } finally {
    await empty.cleanup();
  }
  for (const catalog of [en, ko]) {
    for (const key of ['decision.notice.text', 'decision.notice.open', 'decision.notice.later']) {
      assert.ok(typeof catalog[key] === 'string' && catalog[key] !== '', 'catalog lacks ' + key);
    }
    assert.doesNotMatch(catalog['decision.notice.text'], /\}(은|는|이|가|을|를|와|과|으로|로|의|에)/u, 'no particle right after a placeholder');
  }
  assert.match(appSource(), /<DecisionNotice\b/);
});

test('FR-DEC-009 AC-7: requests already there when the screen first reads the list raise nothing; each later one raises one notice', () => {
  const first = autoOpen.decisionArrivals(null, [row({ id: 'DR-0140' })]);
  assert.equal(first.arrived.length, 0, 'the first read only learns what is there');
  const second = autoOpen.decisionArrivals(first.seen, [row({ id: 'DR-0140' }), row({ id: 'DR-0141' }), row({ id: 'DR-0142', status: 'decided', deliveryState: 'waiting' })]);
  assert.equal(ids(second.arrived), 'DR-0141', 'only a new pending request arrives');
  const third = autoOpen.decisionArrivals(second.seen, [row({ id: 'DR-0140' }), row({ id: 'DR-0141' })]);
  assert.equal(third.arrived.length, 0, 'the same request never arrives twice');
  const plan = autoOpen.planDecisionArrivals([row({ id: 'DR-0143', requesterAlias: 'web-ui', title: 'A' }), row({ id: 'DR-0144', requesterAlias: 'api', title: 'B' })], {
    renderedSessionKeys: [], tabVisible: true, decisionWindowOpen: false, mobile: false,
  });
  assert.deepEqual(plan.notice, { id: 'DR-0144', session: 'api', title: 'B' }, 'one notice, for the newest request');
});

test('FR-DEC-009 AC-7 AC-8: the notice is not shown for a request whose window is open: none is raised for the request that opens by itself, and one is hidden while its request is open', () => {
  const fits = { renderedSessionKeys: ['key-a'], tabVisible: true, decisionWindowOpen: false, mobile: false, tabsOpen: false };
  const opened = autoOpen.planDecisionArrivals([row({ id: 'DR-0160', requesterSessionKey: 'key-a' })], fits);
  assert.deepEqual(opened.open, ['DR-0160']);
  assert.equal(opened.notice, null, 'the window that opened is the notice');
  // FR-DEC-020 AC-2 supersedes the second request waiting for a notice: the window that opened takes it as a tab.
  const second = autoOpen.planDecisionArrivals([row({ id: 'DR-0161', requesterSessionKey: 'key-a' }), row({ id: 'DR-0162', requesterSessionKey: 'key-a', requesterAlias: 'api', title: 'B' })], fits);
  assert.deepEqual(second.open, ['DR-0161', 'DR-0162']);
  assert.equal(second.notice, null, 'the newest request is a tab, so it is not announced again');
  const blocked = autoOpen.planDecisionArrivals([row({ id: 'DR-0163', requesterSessionKey: 'key-z' }), row({ id: 'DR-0164', requesterSessionKey: 'key-z', requesterAlias: 'api', title: 'B' })], fits);
  assert.deepEqual(blocked.open, []);
  assert.deepEqual(blocked.notice, { id: 'DR-0164', session: 'api', title: 'B' }, 'the newest request did not open, so it is still announced');

  const notice = { id: 'DR-0170', session: 'web-ui', title: 'A' };
  const rows = [row({ id: 'DR-0170' }), row({ id: 'DR-0171' })];
  assert.deepEqual(autoOpen.decisionNoticeToShow(notice, rows, []), notice);
  assert.deepEqual(autoOpen.decisionNoticeToShow(notice, rows, ['DR-0171']), notice, 'another request is open');
  assert.equal(autoOpen.decisionNoticeToShow(notice, rows, ['DR-0171', 'DR-0170']), null, 'its window is open');
  assert.equal(autoOpen.decisionNoticeToShow(notice, [row({ id: 'DR-0170', status: 'decided', deliveryState: 'waiting' })], []), null, 'no longer pending');
  assert.equal(autoOpen.decisionNoticeToShow(notice, [], []), null, 'not in the list');
  assert.equal(autoOpen.decisionNoticeToShow(null, rows, []), null);
});

test('FR-DEC-009 AC-8: a new request opens its window only when its terminal shows, the tab is visible, no decision window is open and the screen is not a phone', () => {
  const arrived = [row({ id: 'DR-0150', requesterSessionKey: 'key-a' })];
  const fits = { renderedSessionKeys: ['key-a'], tabVisible: true, decisionWindowOpen: false, mobile: false, tabsOpen: false };
  assert.deepEqual(autoOpen.planDecisionArrivals(arrived, fits).open, ['DR-0150']);
  for (const [name, change] of [
    ['terminal not shown', { renderedSessionKeys: ['key-z'] }],
    ['tab hidden', { tabVisible: false }],
    ['a decision window open', { decisionWindowOpen: true }],
    ['a phone', { mobile: true }],
  ] as const) {
    const plan = autoOpen.planDecisionArrivals(arrived, { ...fits, ...change });
    assert.deepEqual(plan.open, [], name + ' only notifies');
    assert.equal(plan.notice?.id, 'DR-0150', name + ' still notifies');
  }
  const two = autoOpen.planDecisionArrivals([row({ id: 'DR-0151', requesterSessionKey: 'key-a' }), row({ id: 'DR-0152', requesterSessionKey: 'key-a' })], fits);
  assert.deepEqual(two.open, ['DR-0151', 'DR-0152'], 'FR-DEC-020 AC-2: the first opens the window and the next is its tab');

  const tabs = [{ sessionKey: 'key-a' }, { sessionKey: 'key-b' }];
  assert.deepEqual(autoOpen.renderedSessionKeys({ viewMode: 'tab', activeTab: tabs[1], workspaceTabs: tabs }), ['key-b'], 'tab mode: the active tab');
  assert.deepEqual(autoOpen.renderedSessionKeys({ viewMode: 'grid', activeTab: tabs[1], workspaceTabs: tabs }), ['key-a', 'key-b'], 'grid mode: every visible cell');
  assert.deepEqual(autoOpen.renderedSessionKeys({ viewMode: 'tab', activeTab: null, workspaceTabs: tabs }), []);
  assert.match(appSource(), /useDecisionArrivals\(decisions\.rows, /);
  assert.match(appSource(), /tabVisible: document\.visibilityState === 'visible'/);
  assert.match(appSource(), /decisionWindowOpen: openDecisionIds\(\)\.length > 0 \|\| isDecisionListOpen\(\) \|\| decisionAddress\.id !== null/, 'an open request window, the list or a decision page counts as an open decision window');
  assert.match(appSource(), /mobile: isMobile \|\| isTouchInput/, 'a touch screen shows the window full screen, so it counts as a phone');
});

test('FR-DEC-009 AC-7 AC-8: the arrival hook raises nothing for the first render and the first list read, then once per new request', async () => {
  const calls: string[] = [];
  function Harness({ list }: { list: DecisionListSource[] }) {
    autoOpen.useDecisionArrivals(list, (arrived) => { calls.push(ids(arrived)); });
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const initial: DecisionListSource[] = [];
  try {
    await act(async () => { root.render(h(Harness, { list: initial })); });
    await act(async () => { root.render(h(Harness, { list: initial })); });
    await act(async () => { root.render(h(Harness, { list: [row({ id: 'DR-0160' })] })); });
    assert.deepEqual(calls, [], 'what the first read finds is only learned');
    await act(async () => { root.render(h(Harness, { list: [row({ id: 'DR-0160' }), row({ id: 'DR-0161' })] })); });
    await act(async () => { root.render(h(Harness, { list: [row({ id: 'DR-0160' }), row({ id: 'DR-0161' })] })); });
    assert.deepEqual(calls, ['DR-0161'], 'one call for the new request, none for a reread');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-009 AC-7: a request that arrives while the first list read is on its way raises a notice', async () => {
  let releaseFirst: (rows: DecisionListRow[]) => void = () => undefined;
  let calls = 0;
  const client = {
    list: () => {
      calls += 1;
      if (calls === 1) return new Promise<DecisionListRow[]>((resolve) => { releaseFirst = resolve; });
      return Promise.resolve([row({ id: 'DR-0170' }), row({ id: 'DR-0171' })] as DecisionListRow[]);
    },
  } as unknown as DecisionClient;
  const notified: string[] = [];
  function Harness() {
    const decisions = useDecisions(client);
    autoOpen.useDecisionArrivals(decisions.rows, (arrived) => { notified.push(ids(arrived)); }, decisions.namedBeforeFirstRead);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(Harness)); });
    assert.equal(calls, 1, 'the first read is on its way');
    // The agent files a request before that read answers; the broadcast comes first.
    await act(async () => { emit('decisions:changed', { id: 'DR-0171', pending: 2, created: true }); });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    await act(async () => { releaseFirst([]); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(notified.join('|'), 'DR-0171', 'the new request raises its notice; the one already there is only learned');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-009 AC-7: when the first list read fails, a request the next broadcast names still raises a notice', async () => {
  let calls = 0;
  const client = {
    list: () => {
      calls += 1;
      if (calls === 1) return Promise.reject(new Error('Failed to fetch'));
      return Promise.resolve([row({ id: 'DR-0180' }), row({ id: 'DR-0181' })] as DecisionListRow[]);
    },
  } as unknown as DecisionClient;
  const notified: string[] = [];
  function Harness() {
    const decisions = useDecisions(client);
    autoOpen.useDecisionArrivals(decisions.rows, (arrived) => { notified.push(ids(arrived)); }, decisions.namedBeforeFirstRead);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(Harness)); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(calls, 1, 'the first read failed');
    await act(async () => { emit('decisions:changed', { id: 'DR-0181', pending: 2, created: true }); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(notified.join('|'), 'DR-0181', 'the named request arrives; the one already there is only learned');
    await act(async () => { emit('decisions:changed', { id: 'DR-0181', pending: 2 }); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(notified.join('|'), 'DR-0181', 'the same request never arrives twice');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-009 AC-7: a broadcast during the first list read about a request already pending before the page loaded (a draft saved in another tab) raises no notice', async () => {
  let calls = 0;
  const existing = [row({ id: 'DR-0190' })];
  const client = {
    list: () => {
      calls += 1;
      if (calls === 1) return new Promise<DecisionListRow[]>(() => undefined);
      return Promise.resolve(existing as DecisionListRow[]);
    },
  } as unknown as DecisionClient;
  const notified: string[] = [];
  function Harness() {
    const decisions = useDecisions(client);
    autoOpen.useDecisionArrivals(decisions.rows, (arrived) => { notified.push(ids(arrived)); }, decisions.namedBeforeFirstRead);
    return null;
  }
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(Harness)); });
    assert.equal(calls, 1, 'the first read is on its way');
    // DR-0190 was pending before this page loaded; another tab saves its draft, so the server names it without created.
    await act(async () => { emit('decisions:changed', { id: 'DR-0190', pending: 1 }); await new Promise((resolve) => setTimeout(resolve, 0)); });
    assert.equal(calls, 2, 'the broadcast made the list read again');
    assert.equal(notified.join('|'), '', 'an old request is not a new arrival');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-010 AC-5 FR-DEC-009 AC-7: the full-screen decision surfaces sit above the phone full-screen views and below the windows, the notice in the toast band', () => {
  const zIndexOf = (path: string, selector: string): number => {
    const css = readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
      if (!match[1].split(',').map((part) => part.trim()).includes(selector)) continue;
      const value = match[2].match(/z-index:\s*(-?\d+)/)?.[1];
      if (value !== undefined) return Number(value);
    }
    assert.fail('no z-index for ' + selector + ' in ' + path);
  };
  const decision = '../../src/components/decision/DecisionWindow.css';
  const git = zIndexOf('../../src/components/Git/gitViewer.css', '.git-mobile');
  const todo = zIndexOf('../../src/components/Todo/TodoPanel.css', '.todo-panel--mobile');
  const drawer = zIndexOf('../../src/components/Workspace/Workspace.css', '.mobile-drawer');
  const windows = zIndexOf('../../src/components/dialog/WindowDialog.css', '.window-dialog-layer');
  const toast = zIndexOf('../../src/components/Messenger/Messenger.css', '.msgr-toast-host');
  for (const selector of ['.decision-surface-page', '.decision-surface-mobile']) {
    const surface = zIndexOf(decision, selector);
    assert.ok(surface > Math.max(git, todo, drawer), selector + ' ' + surface + ' is above the phone full-screen views (git ' + git + ', to-do ' + todo + ', drawer ' + drawer + ')');
    assert.ok(surface < windows, selector + ' ' + surface + ' is below the window layer ' + windows);
  }
  const notice = zIndexOf(decision, '.decision-notice');
  assert.ok(notice >= toast && notice < windows, 'the notice ' + notice + ' is in the toast band from ' + toast + ', below the window layer ' + windows);
  assert.ok(notice > zIndexOf(decision, '.decision-surface-page'), 'the notice draws over a full-screen decision');
});

test('FR-DEC-008 AC-6: a request opened instead of the list leads to the whole list, which then opens as a list', () => {
  try {
    listModel.openDecisionList([row({ id: 'DR-0035' }), row({ id: 'DR-0036', status: 'decided', deliveryState: 'waiting' })]);
    assert.equal(listModel.isOpenedInsteadOfList('DR-0035'), true, 'the one pending request opened instead of the list');
    listModel.showAllDecisions('DR-0035');
    assert.equal(listModel.isDecisionListOpen(), true, 'the list opens though exactly one request is pending, so the waiting delivery and Close without deciding are reachable');
    assert.equal(store.openDecisionIds().includes('DR-0035'), false, 'the request makes way for the list');
    assert.equal(listModel.isOpenedInsteadOfList('DR-0035'), false);
    listModel.closeDecisionList();
    store.openDecision('DR-0037');
    assert.equal(listModel.isOpenedInsteadOfList('DR-0037'), false, 'a request opened another way is not');
  } finally {
    listModel.closeDecisionList();
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-008 AC-8: the decisions button brings the open list in front of the decision windows, one pending request or more', async () => {
  const dialogStack = await import('../../src/components/dialog/dialogStack.ts');
  const front = () => dialogStack.getDialogStackEntries('modeless').at(-1)?.dialogId;
  listModel.openDecisionList([row({ id: 'DR-0040' }), row({ id: 'DR-0041' })]);
  const unregisterList = dialogStack.registerDialogStackEntry({ token: 'ac8-list', dialogId: store.DECISION_LIST_DIALOG_ID, mode: 'modeless' });
  const unregisterWindow = dialogStack.registerDialogStackEntry({ token: 'ac8-window', dialogId: store.DECISION_WINDOW_DIALOG_ID, mode: 'modeless' });
  try {
    assert.equal(front(), store.DECISION_WINDOW_DIALOG_ID, 'the decision window stands over the list');
    listModel.openDecisionList([row({ id: 'DR-0040' }), row({ id: 'DR-0041' })]);
    assert.equal(front(), store.DECISION_LIST_DIALOG_ID, 'the list comes to the front');
    assert.equal(store.isDecisionListInFront(), true, 'and stands over the decision screens of a phone');

    dialogStack.raiseDialogById(store.DECISION_WINDOW_DIALOG_ID, 'modeless');
    listModel.openDecisionList([row({ id: 'DR-0040' })]);
    assert.equal(front(), store.DECISION_LIST_DIALOG_ID, 'one pending request raises the open list too');
    assert.equal(listModel.isDecisionListOpen(), true);
    assert.equal(store.openDecisionIds().includes('DR-0040'), false, 'AC-6 does not open the one request in place of the open list');
  } finally {
    unregisterWindow();
    unregisterList();
    listModel.closeDecisionList();
    for (const id of store.openDecisionIds()) store.closeDecision(id);
  }
});

test('FR-DEC-008 AC-9: every row shows its request id as a pill before the title', async () => {
  const { container, cleanup } = await render(h(DecisionList, { rows, workspaceId: null, client: fakeListClient(), nowMs: NOW }));
  try {
    for (const source of rows) {
      const title = rowEl(container, source.id)?.querySelector('.decision-list-title');
      const pill = title?.querySelector('.ui-chip.decision-list-id');
      assert.equal(pill?.textContent, source.id, 'the row of ' + source.id + ' names its id');
      assert.equal(title?.firstElementChild === pill, true, 'the pill stands before the title text');
    }
  } finally {
    await cleanup();
  }
});
