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
