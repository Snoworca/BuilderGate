// FR-TODO-010: the three states of a to-do entry, shown and changed in the panel, rendered under
// jsdom with a fake server. Layout and colours are read from TodoPanel.css; no browser measures them here.
// @req FR-TODO-010
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { broadcast, cleanup, click, en, entry, fire, gate, key, mark, menuItem, menuText, popOut, renderTodo, rowOf, server, settle, stateName, todoPanelStore, type, view, type View } from './todoDomHarness.ts';

test.afterEach(cleanup);

const CSS = readFileSync(new URL('../../src/components/Todo/TodoPanel.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//gu, '');
/** A selector list, cut at the commas outside parentheses. */
function selectors(text: string): string[] {
  const parts = [''];
  let depth = 0;
  for (const char of text) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (char === ',' && depth === 0) parts.push('');
    else parts[parts.length - 1] += char;
  }
  return parts.map((part) => part.trim());
}
/** Every declaration of the rules whose selector list holds `selector`. */
function css(selector: string): string {
  const bodies = [...CSS.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].filter((rule) => selectors(rule[1]).includes(selector)).map((rule) => rule[2]);
  assert.ok(bodies.length > 0, `TodoPanel.css styles ${selector}`);
  return bodies.join('\n');
}

const OPEN = 'Status: Not done';
const DOING = 'Status: In progress';
const DONE = 'Status: Done';

const list = () => [
  entry(1, null, 'Release'),
  entry(2, 1, 'Write notes'),
  entry(3, 1, 'Ship', { inProgress: true }),
  entry(4, 1, 'Plan', { done: true }),
];

test('FR-TODO-010 AC-3: the checkbox itself shows the three states by shape, with no badge and no stripe', async () => {
  await renderTodo(list());
  const shape = (id: number) => Array.from(mark(id).querySelectorAll('svg path')).map((path) => path.getAttribute('d')).join(' ');
  assert.equal(shape(2), '', 'not done: an empty box');
  assert.match(shape(3), /^M2\.9 1\.9/, 'in progress: a triangle');
  assert.equal(mark(3).classList.contains('is-doing'), true);
  assert.equal(mark(4).classList.contains('is-done'), true);
  assert.match(css('.todo-check.is-done'), /background-image:\s*var\(--todo-check-mark\)/, 'done: the check mark');
  assert.equal(rowOf(3).querySelector('.todo-row__title')?.textContent, 'Ship', 'nothing is added to the title');
  assert.equal((rowOf(3).textContent ?? '').includes('In progress'), false, 'no badge');
  assert.doesNotMatch(CSS, /\.todo-row[^{}]*\{[^}]*border-left/u, 'no stripe at the left of a row');
  assert.doesNotMatch(css('.todo-check.is-doing') + css('.todo-mark'), /animation/u, 'nothing moves');
});

test('FR-TODO-010 AC-3: a category shows its state in the middle of the circle and its share of done entries on the ring', async () => {
  await renderTodo([entry(1, null, 'A'), entry(2, 1, 'x', { done: true }), entry(3, 1, 'y'), entry(5, null, 'B', { inProgress: true }), entry(6, 5, 'z'), entry(7, null, 'C', { done: true })]);
  const share = (id: number) => mark(id).querySelector('.todo-status__share')?.getAttribute('stroke-dasharray') ?? null;
  const triangle = (id: number) => mark(id).querySelectorAll('.todo-mark').length;
  assert.equal(share(1), '50 100', 'half of A is done');
  assert.equal(share(5), '0 100', 'none of B is done: an empty ring');
  assert.equal(triangle(1), 0, 'A is not in progress');
  assert.equal(triangle(5), 1, 'B is in progress');
  assert.equal(mark(7).querySelectorAll('.todo-status__check').length, 1, 'C is done');
  assert.match(css('.todo-status__share'), /stroke:\s*var\(--ok\)/u);
});

test('FR-TODO-010 AC-4: a click goes not done, in progress, done, not done, and the button names the present state', async () => {
  await renderTodo(list());
  for (const id of [2, 1]) {
    assert.equal(mark(id).tagName, 'BUTTON', 'a button, so Space presses it');
    assert.equal(stateName(id), OPEN);
    for (const next of [DOING, DONE, OPEN]) {
      await click(mark(id));
      assert.equal(stateName(id), next);
    }
  }
  assert.equal(mark(2).title, 'Not done (press for In progress)');
  assert.equal(mark(2).hasAttribute('aria-pressed'), false, 'the name says the state, not a pressed button');
  assert.deepEqual(server.updates.filter((update) => update.id === 2), [
    { id: 2, inProgress: true }, { id: 2, done: true }, { id: 2, done: false, inProgress: false },
  ]);
  assert.equal(todoPanelStore.getState().selectedId, null, 'a press on the mark does not select the row');
});

test('FR-TODO-010 AC-4: quick clicks each count from what the row shows, and a late answer does not put it back', async () => {
  await renderTodo(list());
  const updates = gate();
  server.updateGate = updates.held;
  const lists = gate();
  server.listGate = lists.held;
  // A list asked for before the clicks, whose answer comes after them.
  for (const handler of server.handlers) handler();
  await settle(140);
  await click(mark(2));
  assert.equal(stateName(2), DOING, 'shown at once');
  await click(mark(2));
  assert.equal(stateName(2), DONE, 'the second click counts from the first');
  server.listGate = null;
  lists.open();
  await settle();
  assert.equal(stateName(2), DONE, 'the late list does not put it back');
  await broadcast();
  assert.equal(stateName(2), DONE, 'nor does a list read while the change is on its way');
  updates.open();
  await settle(140);
  assert.equal(stateName(2), DONE);
  assert.equal(server.items.find((item) => item.id === 2)?.done, true, 'the server ends with the last state');
  await broadcast(server.items.map((item) => (item.id === 2 ? { ...item, done: false } : item)));
  assert.equal(stateName(2), OPEN, 'a later change by someone else is shown');
});

test('FR-TODO-010 AC-4: a refused change shows the reason and the state the server has', async () => {
  await renderTodo(list());
  server.refuse = 'disk full';
  await click(mark(2));
  assert.equal(stateName(2), OPEN);
  assert.equal(document.querySelector('.todo-panel__error')?.textContent, 'disk full');
});

test('FR-TODO-010 AC-4: the row menu picks one of the three states directly, with the present one checked', async () => {
  await renderTodo(list());
  await fire(rowOf(4), 'contextmenu');
  assert.deepEqual(menuText().slice(0, 5), ['Status:', '( ) Not done', '( ) In progress', '(x) Done', '---']);
  await click(menuItem('In progress'));
  assert.equal(stateName(4), DOING);
  await fire(rowOf(4), 'contextmenu');
  await click(menuItem('In progress'));
  assert.equal(server.updates.length, 1, 'picking the present state sends nothing');
});

test('FR-TODO-010 AC-6: a folded row tells how many of the entries it hides are in progress', async () => {
  await renderTodo([entry(1, null, 'A'), entry(2, 1, 'x'), entry(3, 2, 'y', { inProgress: true }), entry(4, 1, 'z', { inProgress: true }), entry(5, null, 'B', { inProgress: true }), entry(6, 5, 'w')]);
  assert.equal(document.querySelectorAll('.todo-row__under').length, 0, 'open rows show no count');
  todoPanelStore.setCollapsed(1, true);
  todoPanelStore.setCollapsed(5, true);
  await settle();
  const under = rowOf(1).querySelector('.todo-row__title .todo-row__folded + .todo-row__under');
  assert.equal(under?.textContent, '2', 'right after +3');
  assert.equal(under?.getAttribute('aria-label'), '2 hidden entries in progress');
  assert.equal(under?.querySelectorAll('.todo-mark').length, 1, 'with the same shape as the checkbox');
  assert.equal(rowOf(5).querySelectorAll('.todo-row__under').length, 0, 'its own state does not count');
});

test('FR-TODO-003 AC-14: a done row kept for the entry in progress under it looks done, counts all it folds and moves among all its siblings', async (t) => {
  t.after(() => todoPanelStore.setHideDone(false));
  await renderTodo([
    entry(1, null, 'A'), entry(2, 1, 'hidden', { done: true }), entry(3, 1, 'kept', { done: true }),
    entry(4, 3, 'going', { inProgress: true }), entry(5, 3, 'later'), entry(6, 3, 'over', { done: true }),
  ]);
  const shown = () => Array.from(document.querySelectorAll('.todo-row__id')).map((id) => id.textContent).join(' ');
  todoPanelStore.setHideDone(true);
  await settle();
  assert.equal(shown(), '#1 #3 #4 #5');
  assert.equal(rowOf(3).classList.contains('is-done'), true);
  assert.equal(stateName(3), DONE);
  await fire(rowOf(3), 'contextmenu');
  assert.equal(menuItem('Move up')?.getAttribute('aria-disabled') === 'true', false, 'the hidden #2 is above it');
  assert.equal(menuItem('Move down')?.getAttribute('aria-disabled') === 'true', true);
  await key(document.activeElement, 'Escape');
  await click(rowOf(3).querySelector('.todo-fold'));
  assert.equal(shown(), '#1 #3');
  assert.equal(rowOf(3).querySelector('.todo-row__folded')?.textContent, '+3');
  assert.equal(rowOf(3).querySelector('.todo-row__under')?.textContent, '1');
});

test('FR-TODO-003 AC-14: a sub-entry added under a kept done row stays on screen', async (t) => {
  t.after(() => todoPanelStore.setHideDone(false));
  await renderTodo([entry(1, null, 'A'), entry(3, 1, 'kept', { done: true }), entry(4, 3, 'going', { inProgress: true })]);
  todoPanelStore.setHideDone(true);
  await settle();
  await fire(rowOf(3), 'contextmenu');
  await click(menuItem('Add sub-entry'));
  const field = document.querySelector('.todo-row--new textarea');
  await type(field, 'new work');
  await key(field, 'Enter');
  assert.deepEqual(server.added, ['new work']);
  await broadcast([...server.items, entry(99, 3, 'new work')]);
  assert.equal(rowOf(99).querySelector('.todo-row__title')?.textContent, 'new work');
});

// jsdom does no layout: a window that is moved by its transform is reported where the transform puts it.
function measureWindows(t: TestContext, win: View, width: number): void {
  const { innerWidth, innerHeight } = win;
  const measure = win.HTMLElement.prototype.getBoundingClientRect;
  Object.assign(win, { innerWidth: width, innerHeight: 900 });
  win.HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    if (!this.classList.contains('window-dialog')) return measure.call(this);
    const [x, y] = (/translate\(([-\d.]+)px, ?([-\d.]+)px\)/u.exec(this.style.transform) ?? ['', '0', '0']).slice(1).map(Number);
    return new win.DOMRect(x, y, parseFloat(this.style.width), 0);
  };
  t.after(() => {
    win.HTMLElement.prototype.getBoundingClientRect = measure;
    Object.assign(win, { innerWidth, innerHeight });
  });
}
/** How far the middle of the open question is from the middle of its window. */
function offCentre(win: View): number {
  const box = win.document.querySelector<HTMLElement>('.window-dialog-layer-modal .window-dialog');
  assert.ok(box !== null, 'the question is open');
  const { left, width } = box.getBoundingClientRect();
  return left + width / 2 - win.innerWidth / 2;
}
async function askDelete(id: number, win: View): Promise<void> {
  await fire(rowOf(id, win.document), 'contextmenu');
  await click(menuItem('Delete', win.document));
  await settle(40);
}

test('FR-TODO-007 AC-10: the delete question opens in the middle of the page, and on a phone', async (t) => {
  for (const [width, phone] of [[1500, false], [390, true]] as const) {
    measureWindows(t, view(), width);
    await renderTodo(list(), { phone });
    await askDelete(2, view());
    assert.equal(offCentre(view()), 0, String(width));
    await cleanup();
  }
});

test('FR-TODO-007 AC-10: the question for removing a detail opens in the middle, and the focus is on Cancel', async (t) => {
  measureWindows(t, view(), 1500);
  await renderTodo([entry(1, null, 'A'), entry(2, 1, 'x', { detail: 'some text' })]);
  await click(document.querySelector('.todo-detail'));
  await click(document.querySelector('.todo-detail-edit__clear'));
  await settle(40);
  assert.equal(offCentre(view()), 0);
  assert.equal(document.activeElement?.textContent, 'Cancel');
});

test('FR-TODO-007 AC-10: in the separate window the question opens in the middle of that window', async (t) => {
  measureWindows(t, view(), 1500);
  await renderTodo(list());
  const win = await popOut();
  measureWindows(t, win, 700);
  await askDelete(2, win);
  assert.equal(document.querySelectorAll('.window-dialog-layer-modal').length, 0, 'not in the page');
  assert.equal(offCentre(win), 0);
});

/** Gives the window another width, as a browser resize does. */
async function resizeTo(win: View, width: number): Promise<void> {
  Object.assign(win, { innerWidth: width });
  await fire(win.document.documentElement, 'resize', { bubbles: true });
  await settle(40);
}

test('FR-TODO-007 AC-10: an open question stays in the middle when its window changes size, also after a key press', async (t) => {
  measureWindows(t, view(), 1500);
  await renderTodo(list());
  await askDelete(2, view());
  await resizeTo(view(), 900);
  assert.equal(offCentre(view()), 0, 'narrower');
  await key(document.activeElement, 'Tab');
  await resizeTo(view(), 1300);
  assert.equal(offCentre(view()), 0, 'wider');
});

test('FR-TODO-007 AC-10: in the separate window an open question follows that window until it is dragged', async (t) => {
  measureWindows(t, view(), 1500);
  await renderTodo(list());
  const win = await popOut();
  measureWindows(t, win, 900);
  await askDelete(2, win);
  await resizeTo(win, 1100);
  assert.equal(offCentre(win), 0);

  const bar = win.document.querySelector('.window-dialog-layer-modal .window-dialog-titlebar');
  await fire(bar, 'mousedown', { clientX: 400, clientY: 200 });
  await fire(bar, 'mouseup', { clientX: 400, clientY: 200 });
  await resizeTo(win, 1000);
  assert.equal(offCentre(win), 0, 'a press on the title bar is no drag');

  await fire(bar, 'mousedown', { clientX: 400, clientY: 200 });
  await fire(bar, 'mousemove', { clientX: 300, clientY: 200 });
  await fire(bar, 'mouseup', { clientX: 300, clientY: 200 });
  await settle(40);
  assert.equal(offCentre(win), -100, 'dragged to the left');
  await resizeTo(win, 1200);
  assert.equal(offCentre(win), -200, 'it stays where it was put');
  await resizeTo(win, 500);
  assert.equal(offCentre(win) <= 22, true, 'and inside a window that shrank');
});

test('FR-TODO-010 AC-7: a row has one button, More, which opens the row menu', async () => {
  await renderTodo(list());
  const actions = rowOf(2).querySelectorAll('.todo-row__actions button');
  assert.deepEqual(Array.from(actions).map((button) => button.getAttribute('aria-label')), ['More']);
  const more = actions[0] as HTMLButtonElement;
  assert.equal(more.getAttribute('aria-haspopup'), 'menu');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
  more.focus();
  await click(more);
  assert.equal(more.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(menuText(), [
    'Status:', '(x) Not done', '( ) In progress', '( ) Done', '---',
    'Add detail', 'Edit title', '---', 'Add at the same level', 'Add sub-entry', '---', 'Move up', 'Move down', '---', 'Delete',
  ]);
  await settle(40);
  await key(document.activeElement, 'Escape');
  assert.equal(document.querySelectorAll('.context-menu').length, 0);
  assert.equal(document.activeElement === more, true, 'the focus is back on More');
  assert.equal(more.getAttribute('aria-expanded'), 'false');
});

test('FR-TODO-010 AC-7: More hides by opacity, so Tab reaches it, and shows on hover, selection and focus', () => {
  const hidden = css('.todo-row__actions');
  assert.match(hidden, /display:\s*inline-flex/u);
  assert.match(hidden, /opacity:\s*0/u);
  assert.doesNotMatch(CSS, /\.todo-row__actions[^{}]*\{[^}]*(?:display:\s*none|visibility:\s*hidden)/u);
  assert.match(css('.todo-row:is(:hover, .is-selected, .has-menu, :has(:focus-visible)) .todo-row__actions'), /opacity:\s*1/u);
});

test('FR-TODO-010 AC-7: on a phone More is always shown, 36px, and opens the same menu; the marks get a larger touch area', async () => {
  await renderTodo(list(), { phone: true });
  const more = rowOf(2).querySelector('.todo-row__actions button');
  assert.equal(rowOf(2).querySelectorAll('.todo-row__actions button').length, 1);
  await click(more);
  await settle(40);
  assert.deepEqual(menuText().slice(0, 4), ['Status:', '(x) Not done', '( ) In progress', '( ) Done']);
  await click(menuItem('Edit title'));
  await settle(120);
  assert.equal(document.activeElement?.classList.contains('todo-row__title-input'), true, 'closing the menu does not take the focus from the title');
  assert.match(css('.todo-panel--mobile .todo-row__actions'), /opacity:\s*1/u);
  assert.match(css('.todo-panel--mobile .todo-row .todo-row__end'), /max-width:\s*25%/u, 'a long label leaves the title its room');
  assert.match(css('.todo-panel--mobile .todo-row__action'), /width:\s*36px;\s*height:\s*36px/u);
  assert.match(css('.todo-panel--mobile button.todo-check::after'), /inset:\s*-11px -6px/u);
  assert.match(css('.todo-row button'), /min-height:\s*0/u, 'the 44px a phone gives every button would stretch the checkbox');
});

test('FR-TODO-010 AC-8: a change made elsewhere shows without a reload, in the panel and in the separate window', async () => {
  await renderTodo(list());
  await broadcast(server.items.map((item) => (item.id === 2 ? { ...item, inProgress: true } : item)));
  assert.equal(stateName(2), DOING);
  const popup = await popOut();
  assert.equal(stateName(2, popup.document), DOING, 'the list is in the separate window');
  await broadcast(server.items.map((item) => (item.id === 2 ? { ...item, inProgress: false, done: true } : item)));
  assert.equal(stateName(2, popup.document), DONE);
  await click(rowOf(2, popup.document).querySelector('.todo-row__actions button'));
  assert.equal(menuText(popup.document)[0], 'Status:', 'its menu opens there');
  assert.equal(document.querySelectorAll('.context-menu').length, 0, 'not in the page');
});

test('FR-TODO-010 AC-3: both catalogues say in progress only of the in-progress state', () => {
  const ko = JSON.parse(readFileSync(new URL('../../public/locales/messages.ko.json', import.meta.url), 'utf8')) as Record<string, string>;
  const saying = (catalogue: Record<string, string>, words: RegExp) => Object.keys(catalogue).filter((name) => name.startsWith('todo.') && words.test(catalogue[name])).sort();
  assert.deepEqual(saying(ko, /진행 중/u), ['todo.doingHidden.other', 'todo.state.doing']);
  assert.deepEqual(saying(en, /in progress/iu), ['todo.doingHidden.one', 'todo.doingHidden.other', 'todo.state.doing']);
  assert.deepEqual([ko['todo.state.open'], ko['todo.state.doing'], ko['todo.state.done']], ['미완료', '진행 중', '완료']);
});

// @req FR-TODO-003 AC-15
test('FR-TODO-003 AC-15: the list scrolls as far as its rows, also after entries are gone', async (t: TestContext) => {
  const ROW = 30;
  const many = [entry(1, null, 'A'), ...Array.from({ length: 19 }, (_, index) => entry(index + 2, 1, `x${index}`))];
  // jsdom lays nothing out: each mark is on its own 30px row, and the list is as tall as the taller of
  // its rows and the dotted tree laid over them, as in a browser.
  t.mock.method(view().HTMLElement.prototype, 'getBoundingClientRect', function rect(this: HTMLElement) {
    const marks = [...document.querySelectorAll('[data-todo-anchor]')];
    const index = marks.indexOf(this);
    const top = index < 0 ? 0 : index * ROW + 8;
    return { left: 10, right: 24, top, bottom: top + 14, width: 14, height: 14, x: 10, y: top, toJSON: () => null };
  });
  const rowsHeight = () => document.querySelectorAll('[data-todo-anchor]').length * ROW;
  const treeHeight = () => Number(document.querySelector('.todo-tree-lines')?.getAttribute('height'));
  t.mock.getter(view().Element.prototype, 'scrollHeight', function scrollHeight(this: Element) {
    return this.classList.contains('todo-panel__list') ? Math.max(rowsHeight(), treeHeight() || 0) : 0;
  });
  const list = () => document.querySelector('.todo-panel__list')!;

  await renderTodo(many);
  assert.equal(list().scrollHeight, 20 * ROW);
  assert.ok(treeHeight() >= 19 * ROW + 8, 'the tree reaches the mark of the last row');
  await broadcast(many.slice(0, 3));
  assert.equal(rowsHeight(), 3 * ROW, 'the entries are gone');
  assert.equal(list().scrollHeight, 3 * ROW, 'and so is the room they took');
  assert.ok(treeHeight() >= 2 * ROW + 8, 'the tree still reaches the last row');
});
