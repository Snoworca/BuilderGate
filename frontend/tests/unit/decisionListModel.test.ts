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
        await click(container.querySelector('.decision-surface-bar .icon-button'));
        assert.equal(closed, 1);
      }
    } finally {
      await cleanup();
    }
  }
});
