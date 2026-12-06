// FR-DEC-019: Send all in the decision list, rendered under jsdom with a fake batch client: the button and row marks,
// the confirm screen, Send, the progress, Stop the rest, the result screen and the delivery bar link.
import test from 'node:test';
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
  row({ id: 'h1', deliveryState: 'waiting', deliveryReason: 'SESSION_BUSY', batchAction: 'insert-now', batchExclusion: null }),
  row({ id: 'h2', deliveryState: 'waiting', deliveryReason: 'SESSION_BUSY', batchAction: 'insert-now', batchExclusion: null }),
  row({ id: 'f1', deliveryState: 'failed', deliveryFailureCode: 'PASTE_NOT_ACCEPTED', batchAction: 'retry', batchExclusion: null, requesterAlias: 'web-ui' }),
  row({ id: 's1', deliveryState: 'waiting', deliveryReason: null, batchAction: null, batchExclusion: 'TYPING_SOON' }),
];

const planItem = (fields: Partial<DecisionBatchPlanItem> & { id: string }): DecisionBatchPlanItem => ({
  title: 'Title ' + fields.id, targetSessionKey: 'key-a', decidedAt: ago(600_000), waitingSince: ago(300_000), state: 'waiting', reason: 'SESSION_BUSY',
  failure: null, action: 'insert-now', exclusion: null, firstLine: 'First line of ' + fields.id, ...fields,
});
const plan: DecisionBatchPlanItem[] = [
  planItem({ id: 'h1', decidedAt: ago(600_000) }),
  planItem({ id: 'h2', decidedAt: ago(500_000), waitingSince: ago(20_000) }),
  planItem({ id: 'f1', targetSessionKey: 'key-b', decidedAt: ago(550_000), state: 'failed', reason: null, failure: 'PASTE_NOT_ACCEPTED', action: 'retry' }),
  planItem({ id: 's1', targetSessionKey: 'key-s', reason: null, action: null, exclusion: 'TYPING_SOON' }),
];

type Status = DecisionBatchView['items'][number]['status'];
const batchView = (statuses: Array<[string, string, Status, string | null]>, done: boolean): DecisionBatchView => ({
  id: 'batch-1', startedAt: ago(1000), done, stopped: false, excluded: [{ id: 's1', exclusion: 'TYPING_SOON' }],
  items: statuses.map(([id, sessionKey, status, note], index) => ({
    id, sessionKey, order: index + 1, action: id === 'f1' ? 'retry' : 'insert-now', status, note: note as never,
    failure: status === 'failed' ? 'PASTE_NOT_ACCEPTED' : null, reason: null, deliveredAt: status === 'delivered' ? ago(500) : null,
  })),
});

function fakeClient(progress: DecisionBatchView[]) {
  const calls: Array<[string, ...unknown[]]> = [];
  const queue = [...progress];
  const client: DecisionBatchClient = {
    plan: async () => ({ ok: true, plan }),
    start: async (ids, modes) => { calls.push(['start', ids, modes]); return { ok: true, batch: queue.shift() as DecisionBatchView }; },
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

async function mount(element: React.ReactElement) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => { root.render(element); });
  return {
    host,
    rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); },
    unmount: async () => { await act(async () => { root.unmount(); }); host.remove(); },
  };
}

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
  assert.ok(mark('h1').includes(msg('decision.batch.mark.held', { reason: msg('decision.batch.holdShort.SESSION_BUSY') })), mark('h1'));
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
  assert.ok(textOf(lineOf('h1')?.querySelector('.decision-batch-action')).includes(msg('decision.delivery.action.insertNow')));
  assert.ok(textOf(lineOf('f1')?.querySelector('.decision-batch-action')).includes(msg('decision.delivery.action.retry')));
  assert.equal(textOf(lineOf('h1')?.querySelector('.decision-batch-first-line')), 'First line of h1');
  assert.equal(lineOf('h1')?.querySelector('.decision-batch-just-held'), null);
  assert.equal(textOf(lineOf('h2')?.querySelector('.decision-batch-just-held')), msg('decision.batch.justHeld'));
  const excluded = view.host.querySelector('details.decision-batch-excluded');
  assert.ok(excluded && !(excluded as HTMLDetailsElement).open, 'the excluded results are folded');
  assert.ok(textOf(excluded).includes(msg('decision.batch.exclusion.TYPING_SOON')));
  // AC-4: a session with two results offers the two ways, after the previous one by default.
  const modes = [...groups[0].querySelectorAll('input[type="radio"]')] as HTMLInputElement[];
  assert.equal(modes.length, 2);
  assert.equal(modes.find((input) => input.checked)?.value, 'after-previous');
  assert.equal(groups[1].querySelectorAll('input[type="radio"]').length, 0, 'one result, no choice');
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

  // AC-5: Send starts one batch with the checked results in decided order and the mode of the session that sends two.
  await click(view.host.querySelector('.decision-batch-send'));
  assert.deepEqual(calls.find((call) => call[0] === 'start'), ['start', ['h1', 'h2', 'f1'], { 'key-a': 'after-previous' }]);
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
    id: 'h1', state: 'waiting', targetSessionKey: 'key-a', enter: true, reason: 'SESSION_BUSY', reasons: ['SESSION_BUSY'], waitingSince: ago(60_000), elapsedMs: 60_000,
    insertNowEmphasised: true, failure: null, deliveredAt: null, text: 'x', actions: ['insert-now', 'copy-text'],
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
