// FR-DEC-003 FR-DEC-008: every class name the decision components draw has a style. The live check found the
// summary and the request list unstyled (numbers outside the window, plain browser buttons) because their class
// names had no rule; this fails with the names that have none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';

const DIR = new URL('../../src/components/decision/', import.meta.url);
const files = (suffix: string) => readdirSync(DIR).filter((name) => name.endsWith(suffix)).sort();
const read = (name: string) => readFileSync(new URL(name, DIR), 'utf8');

/** The decision-* class names in className-like attributes: literals, and the whole words of template literals. */
function usedClasses(tsx: string): Set<string> {
  const found = new Set<string>();
  const values = [
    ...[...tsx.matchAll(/[cC]lassName="([^"]*)"/g)].map((match) => match[1]),
    ...[...tsx.matchAll(/[cC]lassName=\{`([^`]*)`\}/g)].map((match) => match[1].replace(/\S*\$\{[^}]*\}\S*/g, ' ')),
  ];
  for (const value of values) {
    for (const name of value.split(/\s+/)) if (name.startsWith('decision-')) found.add(name);
  }
  return found;
}

/** The class names a stylesheet's selectors name. */
function styledClasses(css: string): Set<string> {
  const selectors = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)].map((match) => match[1]);
  return new Set(selectors.flatMap((selector) => [...selector.matchAll(/\.(decision-[\w-]+)/g)].map((match) => match[1])));
}

// @req FR-DEC-003 AC-2
// @req FR-DEC-008 AC-2
test('FR-DEC-003 AC-2 FR-DEC-008 AC-2: every decision-* class used in components/decision/*.tsx has a rule in the decision CSS', () => {
  const styled = new Set(files('.css').flatMap((name) => [...styledClasses(read(name))]));
  const used = new Set(files('.tsx').flatMap((name) => [...usedClasses(read(name))]));
  assert.ok(used.size > 50, 'the scan finds the class names (' + used.size + ')');
  const missing = [...used].filter((name) => !styled.has(name)).sort();
  assert.ok(missing.length === 0, missing.length + ' class names have no rule:\n' + missing.join('\n'));
});

// @req FR-DEC-016 AC-14
test('FR-DEC-016 AC-14: every decision-export-* and decision-import-* class the export button and the import panel draw has a rule in DecisionWindow.css, and those rules use tokens only', () => {
  const OWN = /^decision-(?:export|import)-/;
  const used = [...new Set(files('.tsx').flatMap((name) => [...usedClasses(read(name))]))].filter((name) => OWN.test(name)).sort();
  assert.ok(used.length >= 30, 'the scan finds the class names (' + used.length + ')');
  for (const expected of ['decision-export-button', 'decision-export-status', 'decision-export-failure', 'decision-import-panel', 'decision-import-banner', 'decision-import-checks', 'decision-import-preview-text', 'decision-import-fill']) {
    assert.ok(used.includes(expected), expected + ' is drawn');
  }
  const css = read('DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].filter((match) => /\.decision-(?:export|import)-/.test(match[1]));
  const styled = new Set(rules.flatMap((match) => [...match[1].matchAll(/\.(decision-(?:export|import)-[\w-]+)/g)].map((found) => found[1])));
  assert.equal(used.filter((name) => !styled.has(name)).join(' '), '', 'class names with no rule in DecisionWindow.css');
  const literal = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla|oklch|oklab)\(|(?<![\w-])(?:white|black|red|blue|green|gray|grey|orange|yellow)(?![\w-])/;
  assert.equal(rules.filter((match) => literal.test(match[2])).map((match) => match[1].trim()).join(' | '), '', 'rules with a colour literal');
});

/** The declarations of every rule of DecisionWindow.css that lists exactly this selector, comments removed. */
function declarationsOf(selector: string): string {
  const css = read('DecisionWindow.css').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter((match) => match[1].split(',').map((part) => part.trim().replace(/\s+/g, ' ')).includes(selector))
    .map((match) => match[2]).join('\n');
}

// @req FR-DEC-010 AC-6
// @req FR-DEC-016 AC-2
test('FR-DEC-010 AC-6 FR-DEC-016 AC-2: on the mobile surface the export button is a touch target in both directions and the file field of the import panel is touch high, from the token', () => {
  const button = declarationsOf('.decision-surface-mobile .decision-export-button');
  assert.match(button, /(?<![\w-])min-width:\s*var\(--ctl-touch\)/, 'export button min-width: ' + button);
  assert.match(button, /(?<![\w-])min-height:\s*var\(--ctl-touch\)/, 'export button min-height: ' + button);
  const fileField = declarationsOf('.decision-surface-mobile .decision-import-file');
  assert.match(fileField, /(?<![\w-])min-height:\s*var\(--ctl-touch\)/, 'file field min-height: ' + fileField);
  assert.match(readFileSync(new URL('../../styles/tokens.css', DIR), 'utf8'), /--ctl-touch:\s*44px/, 'the token is 44 px');
});

// @req FR-DEC-007 AC-3
test('FR-DEC-007 AC-3: the delivery banner is never squeezed below its content and its actions wrap', () => {
  const banner = declarationsOf('.decision-delivery-banner');
  assert.match(banner, /(?<![\w-])flex:\s*none|(?<![\w-])flex-shrink:\s*0/, 'the scrolling view does not shrink the banner: ' + banner);
  assert.match(banner, /(?<![\w-])flex-wrap:\s*wrap/);
  assert.doesNotMatch(banner, /(?<![\w-])(?:max-)?height\s*:/, 'no fixed or greatest height');
  const actions = declarationsOf('.decision-delivery-banner .ui-banner-actions');
  assert.match(actions, /(?<![\w-])flex-wrap:\s*wrap/, 'the buttons wrap: ' + actions);
  assert.match(actions, /(?<![\w-])flex:\s*1 1 auto|(?<![\w-])flex-shrink:\s*1/, 'the button row may be narrower than its buttons in one line: ' + actions);
  assert.doesNotMatch(actions, /(?<![\w-])(?:max-)?height\s*:/);
});

// @req FR-DEC-007 AC-12 AC-16
// @req FR-DEC-010 AC-5
test('FR-DEC-007 AC-12 AC-16 FR-DEC-010 AC-5: the delivery bar sticks to the bottom of the scrolling view as the Decide row does, and stands in the flow on the phone', () => {
  const bar = declarationsOf('.decision-delivery-bar');
  assert.match(bar, /(?<![\w-])position:\s*sticky/, 'sticky: ' + bar);
  assert.match(bar, /(?<![\w-])bottom:/, 'at the bottom: ' + bar);
  const phone = declarationsOf('.decision-surface-mobile .decision-delivery-bar');
  assert.match(phone, /(?<![\w-])position:\s*static/, 'outside the scrolling area on the phone it needs no sticking: ' + phone);
});

// @req FR-DEC-010 AC-5
test('FR-DEC-010 AC-5 FR-DEC-007 AC-19: on the phone the session list in the delivery bar is no taller than a share of the screen, so the content keeps room', () => {
  const list = declarationsOf('.decision-surface-mobile .decision-delivery-bar .decision-target-list');
  assert.match(list, /(?<![\w-])max-height:\s*min\([^;]*\d+dvh[^;]*\)/, 'max-height bound to the screen height: ' + list);
});

// @req FR-DEC-007 AC-22
test('FR-DEC-007 AC-22: the description line of Insert now is drawn in the warning text colour', () => {
  const help = declarationsOf('.decision-delivery-help[data-tone="warning"]');
  assert.match(help, /(?<![\w-])color:\s*var\(--warn-text\)/, help);
});

/** The decision-* classes of every element the decision components draw with a hidden attribute. */
function classesDrawnHidden(tsx: string): Set<string> {
  const found = new Set<string>();
  for (const match of tsx.matchAll(/<\w+\b[^<>]*?className="([^"]*)"[^<>]*?\bhidden=\{/g)) {
    for (const name of match[1].split(/\s+/)) if (name.startsWith('decision-')) found.add(name);
  }
  return found;
}

// @req FR-DEC-007 AC-12
// @req FR-DEC-010 AC-5
test('FR-DEC-007 AC-12 FR-DEC-010 AC-5: an element drawn with hidden stays hidden: a class that sets display has a [hidden] rule with display: none', () => {
  const hidden = [...new Set(files('.tsx').flatMap((name) => [...classesDrawnHidden(read(name))]))].sort();
  assert.ok(hidden.includes('decision-summary-answer-list'), 'the scan finds the folded answer list (' + hidden.join(' ') + ')');
  const rules = files('.css').flatMap((name) => [...read(name).replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)])
    .map((match) => ({ selectors: match[1].split(',').map((selector) => selector.trim()), body: match[2] }));
  const displayOf = (body: string) => /(?:^|;)\s*display\s*:\s*([^;]+)/.exec(body)?.[1].trim() ?? null;
  const overridden = hidden.filter((name) => {
    const shows = rules.some((rule) => rule.selectors.some((selector) => new RegExp('\\.' + name + '(?![\\w-])(?!\\[hidden\\])').test(selector)) && ![null, 'none'].includes(displayOf(rule.body)));
    const hides = rules.some((rule) => rule.selectors.some((selector) => new RegExp('\\.' + name + '\\[hidden\\]$').test(selector)) && /^none(?:\s*!important)?$/.test(displayOf(rule.body) ?? ''));
    return shows && !hides;
  });
  assert.deepEqual(overridden, [], 'classes whose display rule shows an element drawn hidden');
});
