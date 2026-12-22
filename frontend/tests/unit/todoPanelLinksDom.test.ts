// FR-TODO-011: links in to-do titles, and titles over the limit, in the real panel under jsdom.
// @req FR-TODO-011
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { act, cleanup, click, en, entry, fire, key, menuItem, menuText, popOut, renderTodo, rowOf, server, settle, todoPanelStore, type, view, type View } from './todoDomHarness.ts';

test.afterEach(cleanup);

const URL_473 = 'https://github.com/Snoworca/BuilderGate/issues/473';
const TITLE = `Fix [#473](${URL_473})`;
const list = () => [entry(1, null, 'Release'), entry(2, 1, TITLE), entry(3, 1, 'Plain')];
const linkOf = (id: number, doc: Document = document) => rowOf(id, doc).querySelector<HTMLAnchorElement>('.todo-row__title a');
const titleField = () => document.querySelector<HTMLTextAreaElement>('textarea.todo-row__title-input');
const titleProblem = () => document.querySelector('.todo-title-error')?.textContent ?? null;

/** What a window opened and copied. */
function watch(win: View) {
  const seen = { opened: [] as string[], copied: [] as string[], refused: false };
  win.open = ((...args: unknown[]) => { seen.opened.push(args.join(' ')); return null; }) as View['open'];
  Object.defineProperty(win.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { if (seen.refused) throw new Error('denied'); seen.copied.push(text); } },
  });
  win.document.execCommand = () => false;
  return { ...seen, refuseCopy: () => { seen.refused = true; } };
}

test('FR-TODO-011 AC-1 AC-3 AC-5: a title link opens a new tab without handing over this window, and tells its address', async () => {
  await renderTodo(list());
  const link = linkOf(2);
  assert.equal(rowOf(2).querySelector('.todo-row__title')?.textContent, 'Fix #473');
  assert.equal(link?.getAttribute('href'), URL_473);
  assert.equal(link?.target, '_blank');
  assert.equal(link?.rel, 'noopener noreferrer');
  assert.equal(link?.title, URL_473, 'the link shows its address');
  assert.equal(rowOf(2).querySelector<HTMLElement>('.todo-row__title')?.title, 'Fix #473', 'the title shows its words');
  assert.equal(link?.getAttribute('draggable'), 'false', 'dragging the link drags the row');
  assert.equal(rowOf(2).getAttribute('draggable'), 'true');
});

test('FR-TODO-011 AC-3: a click on the link opens it and neither selects the row nor starts the title edit', async () => {
  await renderTodo(list());
  assert.equal((await click(linkOf(2))).defaultPrevented, false, 'the browser opens it');
  assert.equal(todoPanelStore.getState().selectedId, null);
  await fire(linkOf(2), 'dblclick');
  assert.equal(titleField() === null, true, 'a double click on the link edits nothing');
  await fire(rowOf(2).querySelector('.todo-row__title'), 'dblclick');
  assert.equal(titleField()?.value, TITLE, 'the title is edited as written');
});

test('FR-TODO-011 AC-2: a title never becomes markup', async () => {
  await renderTodo([entry(1, null, '<img src=x onerror=alert(1)> [x](javascript:alert) <b>b</b>')]);
  const title = rowOf(1).querySelector('.todo-row__title');
  assert.equal(title?.textContent, '<img src=x onerror=alert(1)> [x](javascript:alert) <b>b</b>');
  assert.equal(title?.querySelectorAll('*').length, 0);
});

test('FR-TODO-011 AC-4: a right click on a link adds open and copy to the row menu', async () => {
  await renderTodo(list());
  const seen = watch(view());
  await fire(rowOf(2).querySelector('.todo-row__title'), 'contextmenu');
  assert.equal(menuText().includes('Open link'), false, 'not beside the link');
  await key(document.querySelector('.context-menu-item'), 'Escape');
  assert.equal(await fire(linkOf(2), 'contextmenu'), true, 'the app menu, not the browser one');
  assert.deepEqual(menuText().slice(0, 4), ['Open link', 'Copy link address', '---', 'Status:']);
  await click(menuItem('Open link'));
  assert.deepEqual(seen.opened, [`${URL_473} _blank noopener,noreferrer`]);
  await fire(linkOf(2), 'contextmenu');
  await click(menuItem('Copy link address'));
  assert.deepEqual(seen.copied, [URL_473]);
  assert.equal(document.querySelector('.todo-panel__error') === null, true);
  seen.refuseCopy();
  await fire(linkOf(2), 'contextmenu');
  await click(menuItem('Copy link address'));
  assert.equal(document.querySelector('.todo-panel__error')?.textContent, en['todo.link.copyFailed'], 'a copy that failed says so');
});

test('FR-TODO-011 AC-4: in the separate window the link opens and is copied from that window', async () => {
  await renderTodo(list());
  const popup = await popOut();
  const page = watch(view());
  const seen = watch(popup);
  await fire(linkOf(2, popup.document), 'contextmenu');
  await click(menuItem('Open link', popup.document));
  await fire(linkOf(2, popup.document), 'contextmenu');
  await click(menuItem('Copy link address', popup.document));
  assert.deepEqual([seen.opened.length, seen.copied.length], [1, 1]);
  assert.deepEqual([page.opened.length, page.copied.length], [0, 0]);
});

const tooLong = (count: number) => `A title can have up to 500 characters, addresses included. It has ${count} now.`;

test('FR-TODO-011 AC-6: a title over 500 characters is not saved or cut on leaving; the field stays with the reason', async () => {
  await renderTodo(list());
  await fire(rowOf(3).querySelector('.todo-row__title'), 'dblclick');
  const field = titleField();
  assert.equal(field?.hasAttribute('maxlength'), false, 'the browser does not cut a paste');
  await type(field, 'a'.repeat(501));
  assert.equal(titleProblem(), null, 'nothing is said while typing');
  await fire(field, 'focusout');
  assert.equal(titleField()?.value.length, 501, 'the field stays with what was typed');
  assert.equal(titleProblem(), tooLong(501));
  assert.equal(titleField()?.getAttribute('aria-invalid'), 'true');
  assert.equal(document.getElementById(titleField()?.getAttribute('aria-describedby') ?? '')?.textContent, tooLong(501));
  assert.equal(server.updates.length, 0);

  await fire(rowOf(2).querySelector('.todo-row__title'), 'dblclick');
  assert.equal(titleField()?.value.length, 501, 'editing another title does not drop it');
  assert.equal(document.activeElement === titleField(), true, 'the focus is on it');

  await type(titleField(), 'a'.repeat(500));
  assert.equal(titleProblem(), null, 'within the limit the reason goes');
  await key(titleField(), 'Enter');
  assert.deepEqual(server.updates, [{ id: 3, title: 'a'.repeat(500) }]);
  assert.equal(titleField() === null, true);
});

test('FR-TODO-011 AC-6: Escape leaves an overlong title as it was', async () => {
  await renderTodo(list());
  await fire(rowOf(3).querySelector('.todo-row__title'), 'dblclick');
  await type(titleField(), 'a'.repeat(501));
  await key(titleField(), 'Enter');
  assert.equal(titleProblem(), tooLong(501));
  await key(titleField(), 'Escape');
  assert.equal(rowOf(3).querySelector('.todo-row__title')?.textContent, 'Plain');
  assert.equal(server.updates.length, 0);
});

test('FR-TODO-011 AC-6: a new entry over 500 characters is not added or cut; the box stays with the reason', async () => {
  await renderTodo(list());
  await click(document.querySelector(`button[aria-label="${en['todo.addCategory']}"]`));
  const box = () => document.querySelector<HTMLTextAreaElement>('.todo-row--new textarea');
  assert.equal(box()?.hasAttribute('maxlength'), false);
  await type(box(), 'b'.repeat(502));
  await key(box(), 'Enter');
  assert.equal(titleProblem(), tooLong(502));
  assert.equal(box()?.value.length, 502);
  assert.equal(server.added.length, 0);
  await fire(rowOf(3), 'contextmenu');
  await click(menuItem('Add at the same level'));
  assert.equal(box()?.value.length, 502, 'asking for another box does not drop it');
  await type(box(), 'b'.repeat(500));
  await key(box(), 'Enter');
  assert.deepEqual(server.added, ['b'.repeat(500)]);
  await settle();
});

/** The row's title field, left with more than a title may have. */
async function leaveOverlong(id: number): Promise<void> {
  await fire(rowOf(id).querySelector('.todo-row__title'), 'dblclick');
  await type(titleField(), 'a'.repeat(501));
  await fire(titleField(), 'focusout');
  assert.equal(titleProblem(), tooLong(501));
}
const button = (label: string, within: ParentNode = document) => within.querySelector(`button[aria-label="${label}"]`);

test('FR-TODO-011 AC-6: folding, or hiding done entries, does not drop an overlong title; the focus goes back to it', async () => {
  await renderTodo(list());
  await leaveOverlong(3);
  const ways: Array<[string, () => Element | null]> = [
    ['fold', () => rowOf(1).querySelector('.todo-fold')],
    ['hide done in the category', () => rowOf(1).querySelector('.todo-row__done-toggle')],
    ['hide done', () => button(en['todo.hideDone'])],
  ];
  for (const [name, control] of ways) {
    view().document.querySelector<HTMLElement>('.terminal-stand-in')?.focus();
    await click(control());
    assert.equal(titleField()?.value.length, 501, name);
    assert.equal(document.activeElement === titleField(), true, `${name}: the focus is on the title`);
  }
  await fire(document.querySelector('.todo-panel__list'), 'contextmenu');
  await click(menuItem(en['todo.hideDone']));
  assert.equal(titleField()?.value.length, 501, 'hide done in the panel menu');
  assert.deepEqual(todoPanelStore.getState().collapsed, {});
  assert.equal(todoPanelStore.getState().hideDone, false);

  await key(titleField(), 'Escape');
  await click(rowOf(1).querySelector('.todo-fold'));
  assert.deepEqual(todoPanelStore.getState().collapsed, { 1: true }, 'with no title waiting it folds');
});

test('FR-TODO-011 AC-6: closing the panel, or an entry hidden from elsewhere, keeps the overlong title for when it shows again', async () => {
  await renderTodo(list());
  await leaveOverlong(3);
  await act(async () => { todoPanelStore.setOpen(false); });
  await settle();
  assert.equal(titleField() === null, true);
  await act(async () => { todoPanelStore.setOpen(true); });
  await settle();
  assert.equal(titleField()?.value.length, 501, 'the panel was closed and opened');
  assert.equal(titleProblem(), tooLong(501));

  await act(async () => { todoPanelStore.setCollapsed(1, true); });
  assert.equal(titleField() === null, true);
  await act(async () => { todoPanelStore.setCollapsed(1, false); });
  assert.equal(titleField()?.value.length, 501, 'its parent was folded and unfolded');

  await key(titleField(), 'Escape');
  await fire(rowOf(3).querySelector('.todo-row__title'), 'dblclick');
  assert.equal(titleField()?.value, 'Plain', 'Escape gives it up');
});

test('FR-TODO-011 AC-6: an overlong title goes out into the separate window as it is', async () => {
  await renderTodo(list());
  await leaveOverlong(3);
  const win = await popOut();
  const field = win.document.querySelector<HTMLTextAreaElement>('textarea.todo-row__title-input');
  assert.equal(field?.value.length, 501);
  assert.equal(win.document.querySelector('.todo-title-error')?.textContent, tooLong(501));
  await key(field, 'Escape');
});

test('FR-TODO-007 AC-5: the title field wraps and grows with its text; Enter saves, and a pasted line break becomes a space', async () => {
  await renderTodo(list());
  Object.defineProperty(view().HTMLTextAreaElement.prototype, 'scrollHeight', { configurable: true, get(this: HTMLTextAreaElement) { return 20 * Math.ceil(Math.max(1, this.value.length) / 30); } });
  try {
    await fire(rowOf(3).querySelector('.todo-row__title'), 'dblclick');
    assert.equal(titleField()?.style.height, '20px');
    await type(titleField(), 'a'.repeat(70));
    assert.equal(titleField()?.style.height, '60px');
    await fire(titleField(), 'dblclick');
    await type(titleField(), 'one\r\n two\n\nthree');
    assert.equal(titleField()?.value, 'one two three');
    await key(titleField(), 'Enter');
    assert.deepEqual(server.updates, [{ id: 3, title: 'one two three' }]);
  } finally {
    delete (view().HTMLTextAreaElement.prototype as unknown as Record<string, unknown>).scrollHeight;
  }
});

test('FR-TODO-007 AC-5: the Enter that ends an IME composition does not save the title or add the entry', async () => {
  await renderTodo(list());
  await fire(rowOf(3).querySelector('.todo-row__title'), 'dblclick');
  await type(titleField(), 'Plan B');
  await key(titleField(), 'Enter', { isComposing: true });
  // Safari ends the composition first and marks its Enter with 229.
  await key(titleField(), 'Enter', { keyCode: 229 } as KeyboardEventInit);
  assert.equal(titleField()?.value, 'Plan B');
  assert.equal(server.updates.length, 0);
  await key(titleField(), 'Enter');
  assert.deepEqual(server.updates, [{ id: 3, title: 'Plan B' }]);
});

test('FR-TODO-007 AC-5: on a phone the title field is 16px, so iOS does not zoom in', () => {
  const css = readFileSync(new URL('../../src/components/Todo/TodoPanel.css', import.meta.url), 'utf8');
  assert.match(css, /\.todo-panel--mobile \.todo-row__input \{[^}]*font-size:\s*16px/u);
});

test('FR-TODO-011 AC-7: the place More appears in is kept free beside the title', () => {
  const read = (path: string) => readFileSync(new URL(`../../src/${path}`, import.meta.url), 'utf8');
  const css = read('components/Todo/TodoPanel.css');
  const number = (pattern: RegExp, text = css) => Number(pattern.exec(text)?.[1] ?? NaN);
  const kept = number(/\n\.todo-row__end \{[^}]*min-width:\s*(\d+)px/u);
  const actions = /\n\.todo-row__actions \{([^}]*)\}/u.exec(css)?.[1] ?? '';
  const padding = /padding:\s*0 (\d+)px 0 (\d+)px/u.exec(actions);
  const button = number(/\n\.icon-button \{[^}]*\n\s*width:\s*(\d+)px/u, read('components/common/IconButton.css'));
  assert.ok(kept >= button + Number(padding?.[1]) + Number(padding?.[2]), `${kept}px kept for a ${button}px button and its padding`);
  assert.match(css, /\.todo-panel--mobile \.todo-row__actions \{[^}]*position:\s*static/u, 'on a phone it stands beside the title');
});
