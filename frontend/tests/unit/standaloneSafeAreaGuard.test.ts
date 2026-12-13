// FR-ARCH-016 AC-7 (#440): in the home-screen app the page is drawn under a translucent status bar,
// and an element with position: fixed ignores the root's safe-area padding. Every such element that
// reaches the top edge of the screen needs its own html.standalone-app rule in globals.css, or its
// top row (a close button, #438) sits under the status bar. This guard finds them in every
// stylesheet so a new one fails here instead of on a phone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
const GLOBALS = path.join(SRC, 'styles', 'globals.css');

/** Fixed to the top edge, but nothing on them can be hidden by the status bar. */
const ALLOWED: Record<string, string> = {
  '.context-menu-dialog-backdrop': 'dimming backdrop; the dialog it holds is centred',
  '.mdir-dialog-overlay': 'dimming backdrop; the dialog it holds is centred',
  '.modal-overlay': 'dimming backdrop; the modal it holds is centred',
  '.terminal-list-sheet-backdrop': 'dimming backdrop of a bottom sheet',
  '.mobile-drawer-overlay': 'dimming backdrop; its standalone rule only fixes the height',
  '.fx-pick-ghost': 'drag ghost that follows the pointer',
};

interface CssRule { file: string; selector: string; body: string }

function cssFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}

/** Innermost rules only: a rule nested in @media still matches, its @media prelude does not. */
function rulesOf(file: string): CssRule[] {
  const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((m) => ({
    file: path.relative(SRC, file).replace(/\\/g, '/'),
    selector: m[1].trim().replace(/\s+/g, ' '),
    body: m[2],
  }));
}

function reachesTopEdge(body: string): boolean {
  if (!/position:\s*fixed\b/.test(body)) return false;
  return /\binset:\s*0(px)?\b/.test(body) || /(^|[;\s])top:\s*0(px)?\b/.test(body) || /height:\s*100[dls]?vh\b/.test(body);
}

/** The class a selector styles: the last class of its last compound, e.g. `.a .b.c` -> `.c`. */
function subjectClass(selector: string): string | null {
  return selector.match(/\.[\w-]+/g)?.pop() ?? null;
}

function standaloneCovered(globals: CssRule[], cls: string): boolean {
  const own = new RegExp(`(^|,)\\s*html\\.standalone-app ${cls.replace(/[.-]/g, '\\$&')}\\s*(,|$)`);
  return globals.some((rule) => own.test(rule.selector) && /safe-area-inset-top/.test(rule.body));
}

const allRules = cssFiles(SRC).flatMap(rulesOf);
const globalsRules = rulesOf(GLOBALS);
const fixedTop = allRules.filter((rule) => !rule.selector.includes('standalone-app') && reachesTopEdge(rule.body));

test('FR-ARCH-016 AC-7: the guard sees the fixed elements it is meant to check', () => {
  const classes = new Set(fixedTop.flatMap((rule) => rule.selector.split(',').map((s) => subjectClass(s.trim()))));
  for (const known of ['.window-dialog-layer', '.git-mobile', '.decision-surface-mobile', '.todo-panel--mobile']) {
    assert.ok(classes.has(known), `${known} is fixed to the top edge, so the scan must find it`);
  }
});

test('FR-ARCH-016 AC-7: every element fixed to the top edge clears the status bar in the home-screen app (#440)', () => {
  const missing: string[] = [];
  for (const rule of fixedTop) {
    for (const selector of rule.selector.split(',').map((s) => s.trim())) {
      const cls = subjectClass(selector);
      if (!cls || cls in ALLOWED || standaloneCovered(globalsRules, cls)) continue;
      missing.push(`${rule.file}: \`${selector}\``);
    }
  }
  assert.deepEqual(
    missing,
    [],
    'These elements are fixed to the top of the screen and sit under the status bar in the home-screen app.\n'
      + 'Add `html.standalone-app <class>` to src/styles/globals.css with padding-top (or top) '
      + 'env(safe-area-inset-top, 0px), as .git-mobile does, or list the class in ALLOWED with the reason.',
  );
});

test('FR-ARCH-016 AC-7: every allowed class still names a fixed element', () => {
  const classes = new Set(fixedTop.flatMap((rule) => rule.selector.split(',').map((s) => subjectClass(s.trim()))));
  const stale = Object.keys(ALLOWED).filter((cls) => !classes.has(cls));
  assert.deepEqual(stale, [], 'remove allow-list entries whose element is gone or no longer fixed to the top edge');
});
