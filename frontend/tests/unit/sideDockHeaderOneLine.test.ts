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

test('FR-UIDS-034 AC-1: the done toggle lays both short labels in one cell so its width never changes', () => {
  const toggle = todoTsx.slice(todoTsx.indexOf('todo-panel__done-toggle'), todoTsx.indexOf('todo-panel__done-toggle') + 900);
  assert.match(toggle, /todo\.doneShort\.show/);
  assert.match(toggle, /todo\.doneShort\.hide/);
  assert.match(toggle, /aria-label=\{panel\.hideDone \? t\('todo\.showDone'\) : t\('todo\.hideDone'\)\}/);
  assert.match(todoCss, /\.todo-panel__done-label\s*\{[^}]*grid-area:\s*1\s*\/\s*1/);
});
