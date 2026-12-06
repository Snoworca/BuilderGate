// FR-DEC-012 AC-15: the question field of an item reads "Anything else you'd like to know?", is at least three
// lines high, and the Explain more button beside it is exactly as high as the field. Rendered under jsdom; runs
// through test:unit:decision. The heights are CSS (jsdom draws no layout), so the stylesheet rules are read too.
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
type DecisionExplainActions = import('../../src/components/decision/DecisionExplanationThread.tsx').DecisionExplainActions;

const CSS = readFileSync(new URL('../../src/components/decision/DecisionWindow.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of every rule that lists exactly this selector. */
function declarationsOf(selector: string): string {
  return [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')).includes(selector))
    .map((match) => match[2]).join('\n');
}

async function renderAsk(asked: string[]): Promise<{ container: HTMLElement; unmount: () => void }> {
  const ok = async () => ({ ok: true as const, explanations: [] });
  const actions: DecisionExplainActions = {
    ask: async (_itemNo, question) => { asked.push(question); return ok(); },
    withdraw: ok, act: ok, requesterGone: false,
    targetList: () => { throw new Error('the picker is not opened here'); },
    readTargets: () => undefined,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(React.createElement(DecisionExplanationThread, { itemNo: 1, references: [], entries: [], canAsk: true, actions }));
  });
  return { container, unmount: () => { act(() => root.unmount()); container.remove(); } };
}

// @req FR-DEC-012 AC-15
test('FR-DEC-012 AC-15: the question field placeholder is 「더 궁금한 것이 있나요?」 in ko and "Anything else you\'d like to know?" in en', async () => {
  assert.equal(ko['decision.explain.placeholder'], '더 궁금한 것이 있나요?');
  assert.equal(en['decision.explain.placeholder'], "Anything else you'd like to know?");
  const { container, unmount } = await renderAsk([]);
  try {
    const field = container.querySelector('textarea.decision-explain-question');
    assert.ok(field !== null, 'the question field is drawn');
    assert.equal(field.getAttribute('placeholder'), "Anything else you'd like to know?");
  } finally { unmount(); }
});

// @req FR-DEC-012 AC-15
test('FR-DEC-012 AC-15: the question field is at least three text lines high, also as its smallest resized height', async () => {
  const { container, unmount } = await renderAsk([]);
  try {
    const field = container.querySelector('textarea.decision-explain-question');
    assert.ok(field !== null);
    assert.ok(Number(field.getAttribute('rows')) >= 3, 'rows: ' + field.getAttribute('rows'));
  } finally { unmount(); }
  const question = declarationsOf('.decision-explain-question');
  assert.match(question, /(?<![\w-])min-height:\s*calc\(\s*3lh\b/, 'the field keeps three lines when the user resizes it smaller: ' + question);
});

// @req FR-DEC-012 AC-15
test('FR-DEC-012 AC-15: the Explain more button stretches to the field height, also after a resize and on the 390 px surface', () => {
  const row = declarationsOf('.decision-explain-ask');
  assert.match(row, /(?<![\w-])display:\s*flex/, row);
  assert.match(row, /(?<![\w-])align-items:\s*stretch/, 'the row stretches both to the taller one: ' + row);
  const button = declarationsOf('.decision-explain-ask .decision-explain-more');
  assert.match(button, /(?<![\w-])height:\s*auto/, 'the button drops the fixed small-button height: ' + button);
  assert.doesNotMatch(button, /(?<![\w-])align-self:\s*(?!stretch)/, 'the button does not leave the stretch: ' + button);
  const question = declarationsOf('.decision-explain-question');
  assert.doesNotMatch(question, /(?<![\w-])align-self:\s*(?!stretch)/, question);
  assert.doesNotMatch(declarationsOf('.decision-surface-mobile .decision-explain-more') + declarationsOf('.decision-surface-mobile .decision-explain-ask'), /(?<![\w-])(?:height|align-items|align-self)\s*:/, 'the phone keeps the same rule');
});

// @req FR-DEC-012 AC-15
test('FR-DEC-012 AC-15: pressing Explain more with the field empty still asks for the whole item', async () => {
  const asked: string[] = [];
  const { container, unmount } = await renderAsk(asked);
  try {
    const button = container.querySelector('button.decision-explain-more');
    assert.ok(button !== null);
    assert.equal(button.textContent, en['decision.explain.button']);
    await act(async () => { (button as HTMLButtonElement).click(); });
    assert.deepEqual(asked, ['']);
  } finally { unmount(); }
  assert.ok(ko['decision.explain.wholeItem'] && en['decision.explain.wholeItem'], 'the whole-item text stays in both catalogs');
});
