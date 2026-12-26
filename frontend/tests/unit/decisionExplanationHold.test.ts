// FR-DEC-012 AC-14: a held explanation question shows why it is held, in the words of the delivery banner.
// The thread is rendered under jsdom; runs through test:unit:decision (tsx + the asset stub loader).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const catalog = (lang: string) => JSON.parse(readFileSync(new URL('../../public/locales/messages.' + lang + '.json', import.meta.url), 'utf8')) as Record<string, string>;
const en = catalog('en');
const ko = catalog('ko');
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionExplanationThread } = await import('../../src/components/decision/DecisionExplanationThread.tsx');
const banner = await import('../../src/components/decision/DecisionDeliveryBanner.tsx') as unknown as { REASON_LABEL?: Record<string, string> };
type DecisionExplanationView = import('../../src/components/decision/decisionModel.ts').DecisionExplanationView;
type DecisionExplainActions = import('../../src/components/decision/DecisionExplanationThread.tsx').DecisionExplainActions;

const NOW = '2026-12-05T00:00:00.000Z';

function question(fields: Partial<DecisionExplanationView> = {}): DecisionExplanationView {
  return {
    id: 'Q1', itemNo: 2, question: 'Why two devices?', state: 'asked', askedAt: NOW, deliveryState: 'waiting',
    targetSessionKey: 'k-api', deliveredAt: null, readAt: null, reasons: [], actions: ['withdraw'], text: 'prompt', enterNotPressed: false, answers: [], ...fields,
  };
}

const unused = async () => ({ ok: true as const, explanations: [] });
const actions: DecisionExplainActions = {
  ask: unused, withdraw: unused, act: unused, requesterGone: false,
  targetList: () => { throw new Error('the picker is not opened here'); },
  readTargets: () => undefined,
};

/** What the entry of one question shows: its whole text, its status line and the reason beside the status. */
async function shown(entry: DecisionExplanationView): Promise<{ text: string; status: string | null; reason: string | null; reasonInStatus: boolean }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(React.createElement(DecisionExplanationThread, { itemNo: entry.itemNo, references: [], entries: [entry], canAsk: true, actions }));
    });
    const drawn = container.querySelector('[data-explain-question="' + entry.id + '"]');
    assert.ok(drawn !== null, 'the question is drawn');
    const reason = drawn.querySelector('.decision-explain-reason');
    return {
      text: drawn.textContent ?? '',
      status: drawn.querySelector('.decision-explain-status')?.textContent ?? null,
      reason: reason?.textContent ?? null,
      reasonInStatus: reason !== null && reason.closest('.decision-explain-status') !== null,
    };
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

test('FR-DEC-012 AC-14: a held explanation question shows its first hold reason beside its status, in the words of the delivery banner', async () => {
  const held = await shown(question({ reasons: ['AWAITING_INPUT', 'REPLAY_PENDING'] }));
  assert.equal(held.reason, en['decision.delivery.reason.AWAITING_INPUT']);
  assert.equal(held.reasonInStatus, true, 'the reason sits in the status line');
  assert.equal(held.status?.includes(en['decision.explain.status.notDelivered']), true, 'the status stays: ' + held.status);
  assert.equal(held.text.includes(en['decision.delivery.reason.REPLAY_PENDING']), false, 'only the first reason is shown');
  installCatalog('ko', ko);
  try {
    assert.equal((await shown(question({ reasons: ['BRACKETED_PASTE_OFF'] }))).reason, ko['decision.delivery.reason.BRACKETED_PASTE_OFF']);
  } finally {
    installCatalog('en', en);
  }
});

test('FR-DEC-012 AC-14: a question that is delivered, answered, failed, withdrawn or held by nothing shows no reason', async () => {
  const answer = { seq: 1, body: 'Because.', answeredAt: NOW, answeredBySessionKey: 'k-api', answeredByAlias: 'api-server' };
  const samples: Array<[string, DecisionExplanationView]> = [
    ['about to be delivered, no hold reason', question()],
    ['delivered', question({ deliveryState: 'delivered', deliveredAt: NOW, reasons: ['AWAITING_INPUT'] })],
    ['answered', question({ state: 'answered', deliveryState: 'delivered', deliveredAt: NOW, reasons: ['AWAITING_INPUT'], actions: [], answers: [answer] })],
    ['failed', question({ deliveryState: 'failed', reasons: ['AWAITING_INPUT'] })],
    ['withdrawn', question({ state: 'withdrawn', reasons: ['AWAITING_INPUT'], actions: [] })],
  ];
  for (const [name, entry] of samples) {
    const drawn = await shown(entry);
    assert.equal(drawn.reason, null, name);
    assert.equal(drawn.text.includes(en['decision.delivery.reason.AWAITING_INPUT']), false, name);
  }
});

test('FR-DEC-012 AC-14: the reason words come from the one reason-to-key table the delivery banner exports', () => {
  const table = banner.REASON_LABEL;
  assert.ok(table !== undefined, 'DecisionDeliveryBanner.tsx exports REASON_LABEL');
  for (const [reason, key] of Object.entries(table)) {
    assert.equal(key, 'decision.delivery.reason.' + reason);
    assert.equal(typeof en[key] === 'string' && typeof ko[key] === 'string', true, key + ' is in both catalogs');
  }
  const thread = readFileSync(new URL('../../src/components/decision/DecisionExplanationThread.tsx', import.meta.url), 'utf8');
  assert.match(thread, /import \{[^}]*\bREASON_LABEL\b[^}]*\} from '\.\/DecisionDeliveryBanner\.tsx'/, 'the thread imports the table');
  assert.equal(thread.includes("'decision.delivery.reason."), false, 'the thread keeps no copy of the reason keys');
});

test('FR-DEC-006 AC-15 FR-DEC-012 AC-7: a delivered question waits for its answer, and one whose Enter was left says so', async () => {
  const delivered = await shown(question({ deliveryState: 'delivered', deliveredAt: NOW }));
  assert.equal(delivered.status, en['decision.explain.status.writing']);
  assert.equal((await shown(question({ deliveryState: 'delivered', deliveredAt: NOW, enterNotPressed: true }))).status, en['decision.delivery.enterLeft']);
});

test('FR-DEC-006 AC-3: every hold reason the server reports has its words in the banner and in the list', async () => {
  const server = readFileSync(new URL('../../../server/src/services/decision/decisionDelivery.ts', import.meta.url), 'utf8');
  const notForDecisions = [...(/HOLDS_NOT_FOR_USER_TEXTS[^=]*= new Set\(\[([^\]]*)\]/.exec(server)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((match) => match[1]);
  const reasons = [...(/DECISION_HOLD_REASONS = \[([^\]]*)\]/.exec(server)?.[1] ?? '').matchAll(/'(\w+)'/g)].map((match) => match[1]).filter((reason) => !notForDecisions.includes(reason));
  assert.ok(reasons.includes('AGENT_LOOKED_FOR') && notForDecisions.length > 0, 'the server lists are read');
  const { HOLD_SHORT } = await import('../../src/components/decision/DecisionBatchPanel.tsx');
  for (const [name, table] of [['REASON_LABEL', banner.REASON_LABEL], ['HOLD_SHORT', HOLD_SHORT]] as const) {
    assert.deepEqual(Object.keys(table ?? {}).sort(), [...reasons].sort(), name);
    for (const key of Object.values(table ?? {})) assert.ok(en[key] && ko[key], key + ' is in both catalogs');
  }
});
