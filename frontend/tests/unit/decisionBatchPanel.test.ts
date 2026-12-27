// FR-DEC-019: Send all in the decision list, rendered under jsdom with a fake batch client: the button and row marks,
// the confirm screen, Send, the progress, Stop the rest, the result screen and the delivery bar link.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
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
const { DecisionList } = await import('../../src/components/decision/DecisionList.tsx');
const { DecisionDeliveryBanner } = await import('../../src/components/decision/DecisionDeliveryBanner.tsx');
const store = await import('../../src/components/decision/decisionWindowStore.ts');
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;
type DecisionBatchClient = import('../../src/components/decision/decisionBatchModel.ts').DecisionBatchClient;
type DecisionBatchPlanItem = import('../../src/components/decision/decisionBatchModel.ts').DecisionBatchPlanItem;
type DecisionBatchView = import('../../src/components/decision/decisionBatchModel.ts').DecisionBatchView;
type DecisionDeliveryView = import('../../src/components/decision/decisionModel.ts').DecisionDeliveryView;

const h = React.createElement;
const NOW = Date.now();
const ago = (ms: number) => new Date(NOW - ms).toISOString();

const row = (fields: Partial<DecisionListSource> & { id: string }): DecisionListSource => ({
  title: 'Title ' + fields.id, status: 'decided', requesterAlias: 'api-server', createdAt: ago(900_000), decidedAt: ago(600_000), itemCount: 1, ...fields,
});
const rows: DecisionListSource[] = [
  row({ id: 'h1', deliveryState: 'failed', deliveryFailureCode: 'INPUT_BUSY', batchAction: 'retry', batchExclusion: null }),
  row({ id: 'h2', deliveryState: 'failed', deliveryFailureCode: 'INPUT_BUSY', batchAction: 'retry', batchExclusion: null }),
  row({ id: 'f1', deliveryState: 'failed', deliveryFailureCode: 'PASTE_NOT_ACCEPTED', batchAction: 'retry', batchExclusion: null, requesterAlias: 'web-ui' }),
  row({ id: 's1', deliveryState: 'waiting', deliveryReason: null, batchAction: null, batchExclusion: 'TYPING_SOON' }),
  row({ id: 'c1', deliveryState: 'waiting', deliveryReason: 'AWAITING_INPUT', batchAction: null, batchExclusion: 'AWAITING_INPUT' }),
];

const planItem = (fields: Partial<DecisionBatchPlanItem> & { id: string }): DecisionBatchPlanItem => ({
  title: 'Title ' + fields.id, targetSessionKey: 'key-a', decidedAt: ago(600_000), waitingSince: ago(300_000), state: 'failed', reason: null,
  failure: 'INPUT_BUSY', action: 'retry', exclusion: null, firstLine: 'First line of ' + fields.id, ...fields,
});
const plan: DecisionBatchPlanItem[] = [
  planItem({ id: 'h1', decidedAt: ago(600_000) }),
  planItem({ id: 'h2', decidedAt: ago(500_000), waitingSince: ago(20_000) }),
  planItem({ id: 'f1', targetSessionKey: 'key-b', decidedAt: ago(550_000), state: 'failed', reason: null, failure: 'PASTE_NOT_ACCEPTED', action: 'retry' }),
  planItem({ id: 's1', targetSessionKey: 'key-s', state: 'waiting', failure: null, action: null, exclusion: 'TYPING_SOON' }),
];

type Status = DecisionBatchView['items'][number]['status'];
const batchView = (statuses: Array<[string, string, Status, string | null]>, done: boolean): DecisionBatchView => ({
  id: 'batch-1', startedAt: ago(1000), done, stopped: false, excluded: [{ id: 's1', exclusion: 'TYPING_SOON' }],
  items: statuses.map(([id, sessionKey, status, note], index) => ({
    id, sessionKey, order: index + 1, action: 'retry', status, note: note as never,
    failure: status === 'failed' ? 'PASTE_NOT_ACCEPTED' : null, reason: null, deliveredAt: status === 'delivered' ? ago(500) : null,
  })),
});

function fakeClient(progress: DecisionBatchView[]) {
  const calls: Array<[string, ...unknown[]]> = [];
  const queue = [...progress];
  const client: DecisionBatchClient = {
    plan: async () => ({ ok: true, plan, running: [] }),
    start: async (ids) => { calls.push(['start', ids]); return { ok: true, batch: queue.shift() as DecisionBatchView }; },
    get: async (id) => { calls.push(['get', id]); return { ok: true, batch: (queue.length > 1 ? queue.shift() : queue[0]) as DecisionBatchView }; },
    stop: async (id) => { calls.push(['stop', id]); return { ok: true, batch: { ...(queue[0] as DecisionBatchView), stopped: true } }; },
    retry: async (id) => { calls.push(['retry', id]); return { ok: true }; },
    text: async (id) => { calls.push(['text', id]); return 'Full text of ' + id; },
    targets: async () => [
      { sessionKey: 'key-a', alias: 'api-server', agentKind: 'claude', cwd: '/work/api', workspaceId: 'w' },
      { sessionKey: 'key-b', alias: 'web-ui', agentKind: 'codex', cwd: '/work/web', workspaceId: 'w' },
    ],
  };
  return { client, calls };
}

/** What a test left mounted when it failed early; unmounted after each test so no timer of it outlives the test. */
const live = new Set<() => Promise<void>>();

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  const unmount = async () => {
    if (!live.delete(unmount)) return;
    await act(async () => { root.unmount(); });
    host.remove();
  };
  live.add(unmount);
  return {
    host,
    rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); },
    unmount,
  };
}

afterEach(async () => {
  for (const unmount of [...live]) await unmount();
  // A Send all request no list took (the store test below) would open the next test's list on its confirm screen.
  const pending = store.decisionBatchRequest();
  if (pending !== null) store.takeDecisionBatchRequest(pending.n);
});

const settle = async () => { for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const click = async (element: Element | null | undefined) => {
  assert.ok(element, 'the element to click exists');
  await act(async () => { (element as HTMLElement).click(); });
  await settle();
};
const textOf = (element: Element | null | undefined) => (element?.textContent ?? '').replace(/\s+/g, ' ').trim();

test('FR-DEC-019 AC-1 AC-2 the waiting delivery group shows Send all with the included count and each row its delivery mark; no includable result, no button', async () => {
  const { client } = fakeClient([]);
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) }, nowMs: NOW, batch: { client } }));
  const button = view.host.querySelector('.decision-batch-send-all');
  assert.equal(textOf(button), msg('decision.batch.sendAll', { count: 3 }));
  assert.equal(button?.closest('section')?.querySelector('.decision-list-group-title')?.textContent?.includes(msg('decision.list.group.waitingDelivery')), true, 'on the waiting delivery group header');
  const mark = (id: string) => textOf(view.host.querySelector('[data-decision-row="' + id + '"] .decision-list-delivery'));
  assert.ok(mark('c1').includes(msg('decision.batch.mark.held', { reason: msg('decision.batch.holdShort.AWAITING_INPUT') })), mark('c1'));
  assert.ok(mark('f1').includes(msg('decision.batch.mark.failed', { failure: msg('decision.batch.failureShort.PASTE_NOT_ACCEPTED') })), mark('f1'));
  assert.ok(mark('s1').includes(msg('decision.batch.mark.soon')), mark('s1'));
  await view.rerender(h(DecisionList, { rows: rows.filter((entry) => entry.batchAction == null), workspaceId: null, client: { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) }, nowMs: NOW, batch: { client } }));
  assert.equal(view.host.querySelector('.decision-batch-send-all'), null, 'nothing to send, no button');
  await view.unmount();
});

test('FR-DEC-019 AC-1 on a phone the button sits in a bar at the bottom of the list instead of the group header', async () => {
  const { client } = fakeClient([]);
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) }, nowMs: NOW, batch: { client }, phone: true }));
  const bar = view.host.querySelector('.decision-list-batch-bar');
  assert.ok(bar, 'the bottom bar is there');
  assert.equal(textOf(bar?.querySelector('.decision-batch-send-all')), msg('decision.batch.sendAll', { count: 3 }));
  assert.equal(view.host.querySelectorAll('.decision-batch-send-all').length, 1, 'one button only');
  await view.unmount();
});

test('FR-DEC-019 AC-3 AC-4 AC-5 AC-6 AC-8 confirm, send, progress, stop and the result screen', async () => {
  const running = batchView([['h1', 'key-a', 'typing', null], ['h2', 'key-a', 'queued', null], ['f1', 'key-b', 'delivered', null]], false);
  const finished = batchView([['h1', 'key-a', 'delivered', null], ['h2', 'key-a', 'left-waiting', 'STOPPED'], ['f1', 'key-b', 'failed', null]], true);
  const { client, calls } = fakeClient([running, finished]);
  const went: string[] = [];
  const listClient = { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) };
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: listClient, nowMs: NOW, batch: { client, pollMs: 0, onGoToTerminal: (key: string) => went.push(key) } }));
  await click(view.host.querySelector('.decision-batch-send-all'));

  // AC-3: the confirm screen in the same window, its title focused, grouped by target session.
  const title = view.host.querySelector('.decision-batch-title');
  assert.ok(title, 'the confirm screen replaced the list');
  assert.equal(view.host.querySelector('.decision-list-rows'), null, 'the list rows are gone while confirming');
  assert.equal(document.activeElement, title, 'the title takes the focus');
  assert.ok(textOf(title).includes('3') && textOf(title).includes('2'), textOf(title));
  const groups = [...view.host.querySelectorAll('.decision-batch-group')];
  assert.deepEqual(groups.map((group) => group.getAttribute('data-session-key')), ['key-a', 'key-b']);
  assert.ok(textOf(groups[0].querySelector('.decision-batch-session')).includes('api-server'));
  assert.ok(textOf(groups[0].querySelector('.decision-batch-session')).includes('/work/api'));
  const lineOf = (id: string) => view.host.querySelector('[data-batch-item="' + id + '"]');
  assert.equal(textOf(lineOf('h1')?.querySelector('.decision-batch-order')), '1');
  assert.equal(textOf(lineOf('h2')?.querySelector('.decision-batch-order')), '2');
  assert.ok(textOf(lineOf('f1')?.querySelector('.decision-batch-action')).includes(msg('decision.delivery.action.retry')));
  assert.equal(textOf(lineOf('h1')?.querySelector('.decision-batch-first-line')), 'First line of h1');
  const excluded = view.host.querySelector('details.decision-batch-excluded');
  assert.ok(excluded && !(excluded as HTMLDetailsElement).open, 'the excluded results are folded');
  assert.ok(textOf(excluded).includes(msg('decision.batch.exclusion.TYPING_SOON')));
  // AC-4: the results of a session go in one after another; there is no way to choose.
  assert.equal(view.host.querySelectorAll('input[type="radio"]').length, 0);
  // Unchecking a line changes what Send counts; AC-8: Send has no keyboard shortcut.
  const send = view.host.querySelector('.decision-batch-send') as HTMLButtonElement;
  assert.equal(textOf(send), msg('decision.batch.send', { count: 3 }));
  assert.equal(send.getAttribute('accesskey'), null);
  assert.equal(send.getAttribute('aria-keyshortcuts'), null);
  await click(lineOf('h2')?.querySelector('input[type="checkbox"]'));
  assert.equal(textOf(send), msg('decision.batch.send', { count: 2 }));
  await click(lineOf('h2')?.querySelector('input[type="checkbox"]'));
  // Escape goes back to the list, and Send all opens the confirm screen again.
  await act(async () => { view.host.querySelector('.decision-batch')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  await settle();
  assert.ok(view.host.querySelector('.decision-list-rows'), 'Escape returns to the list');
  await click(view.host.querySelector('.decision-batch-send-all'));

  // AC-5: Send starts one batch with the checked results in decided order.
  await click(view.host.querySelector('.decision-batch-send'));
  assert.deepEqual(calls.find((call) => call[0] === 'start'), ['start', ['h1', 'h2', 'f1']]);
  const shown = view.host.querySelector('.decision-batch');
  assert.ok(shown, 'the batch screen stays');
  await settle();
  // AC-6: the result screen: the summary is an alert since one failed; the failed session comes first.
  const summary = view.host.querySelector('.decision-batch-summary');
  assert.equal(summary?.getAttribute('role'), 'alert');
  assert.ok(textOf(summary).includes(msg('decision.batch.summary.delivered', { count: 1 })), textOf(summary));
  assert.ok(textOf(summary).includes(msg('decision.batch.summary.failed', { count: 1 })), textOf(summary));
  const resultGroups = [...view.host.querySelectorAll('.decision-batch-group')].map((group) => group.getAttribute('data-session-key'));
  assert.deepEqual(resultGroups, ['key-b', 'key-a']);
  assert.ok(textOf(lineOf('h2')).includes(msg('decision.batch.note.STOPPED')), textOf(lineOf('h2')));
  await click(lineOf('f1')?.querySelector('.decision-batch-retry'));
  assert.ok(calls.some((call) => call[0] === 'retry' && call[1] === 'f1'), 'Retry on the failed line');
  assert.ok(lineOf('f1')?.querySelector('.decision-batch-choose'), 'Choose another session on the failed line');
  assert.ok(lineOf('f1')?.querySelector('.decision-batch-copy'), 'Copy text on the failed line');
  await click(lineOf('h1')?.querySelector('.decision-batch-go'));
  assert.deepEqual(went, ['key-a'], 'Go to terminal on a typed line');
  await click(view.host.querySelector('.decision-batch-done'));
  assert.ok(view.host.querySelector('.decision-list-rows'), 'Done returns to the list');
  await view.unmount();
});

test('FR-DEC-019 AC-5 Stop the rest asks the server to stop the batch while it runs', async () => {
  const running = batchView([['h1', 'key-a', 'typing', null], ['h2', 'key-a', 'queued', null]], false);
  const { client, calls } = fakeClient([running, running]);
  const listClient = { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) };
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: listClient, nowMs: NOW, batch: { client, pollMs: 60_000 } }));
  await click(view.host.querySelector('.decision-batch-send-all'));
  await click(view.host.querySelector('.decision-batch-send'));
  const progress = view.host.querySelector('.decision-batch-progress');
  assert.equal(progress?.getAttribute('role'), 'status');
  const line = view.host.querySelector('[data-batch-item="h1"]');
  assert.equal(line?.getAttribute('data-batch-status'), 'typing');
  assert.ok(textOf(line).includes(msg('decision.batch.status.typing')));
  assert.ok(textOf(view.host.querySelector('[data-batch-item="h2"]')).includes(msg('decision.batch.status.queued')));
  await click(view.host.querySelector('.decision-batch-stop'));
  assert.deepEqual(calls.find((call) => call[0] === 'stop'), ['stop', 'batch-1']);
  await view.unmount();
});

test('FR-DEC-019 AC-7 the delivery bar links to Send all when another result waits, and opens the confirm screen with this request first', async () => {
  const delivery: DecisionDeliveryView = {
    id: 'h1', state: 'waiting', targetSessionKey: 'key-a', enter: true, reason: 'AWAITING_INPUT', reasons: ['AWAITING_INPUT'], waitingSince: ago(60_000), elapsedMs: 60_000,
    enterNotPressed: false, failure: null, deliveredAt: null, text: 'x', actions: ['copy-text', 'choose-session'],
  };
  const opened: number[] = [];
  const props = {
    delivery, elapsedMs: 60_000, deliveredAtLabel: null, busy: false, error: null, targetGone: false, targetAlias: 'api-server', targets: null, focusTitle: false,
    onAction: async () => true, onReadTargets: () => undefined,
  };
  const view = await mount(h(DecisionDeliveryBanner, { ...props, sendWithOthers: { count: 2, onOpen: () => opened.push(1) } }));
  const link = view.host.querySelector('.decision-batch-link');
  assert.equal(textOf(link), en['decisionBatch.link.sendWithOthers.other'].replace('{count}', '2'));
  await click(link);
  assert.deepEqual(opened, [1]);
  await view.rerender(h(DecisionDeliveryBanner, { ...props, sendWithOthers: { count: 0, onOpen: () => opened.push(1) } }));
  assert.equal(view.host.querySelector('.decision-batch-link'), null, 'no other result, no link');
  await view.unmount();

  // The store opens the list on its confirm screen, starting from this request.
  store.openDecisionBatch('h1');
  assert.equal(store.isDecisionListOpen(), true);
  assert.equal(store.decisionBatchRequest()?.firstId, 'h1');
});

test('FR-DEC-019 AC-8 every Send all string is in both catalogs under the same keys', () => {
  const keys = Object.keys(en).filter((key) => key.startsWith('decision.batch.'));
  assert.ok(keys.length > 20, 'the batch strings are in the en catalog');
  for (const key of keys) {
    const plural = /\.(one|other)$/.test(key);
    if (plural && key.endsWith('.one')) continue;
    assert.ok(typeof ko[key] === 'string' && ko[key] !== '', 'ko lacks ' + key);
  }
});

const listClientStub = { listAll: async () => [], dismiss: async () => ({ ok: false as const, code: 'x', message: 'x' }) };

/** A client whose progress reads answer in turn from a script, the last answer repeating; the plan may carry running batches. */
function scriptedClient(options: { planItems?: DecisionBatchPlanItem[]; running?: DecisionBatchView[]; start?: DecisionBatchView; reads: Array<'reject' | { ok: false; code: string } | DecisionBatchView> }) {
  const calls: Array<[string, ...unknown[]]> = [];
  const reads = [...options.reads];
  const base = fakeClient([]).client;
  const client: DecisionBatchClient = {
    ...base,
    plan: async () => ({ ok: true, plan: options.planItems ?? plan, running: options.running ?? [] }),
    start: async (ids) => { calls.push(['start', ids]); return { ok: true, batch: options.start as DecisionBatchView }; },
    get: async (id) => {
      calls.push(['get', id]);
      const next = reads.length > 1 ? reads.shift() : reads[0];
      if (next === 'reject') throw new Error('network down');
      if (next !== undefined && 'ok' in next) return { ...next, message: next.code };
      return { ok: true, batch: next as DecisionBatchView };
    },
    stop: async (id) => { calls.push(['stop', id]); return { ok: true, batch: { ...(options.running?.[0] ?? options.start) as DecisionBatchView, stopped: true } }; },
  };
  return { client, calls };
}

test('FR-DEC-019 AC-5 a failed progress read is read again, and the batch still reaches its result screen', async () => {
  const running = batchView([['h1', 'key-a', 'typing', null]], false);
  const finished = batchView([['h1', 'key-a', 'delivered', null]], true);
  const { client, calls } = scriptedClient({ start: running, reads: [{ ok: false, code: 'HTTP_500' }, 'reject', running, finished] });
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: listClientStub, nowMs: NOW, batch: { client, pollMs: 0 } }));
  await click(view.host.querySelector('.decision-batch-send-all'));
  await click(view.host.querySelector('.decision-batch-send'));
  for (let i = 0; i < 10 && view.host.querySelector('[data-batch-stage="done"]') === null; i += 1) await settle();
  assert.ok(view.host.querySelector('[data-batch-stage="done"]'), 'the reads go on after a refusal and a network failure: ' + calls.filter((call) => call[0] === 'get').length + ' reads');
  await view.unmount();
});

test('FR-DEC-019 AC-5 a batch the server no longer knows says the server restarted and leads back to the list; the List link works while it runs', async () => {
  const running = batchView([['h1', 'key-a', 'typing', null], ['h2', 'key-a', 'queued', null]], false);
  const lost = scriptedClient({ start: running, reads: [{ ok: false, code: 'DECISION_BATCH_NOT_FOUND' }] });
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: listClientStub, nowMs: NOW, batch: { client: lost.client, pollMs: 0 } }));
  await click(view.host.querySelector('.decision-batch-send-all'));
  await click(view.host.querySelector('.decision-batch-send'));
  await settle();
  const notice = view.host.querySelector('.decision-batch-lost');
  assert.ok(notice, 'the lost batch is said');
  assert.equal(notice?.getAttribute('role'), 'alert');
  assert.equal(textOf(notice), msg('apiError.DECISION_BATCH_NOT_FOUND'));
  const reads = lost.calls.filter((call) => call[0] === 'get').length;
  await settle();
  assert.equal(lost.calls.filter((call) => call[0] === 'get').length, reads, 'a lost batch is not read again');
  await click(view.host.querySelector('.decision-batch-back'));
  assert.ok(view.host.querySelector('.decision-list-rows'), 'back to the list');
  await view.unmount();

  const slow = scriptedClient({ start: running, reads: [running] });
  const again = await mount(h(DecisionList, { rows, workspaceId: null, client: listClientStub, nowMs: NOW, batch: { client: slow.client, pollMs: 60_000 } }));
  await click(again.host.querySelector('.decision-batch-send-all'));
  await click(again.host.querySelector('.decision-batch-send'));
  assert.ok(again.host.querySelector('[data-batch-stage="running"]'));
  await click(again.host.querySelector('.decision-batch-back'));
  assert.ok(again.host.querySelector('.decision-list-rows'), 'the List link leaves a running batch');
  await again.unmount();
});

test('FR-DEC-019 AC-9 rows a running batch has not typed are marked, left out of Send all, and View sending shows that batch with Stop the rest', async () => {
  const running = batchView([['h1', 'key-a', 'typing', null], ['h2', 'key-a', 'queued', null]], false);
  const sendingRows = rows.map((entry) => (entry.id === 'h1' || entry.id === 'h2' ? { ...entry, batchAction: null, batchExclusion: 'ALREADY_SENDING' as const } : entry));
  const { client, calls } = scriptedClient({ running: [running], reads: [running] });
  const view = await mount(h(DecisionList, { rows: sendingRows, workspaceId: null, client: listClientStub, nowMs: NOW, batch: { client, pollMs: 60_000 } }));
  const viewSending = view.host.querySelector('.decision-batch-view-running');
  assert.ok(viewSending, 'View sending is offered');
  assert.equal(textOf(view.host.querySelector('.decision-batch-send-all')), msg('decision.batch.sendAll', { count: 1 }), 'only f1 is left to send');
  assert.ok(textOf(view.host.querySelector('[data-decision-row="h1"] .decision-list-delivery')).includes(msg('decision.batch.mark.sending')));
  await click(viewSending);
  assert.ok(view.host.querySelector('[data-batch-stage="running"]'), 'the progress screen of the running batch');
  await click(view.host.querySelector('.decision-batch-stop'));
  assert.deepEqual(calls.find((call) => call[0] === 'stop'), ['stop', 'batch-1']);
  await view.unmount();
});

test('FR-DEC-019 AC-3 AC-9 the confirm screen names a sending still running and opens it; the agent-not-in-front and already-sending results are excluded with what to do', async () => {
  const running = batchView([['h9', 'key-c', 'typing', null]], false);
  const planItems = [
    ...plan,
    planItem({ id: 'n1', targetSessionKey: 'key-n', state: 'waiting', failure: null, reason: 'AGENT_NOT_FOREGROUND', action: null, exclusion: 'AGENT_NOT_FOREGROUND' as never }),
    planItem({ id: 'r1', targetSessionKey: 'key-c', action: null, exclusion: 'ALREADY_SENDING' as never }),
    planItem({ id: 'c1', targetSessionKey: 'key-c', state: 'waiting', failure: null, reason: 'AWAITING_INPUT', action: null, exclusion: 'AWAITING_INPUT' }),
    planItem({ id: 'v1', targetSessionKey: 'key-c', state: 'waiting', failure: null, reason: 'SUBAGENT_VIEW', action: null, exclusion: 'SUBAGENT_VIEW' }),
  ];
  const { client } = scriptedClient({ planItems, running: [running], reads: [running] });
  const went: string[] = [];
  const view = await mount(h(DecisionList, { rows, workspaceId: null, client: listClientStub, nowMs: NOW, batch: { client, pollMs: 60_000, onGoToTerminal: (key: string) => went.push(key) } }));
  await click(view.host.querySelector('.decision-batch-send-all'));
  const excluded = view.host.querySelector('.decision-batch-excluded');
  const line = (id: string) => excluded?.querySelector('[data-batch-item="' + id + '"]');
  assert.ok(line('n1')?.querySelector('.decision-batch-open'), 'a result whose agent is not in front can be opened');
  assert.ok(textOf(line('n1')).includes(msg('decision.batch.exclusion.AGENT_NOT_FOREGROUND')), textOf(line('n1')));
  assert.ok(textOf(line('r1')).includes(msg('decision.batch.exclusion.ALREADY_SENDING')), textOf(line('r1')));
  for (const [id, exclusion] of [['c1', 'AWAITING_INPUT'], ['v1', 'SUBAGENT_VIEW']]) {
    assert.ok(textOf(line(id)).includes(msg('decision.batch.exclusion.' + exclusion)), textOf(line(id)));
    await click(line(id)?.querySelector('.decision-batch-go'));
  }
  assert.deepEqual(went, ['key-c', 'key-c'], 'the terminal is where the prompt is answered');
  const notice = view.host.querySelector('.decision-batch-running');
  assert.ok(notice, 'the running sending is named');
  await click(notice?.querySelector('.decision-batch-view'));
  assert.ok(view.host.querySelector('[data-batch-stage="running"]'), 'and opened');
  await view.unmount();
});

test('FR-DEC-019 AC-3 with This workspace only on, the confirm screen holds only that workspace\'s results, the ones Send all counts', async () => {
  const scoped = rows.map((entry) => ({ ...entry, workspaceId: entry.id === 'h2' ? 'w2' : 'w1' }));
  const { client } = scriptedClient({ reads: [] });
  const view = await mount(h(DecisionList, { rows: scoped, workspaceId: 'w1', client: listClientStub, nowMs: NOW, batch: { client } }));
  await click(view.host.querySelector('.decision-list-filter'));
  assert.equal(textOf(view.host.querySelector('.decision-batch-send-all')), msg('decision.batch.sendAll', { count: 2 }));
  await click(view.host.querySelector('.decision-batch-send-all'));
  assert.ok(view.host.querySelector('[data-batch-item="h1"]'));
  assert.equal(view.host.querySelector('[data-batch-item="h2"]') === null, true, 'the other workspace\'s result is not on the confirm screen');
  assert.equal(textOf(view.host.querySelector('.decision-batch-send')), msg('decision.batch.send', { count: 2 }));
  await view.unmount();
});

test('FR-DEC-019 AC-7 Send all from a delivery bar brings the list in front of the decision windows, on a phone too', async () => {
  const dialogStack = await import('../../src/components/dialog/dialogStack.ts');
  const unregisterList = dialogStack.registerDialogStackEntry({ token: 'list-token', dialogId: 'decision-list', mode: 'modeless' });
  const unregisterWindow = dialogStack.registerDialogStackEntry({ token: 'window-token', dialogId: store.decisionWindowDialogId('h1'), mode: 'modeless' });
  store.openDecisionBatch('h1');
  assert.equal(dialogStack.getDialogStackEntries('modeless').at(-1)?.dialogId, 'decision-list', 'the list window comes to the front');
  unregisterList();
  unregisterWindow();

  const { DecisionListWindow } = await import('../../src/components/decision/DecisionWindow.tsx');
  const { client } = scriptedClient({ reads: [] });
  const phone = await mount(h(DecisionListWindow, { surface: 'mobile', rows, workspaceId: null, client: listClientStub, onClose: () => undefined, batch: { client } }));
  await settle();
  const surface = () => phone.host.querySelector('.decision-surface');
  assert.equal(surface()?.classList.contains('decision-surface-front'), true, 'the phone list stands over the decision screens');
  await act(async () => { store.openDecision('h1'); });
  assert.equal(surface()?.classList.contains('decision-surface-front'), false, 'a decision opened afterwards comes over it again');
  await phone.unmount();
});

test('FR-DEC-019 AC-10 opening a decision whose window is already open brings that window in front of the list', async () => {
  const dialogStack = await import('../../src/components/dialog/dialogStack.ts');
  store.openDecision('h7');
  const unregisterWindow = dialogStack.registerDialogStackEntry({ token: 'h7-token', dialogId: store.decisionWindowDialogId('h7'), mode: 'modeless' });
  const unregisterList = dialogStack.registerDialogStackEntry({ token: 'list-token-2', dialogId: 'decision-list', mode: 'modeless' });
  const front = () => dialogStack.getDialogStackEntries('modeless').at(-1)?.dialogId;
  try {
    store.openDecisionBatch('h7');
    assert.equal(front(), 'decision-list', 'Send all raised the list over the open window');
    store.openDecision('h7');
    assert.equal(front(), store.decisionWindowDialogId('h7'), 'Open on the batch screen raises the window already open');
    dialogStack.raiseDialogById('decision-list', 'modeless');
    store.openDecision('h7');
    assert.equal(front(), store.decisionWindowDialogId('h7'), 'and again when the list was raised by a click');
  } finally {
    unregisterList();
    unregisterWindow();
    store.closeDecision('h7');
  }
});
