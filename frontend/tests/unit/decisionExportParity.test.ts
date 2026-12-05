// SEC-DEC-002 AC-10: the decision window markdown meets the same read-only fixture as the exported file serializer
// (server/src/services/decision/decisionExportMarkdown.test.ts). IR-DEC-006 AC-9: the six export and import codes have
// their own catalog lines. Runs under jsdom through the test:unit:decision script.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

const readJson = (relative: string): unknown => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const en = readJson('../../public/locales/messages.en.json') as Record<string, string>;
const ko = readJson('../../public/locales/messages.ko.json') as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionMarkdown } = await import('../../src/components/decision/DecisionMarkdown.tsx');
const { API_ERROR_KEYS } = await import('../../src/services/apiErrorMessages.ts');

interface ParityCase { name: string; markdown: string; text: string[]; links: string[]; headerCells?: number }

test('SEC-DEC-002 AC-10: DecisionMarkdown meets the shared parity fixture of the exported file', async () => {
  const fixture = readJson('../../../server/src/services/decision/decisionExportParityCases.json') as { cases: ParityCase[] };
  assert.ok(fixture.cases.length >= 8);
  for (const entry of fixture.cases) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(React.createElement(DecisionMarkdown, { text: entry.markdown, references: [] })); });
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
      const text = (container.textContent ?? '').replace(/\s+/g, ' ');
      for (const expected of entry.text) assert.ok(text.includes(expected), entry.name + ': text ' + JSON.stringify(expected) + ' in ' + JSON.stringify(text));
      const links = [...container.querySelectorAll('a[href]')].map((anchor) => anchor.getAttribute('href'));
      assert.deepEqual(links, entry.links, entry.name);
      assert.equal(container.querySelectorAll('img, script').length, 0, entry.name);
      if (entry.headerCells !== undefined) assert.equal(container.querySelectorAll('th').length, entry.headerCells, entry.name);
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  }
});

test('IR-DEC-006 AC-9: each of the six export and import codes has its own one-line message in both catalogs', () => {
  const codes = ['DECISION_RESULT_UNREADABLE', 'DECISION_RESULT_OTHER_REQUEST', 'DECISION_RESULT_STALE', 'DECISION_RESULT_TOO_LARGE', 'DECISION_EXPORT_TOO_LARGE', 'DECISION_EXPORT_NO_FOLDER'];
  const keys = API_ERROR_KEYS as Record<string, string>;
  const seen = new Set<string>();
  for (const code of codes) {
    assert.equal(keys[code], 'apiError.' + code);
    for (const catalog of [en, ko]) {
      const message = catalog['apiError.' + code];
      assert.equal(typeof message, 'string', code);
      assert.ok(message.trim() !== '' && !message.includes('\n'), code);
      assert.notEqual(message, catalog['apiError.DECISION_MISMATCH'], code);
    }
    assert.ok(!seen.has(en['apiError.' + code]), code + ' has its own message');
    seen.add(en['apiError.' + code]);
  }
});
