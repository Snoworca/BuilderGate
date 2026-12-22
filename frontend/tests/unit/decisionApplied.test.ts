// FR-DEC-025 AC-9: the applied mark on decided rows of the decision list and the unapplied-only filter, drawn under
// jsdom with a fake list client (no network). Compares strings, numbers and booleans only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionList } = await import('../../src/components/decision/DecisionList.tsx');
const { decisionAppliedTimeText } = await import('../../src/components/decision/decisionListModel.ts');
type DecisionListSource = import('../../src/components/decision/decisionListModel.ts').DecisionListSource;
type DecisionListClient = import('../../src/components/decision/decisionListModel.ts').DecisionListClient;
type DecisionListRow = import('../../src/components/decision/decisionModel.ts').DecisionListRow;

const h = React.createElement;
const HOUR = 60 * 60 * 1000;
const NOW = Date.parse('2026-12-14T12:00:00.000Z');
const at = (msBeforeNow: number) => new Date(NOW - msBeforeNow).toISOString();

const KEYS = ['decision.list.unappliedOnly', 'decision.list.applied.mark', 'decision.list.applied.at', 'decision.list.notApplied.mark', 'decision.list.notApplied.title'] as const;

/** A catalog value; a missing key fails here instead of matching anything. */
function msg(key: string, params: Record<string, string> = {}): string {
  const value = en[key];
  assert.ok(typeof value === 'string' && value !== '', 'the catalog lacks ' + key);
  return Object.entries(params).reduce((text, [name, param]) => text.split('{' + name + '}').join(param), value);
}

function row(fields: Partial<DecisionListSource> & { id: string }): DecisionListSource {
  return {
    title: 'Title of ' + fields.id, status: 'pending', requesterAlias: 'api-server', createdAt: at(HOUR), itemCount: 1,
    stale: false, requesterAlive: true, pendingQuestions: 0, urlPath: '/?decision=' + fields.id,
    agentKind: 'claude', workspaceId: 'w1', workspaceName: 'Alpha', deliveryState: 'none', decidedAt: null, draftAnswered: 1,
    appliedAt: null, appliedNote: null,
    ...fields,
  };
}

const ROWS: DecisionListSource[] = [
  row({ id: 'DR-0001' }),
  row({ id: 'DR-0002', status: 'decided', deliveryState: 'delivered', decidedAt: at(3 * HOUR), appliedAt: at(2 * HOUR), appliedNote: 'Split the migration in two steps' }),
  row({ id: 'DR-0003', status: 'decided', deliveryState: 'delivered', decidedAt: at(4 * HOUR) }),
  row({ id: 'DR-0004', status: 'decided', deliveryState: 'waiting', decidedAt: at(5 * HOUR) }),
  row({ id: 'DR-0005', status: 'cancelled' }),
];

function fakeClient(unapplied: DecisionListSource[], failFirst = false) {
  const calls = { unapplied: 0, all: 0 };
  const client: DecisionListClient = {
    listAll: async () => { calls.all += 1; return ROWS as DecisionListRow[]; },
    listUnapplied: async () => {
      calls.unapplied += 1;
      if (failFirst && calls.unapplied === 1) throw new Error('list failed');
      return unapplied as DecisionListRow[];
    },
    dismiss: async () => ({ ok: false, code: 'x', message: 'x' }),
  } as unknown as DecisionListClient;
  return { client, calls };
}

async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  return { container, cleanup: async () => { await act(async () => { root.unmount(); }); container.remove(); } };
}

const rowEl = (container: Element, id: string) => container.querySelector('[data-decision-row="' + id + '"]');
const rowIds = (container: Element) => [...container.querySelectorAll('[data-decision-row]')].map((el) => el.getAttribute('data-decision-row')).join(',');

test('FR-DEC-025 AC-9 every label of the applied mark and the filter is a key of both catalogs', () => {
  for (const key of KEYS) {
    assert.equal(typeof en[key] === 'string' && en[key] !== '', true, 'en ' + key);
    assert.equal(typeof ko[key] === 'string' && ko[key] !== '', true, 'ko ' + key);
  }
});

test('FR-DEC-025 AC-9 a decided row shows an applied mark with its time and note, or a not-applied mark; other rows show none', async () => {
  const { client } = fakeClient([]);
  const { container, cleanup } = await render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW }));
  try {
    const applied = rowEl(container, 'DR-0002')?.querySelector('.decision-applied');
    assert.equal(applied?.classList.contains('is-applied'), true, 'DR-0002 is applied');
    assert.equal(applied?.querySelector('.decision-applied-label')?.textContent ?? '', msg('decision.list.applied.mark'));
    const tip = applied?.querySelector('.decision-applied-tip');
    assert.equal(tip?.getAttribute('role'), 'tooltip');
    assert.equal(tip?.querySelector('.decision-applied-note')?.textContent ?? '', 'Split the migration in two steps');
    assert.equal(tip?.querySelector('time')?.getAttribute('dateTime') ?? '', at(2 * HOUR));
    const expectedTime = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(at(2 * HOUR)));
    assert.equal(tip?.querySelector('time')?.textContent ?? '', msg('decision.list.applied.at', { time: expectedTime }));
    for (const id of ['DR-0003', 'DR-0004']) {
      const notApplied = rowEl(container, id)?.querySelector('.decision-applied');
      assert.equal(notApplied?.classList.contains('is-not-applied'), true, id + ' is not applied');
      assert.equal(notApplied?.textContent ?? '', msg('decision.list.notApplied.mark'), id);
      assert.equal(notApplied?.getAttribute('title') ?? '', msg('decision.list.notApplied.title'), id);
    }
    for (const id of ['DR-0001', 'DR-0005']) assert.equal(rowEl(container, id)?.querySelector('.decision-applied') === null, true, id + ' has no mark');
  } finally {
    await cleanup();
  }
});

test('FR-DEC-025 AC-9 the applied time reads as a date and time in the UI language, and an unreadable value is shown as it is', () => {
  const iso = '2026-12-14T09:30:00.000Z';
  assert.equal(decisionAppliedTimeText(iso, 'ko'), new Intl.DateTimeFormat('ko', { dateStyle: 'medium', timeStyle: 'short' }).format(Date.parse(iso)));
  assert.equal(decisionAppliedTimeText(iso, 'en') === decisionAppliedTimeText(iso, 'ko'), false);
  assert.equal(decisionAppliedTimeText('not a time', 'en'), 'not a time');
});

test('FR-DEC-025 AC-9 the unapplied-only filter lists the rows GET /api/decisions?status=unapplied answers, and turning it off shows the feed again', async () => {
  const { client, calls } = fakeClient([ROWS[2], ROWS[3]]);
  const { container, cleanup } = await render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW }));
  try {
    const labels = [...container.querySelectorAll('.decision-list-filters .decision-list-filter-label')];
    assert.equal(labels.length, 2, 'two filters side by side');
    const label = labels.find((el) => (el.textContent ?? '').includes(msg('decision.list.unappliedOnly')));
    assert.equal(label !== undefined, true, 'the unapplied-only filter is labelled from the catalog');
    const box = label?.querySelector('input') as HTMLInputElement;
    assert.equal(calls.unapplied, 0, 'nothing is read before the filter is on');
    await act(async () => { box.click(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(calls.unapplied, 1, 'turning the filter on reads the unapplied list');
    assert.equal(rowIds(container).split(',').sort().join(','), 'DR-0003,DR-0004');
    await act(async () => { box.click(); });
    assert.equal(rowIds(container).split(',').sort().join(','), 'DR-0001,DR-0002,DR-0003,DR-0004,DR-0005');
  } finally {
    await cleanup();
  }
});

test('FR-DEC-025 AC-9 a change of the feed reads the unapplied list again while the filter is on', async () => {
  const { client, calls } = fakeClient([ROWS[2]]);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW })); });
    const box = [...container.querySelectorAll('.decision-list-filters input')][1] as HTMLInputElement;
    await act(async () => { box.click(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(calls.unapplied, 1);
    await act(async () => { root.render(h(DecisionList, { rows: [...ROWS], workspaceId: 'w1', client, nowMs: NOW })); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(calls.unapplied, 2, 'decisions:changed redraws the filtered list');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-025 AC-9 a failed read of the unapplied list shows its error until a later read succeeds', async () => {
  const { client } = fakeClient([ROWS[2]], true);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW })); });
    const box = [...container.querySelectorAll('.decision-list-filters input')][1] as HTMLInputElement;
    await act(async () => { box.click(); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(container.querySelector('[role="alert"]')?.textContent ?? '', 'list failed');
    await act(async () => { root.render(h(DecisionList, { rows: [...ROWS], workspaceId: 'w1', client, nowMs: NOW })); });
    await act(async () => { await Promise.resolve(); });
    assert.equal(container.querySelector('[role="alert"]') === null, true, 'the later read cleared the error');
    assert.equal(rowIds(container), 'DR-0003');
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test('FR-DEC-025 AC-9 with the unapplied-only filter off, a refused Close without deciding keeps its error when the feed changes', async () => {
  for (const withUnappliedRead of [false, true]) {
    const client = {
      listAll: async () => ROWS as DecisionListRow[],
      ...(withUnappliedRead ? { listUnapplied: async () => [] as DecisionListRow[] } : {}),
      dismiss: async () => ({ ok: false, code: 'DECISION_STATE_CONFLICT', message: 'dismiss refused' }),
    } as unknown as DecisionListClient;
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW })); });
      const menuButton = rowEl(container, 'DR-0001')?.querySelector('.decision-list-menu-button') as HTMLButtonElement;
      await act(async () => { menuButton.click(); });
      const close = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent === msg('decision.list.row.closeWithoutDeciding')) as HTMLButtonElement | undefined;
      assert.equal(close !== undefined, true, 'the row menu offers Close without deciding');
      await act(async () => { close?.click(); await Promise.resolve(); });
      assert.equal(container.querySelector('[role="alert"]')?.textContent ?? '', 'dismiss refused', String(withUnappliedRead) + ': before the feed changes');
      await act(async () => { root.render(h(DecisionList, { rows: [...ROWS], workspaceId: 'w1', client, nowMs: NOW })); });
      await act(async () => { await Promise.resolve(); });
      assert.equal(container.querySelector('[role="alert"]')?.textContent ?? '', 'dismiss refused', String(withUnappliedRead) + ': after the feed changes');
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  }
});

test('FR-DEC-025 AC-9 while the unapplied list is being read the list does not say it is empty', async () => {
  let release: (rows: DecisionListRow[]) => void = () => {};
  const client = {
    listAll: async () => ROWS as DecisionListRow[],
    listUnapplied: () => new Promise<DecisionListRow[]>((resolve) => { release = resolve; }),
    dismiss: async () => ({ ok: false, code: 'x', message: 'x' }),
  } as unknown as DecisionListClient;
  const { container, cleanup } = await render(h(DecisionList, { rows: ROWS, workspaceId: 'w1', client, nowMs: NOW }));
  try {
    const box = [...container.querySelectorAll('.decision-list-filters input')][1] as HTMLInputElement;
    await act(async () => { box.click(); });
    assert.equal(container.querySelector('.decision-list-empty') === null, true, 'no empty note before the answer');
    await act(async () => { release([]); await Promise.resolve(); });
    assert.equal(container.querySelector('.decision-list-empty') !== null, true, 'an empty answer is said');
  } finally {
    await cleanup();
  }
});

test('FR-DEC-025 AC-9 every new decision class of the applied mark and the filters has a rule in DecisionWindow.css, without a left colour strip', () => {
  const css = readText('../../src/components/decision/DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const name of ['decision-list-filters', 'decision-applied', 'is-applied', 'is-not-applied', 'decision-applied-label', 'decision-applied-tip', 'decision-applied-note']) {
    assert.equal(new RegExp('\\.' + name + '(?![\\w-])').test(css), true, name + ' has a rule');
  }
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => /\.decision-applied/.test(match[1]));
  assert.equal(rules.some((match) => /border-left|inset/.test(match[2])), false, 'no left colour strip');
});
