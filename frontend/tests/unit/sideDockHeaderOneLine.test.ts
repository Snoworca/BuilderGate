import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// FR-UIDS-034 AC-1: a docked panel's header stays on one line, and the to-do "done" toggle keeps one width
// whichever way it is switched, so the header does not jump.
const dockCss = readFileSync(new URL('../../src/components/sideDock/SideDock.css', import.meta.url), 'utf8');
const todoTsx = readFileSync(new URL('../../src/components/Todo/TodoPanel.tsx', import.meta.url), 'utf8');
const todoCss = readFileSync(new URL('../../src/components/Todo/TodoPanel.css', import.meta.url), 'utf8');

test('FR-UIDS-034 AC-1: the docked panel header does not wrap', () => {
  const header = dockCss.slice(dockCss.indexOf('.side-dock-panel-header {'), dockCss.indexOf('}', dockCss.indexOf('.side-dock-panel-header {')));
  assert.match(header, /flex-wrap:\s*nowrap/);
});

// jsdom has no layout: the rules that decide it are read here; at 360 they leave the title whole in a browser.
test('FR-TODO-002 AC-6: the to-do header keeps its whole title; its buttons and the toggle text give way', () => {
  const css = todoCss.replace(/\/\*[\s\S]*?\*\//gu, '');
  const HEADER = "[data-side-dock-panel='todo'] > .side-dock-panel-header";
  const rule = (selector: string, from = css) => {
    const at = from.indexOf(selector + ' {');
    return at < 0 ? '' : from.slice(at, from.indexOf('}', at));
  };
  assert.match(rule(HEADER + ' > .side-dock-panel-title'), /flex:\s*1 0 auto/u, 'the title does not shrink');
  const button = /flex:\s*0 1 22px;\s*min-width:\s*(\d+)px/u.exec(rule(HEADER + ' .icon-button'));
  assert.equal(button?.[1], '20', 'the buttons shrink a little and stay on screen');
  assert.match(rule(HEADER), /container-type:\s*inline-size/u);
  const narrow = css.slice(css.indexOf('@container (max-width: 330px)'));
  assert.match(rule(HEADER + ' .todo-panel__done-labels', narrow), /display:\s*none/u, 'a narrow header drops the text of the toggle');
  assert.match(css.slice(css.indexOf('@media (pointer: coarse)')), /flex-basis:\s*var\(--ctl-touch\)/u, 'on touch the buttons start at a finger');
});

test('FR-UIDS-034 AC-1: the done toggle lays both short labels in one cell so its width never changes', () => {
  const toggle = todoTsx.slice(todoTsx.indexOf('todo-panel__done-toggle'), todoTsx.indexOf('todo-panel__done-toggle') + 900);
  assert.match(toggle, /todo\.doneShort\.show/);
  assert.match(toggle, /todo\.doneShort\.hide/);
  assert.match(toggle, /aria-label=\{panel\.hideDone \? t\('todo\.showDone'\) : t\('todo\.hideDone'\)\}/);
  assert.match(todoCss, /\.todo-panel__done-label\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
});
