// FR-DEC-007 AC-8: the preview of the summary sits outside the scrolling details, so its first lines show without
// scrolling the summary. Rendered under jsdom; runs through test:unit:decision (tsx + the asset stub loader).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionSummary } = await import('../../src/components/decision/DecisionSummary.tsx');
type DecisionSummaryProps = import('../../src/components/decision/DecisionSummary.tsx').DecisionSummaryProps;

const nothing = () => undefined;
const props = (fields: Partial<DecisionSummaryProps> = {}): DecisionSummaryProps => ({
  answered: 1, total: 2, readOnly: false, busy: false, error: null, onDecide: nothing,
  answers: [{ no: 1, title: 'Token store', later: false, parts: ['Cookie'] }, { no: 2, title: 'Notes', later: false, parts: [] }],
  targetAlias: 'api-server',
  preview: Array.from({ length: 12 }, (_, n) => 'line ' + (n + 1)).join('\n'), recorded: false,
  ...fields,
});

/** Where the blocks of the summary sit, as class names and yes or no. */
async function layout(fields: Partial<DecisionSummaryProps>) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(React.createElement(DecisionSummary, props(fields))); });
    const summary = container.querySelector('.decision-summary');
    const details = summary?.querySelector('.decision-summary-details') ?? null;
    const preview = summary?.querySelector('.decision-summary-preview') ?? null;
    assert.ok(details !== null && preview !== null, 'the summary draws its details and its preview');
    return {
      previewInDetails: preview.closest('.decision-summary-details') !== null,
      previewRightAfterDetails: details.nextElementSibling === preview,
      afterPreview: preview.nextElementSibling?.className ?? null,
      previewText: preview.querySelector('.decision-preview')?.textContent ?? preview.textContent ?? '',
      detailsHold: ['.decision-summary-answers', '.decision-summary-target'].map((selector) => details.querySelector(selector) !== null),
      enterSwitch: summary?.querySelector('.decision-summary-enter, input[type="checkbox"], [role="switch"]') !== null,
      decide: summary?.querySelector('button.decision-decide') !== null,
    };
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
}

test('FR-DEC-007 AC-8 AC-2: the editable summary shows the preview outside the scrolling details, right after them, and no Enter warning follows it', async () => {
  const drawn = await layout({});
  assert.equal(drawn.previewInDetails, false, 'the preview does not scroll with the details');
  assert.equal(drawn.previewRightAfterDetails, true);
  assert.equal(drawn.afterPreview, null, 'inserting always presses Enter and asks nothing first, so nothing follows the preview: ' + drawn.afterPreview);
  assert.equal(drawn.previewText.startsWith('line 1\nline 2'), true, 'the server-built text is shown as it is');
  assert.deepEqual(drawn.detailsHold, [true, true], 'the answers and the target stay in the scrolling details');
  assert.equal(drawn.enterSwitch, false, 'FR-DEC-007 AC-1 AC-2: no Press Enter too switch');
  assert.equal(drawn.decide, false, 'Decide is on the line fixed at the bottom, not in the summary (AC-12)');
});

test('FR-DEC-007 AC-8: the read-only summary shows the preview in the same place, the last block of the summary', async () => {
  const drawn = await layout({ readOnly: true });
  assert.equal(drawn.previewInDetails, false);
  assert.equal(drawn.previewRightAfterDetails, true);
  assert.equal(drawn.afterPreview, null, 'nothing follows the preview; the progress line is on the fixed decide line (AC-12): ' + drawn.afterPreview);
  assert.deepEqual(drawn.detailsHold, [true, true]);
  assert.equal(drawn.enterSwitch, false, 'FR-DEC-007 AC-1: no Press Enter too switch');
  assert.equal(drawn.decide, false, 'a read-only summary has no Decide');
  const recorded = await layout({ readOnly: true, recorded: true, preview: null });
  assert.equal(recorded.previewInDetails, false, 'a recorded decision keeps the place');
  assert.equal(recorded.previewText.includes(en['decision.delivery.recorded']), true);
});

const css = readFileSync(new URL('../../src/components/decision/DecisionWindow.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The declarations of every rule whose selector list names the selector exactly. */
const rulesOf = (selector: string): string[] => [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
  .filter((match) => match[1].split(',').map((part) => part.trim()).includes(selector))
  .map((match) => match[2]);

test('FR-DEC-007 AC-8: the preview shows up to 6 lines and scrolls a longer text inside its own box, on the window and on the phone surface', () => {
  const box = rulesOf('.decision-summary-preview .decision-preview').join('\n');
  assert.match(box, /max-height:\s*calc\(6 \* 1\.5em/, 'six lines of the preview line height: ' + box);
  assert.match(box, /overflow-y:\s*auto/);
  assert.match(rulesOf('.decision-summary-preview').join('\n'), /flex:\s*1 1 100%/, 'the preview takes a row of its own in the summary');
  const lifted = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => /decision-surface-mobile/.test(match[1]) && /decision-(summary-)?preview/.test(match[1]) && /max-height\s*:\s*none|overflow(-y)?\s*:\s*visible/.test(match[2]));
  assert.equal(lifted.length, 0, 'the phone surface keeps the six-line box');
});
