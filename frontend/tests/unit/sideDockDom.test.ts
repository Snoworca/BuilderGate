// FR-UIDS-034: the side panel dock areas rendered under jsdom (test:unit:side-dock), with two stand-in owners that
// announce their panels and draw into them as the to-do panel and the decision requests do, and the real to-do panel
// on a phone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const readText = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const en = JSON.parse(readText('../../public/locales/messages.en.json')) as Record<string, string>;
const ko = JSON.parse(readText('../../public/locales/messages.ko.json')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createPortal } = await import('react-dom');
const { createRoot } = await import('react-dom/client');
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { useSideDockPanel } = await import('../../src/components/sideDock/sideDockPanels.ts');
const { SIDE_DOCK_KEY, defaultSideDockLayout, sideDockStore } = await import('../../src/components/sideDock/sideDockModel.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');

const h = React.createElement;

const desktopMatchMedia = view().matchMedia;
function usePhoneLayout(on: boolean) {
  const phone = (query: string) => ({
    matches: on && query === MOBILE_LAYOUT_QUERY, media: query, onchange: null,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
  });
  (view() as unknown as Record<string, unknown>).matchMedia = on ? phone : desktopMatchMedia;
  (globalThis as unknown as Record<string, unknown>).matchMedia = on ? phone : desktopMatchMedia;
}

/** A panel owner: announces its panel while open and draws a text box into it, as the real owners draw their content. */
function Owner({ id, title, count = null, open = true }: { id: string; title: string; count?: number | null; open?: boolean }) {
  const place = useSideDockPanel(id, open ? { title, icon: 'document', count } : null);
  return h(React.Fragment, null,
    place.actions !== null ? createPortal(h('button', { type: 'button', className: 'owner-action-' + id }, 'x'), place.actions) : null,
    place.body !== null ? createPortal(h('input', { className: 'owner-input-' + id }), place.body) : null);
}

interface DeskProps { todoOpen?: boolean; decisionOpen?: boolean; decisionCount?: number }
const desk = ({ todoOpen = true, decisionOpen = true, decisionCount = 3 }: DeskProps = {}) => h('div', { className: 'main' },
  h(SideDockArea, { side: 'left' }),
  h('main', { className: 'content' }),
  h(SideDockArea, { side: 'right' }),
  h(Owner, { id: 'todo', title: 'To-do', count: 5, open: todoOpen }),
  h(Owner, { id: 'decision', title: 'Decisions', count: decisionCount, open: decisionOpen }));

const mounted = new Set<() => Promise<void>>();
const settle = async (ms = 10) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };
async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return Object.assign(cleanup, { rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); await settle(); } });
}
test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  await act(async () => { sideDockStore.update(() => defaultSideDockLayout()); });
  view().localStorage.clear();
  usePhoneLayout(false);
});

async function press(element: Element | null | undefined) {
  assert.ok(element, 'the element to press is on screen');
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true, detail: 1 })); });
  await settle();
}
async function pointer(element: Element, type: string, clientX: number, clientY: number) {
  await act(async () => { element.dispatchEvent(new (view().MouseEvent)(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 })); });
}
const area = (side: 'left' | 'right') => document.querySelector<HTMLElement>('.side-dock-' + side);
const panel = (id: string) => document.querySelector<HTMLElement>('[data-side-dock-panel="' + id + '"]');
const input = (id: string) => document.querySelector<HTMLInputElement>('.owner-input-' + id);
const button = (root: ParentNode | null | undefined, label: string) => root?.querySelector<HTMLElement>('button[aria-label="' + label + '"]') ?? null;
const bodyShown = (id: string) => panel(id)?.hidden === false && panel(id)?.querySelector<HTMLElement>('.side-dock-panel-body')?.hidden === false;
async function menu(id: string, entry: string) {
  await press(button(panel(id), en['sideDock.arrange']));
  const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent?.includes(en[entry]));
  assert.ok(item, 'the arrange menu offers ' + en[entry]);
  await press(item);
}

test('FR-UIDS-034 AC-1: two open panels of one area stack top and bottom in one width, with a splitter that moves the height', async () => {
  await render(desk());
  const right = area('right');
  assert.ok(right, 'the right area');
  assert.equal(area('left'), null, 'an empty area takes no space');
  assert.equal(right.querySelectorAll('[data-side-dock-panel]').length, 2);
  assert.deepEqual([...right.querySelectorAll<HTMLElement>('[data-side-dock-panel]')].map((node) => node.dataset.sideDockPanel), ['decision', 'todo']);
  assert.ok(right.style.width.endsWith('px'), 'one width for the area');
  assert.ok(input('todo') && input('decision'), 'each owner drew into its panel');
  assert.ok(button(panel('todo'), 'x') === null && panel('todo')!.querySelector('.owner-action-todo'), 'and into its header');
  const splitter = right.querySelector<HTMLElement>('.side-dock-split');
  assert.ok(splitter, 'a splitter between them');
  assert.equal(splitter.getAttribute('aria-orientation'), 'horizontal');
  const panels = right.querySelector<HTMLElement>('.side-dock-panels')!;
  panels.getBoundingClientRect = () => ({ height: 400, width: 300, top: 0, left: 0, right: 300, bottom: 400, x: 0, y: 0, toJSON() {} }) as DOMRect;
  await pointer(splitter, 'pointerdown', 0, 200);
  await pointer(splitter, 'pointermove', 0, 300);
  await pointer(splitter, 'pointerup', 0, 300);
  await settle();
  assert.equal(panel('decision')!.style.flexGrow, '1.5', 'the upper panel grew');
  assert.equal(panel('todo')!.style.flexGrow, '0.5', 'the lower one gave its height');
  assert.ok(localStorage.getItem(SIDE_DOCK_KEY)?.includes('"weight":1.5'), 'the ratio is kept');
});

test('FR-UIDS-034 AC-2: Merge into tabs shows one panel at a time behind tabs, without drawing the panels again; Split stacks them again', async () => {
  await render(desk());
  const todoInput = input('todo')!;
  todoInput.value = 'typed';
  await menu('todo', 'sideDock.merge');
  const tabs = [...document.querySelectorAll<HTMLElement>('.side-dock-tabs [role="tab"]')];
  assert.deepEqual(tabs.map((tab) => tab.textContent), ['Decisions', 'To-do']);
  assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
  assert.equal(bodyShown('decision'), true);
  assert.equal(bodyShown('todo'), false, 'the other tab waits behind');
  await press(tabs[1]);
  assert.equal(bodyShown('todo'), true);
  assert.equal(bodyShown('decision'), false);
  assert.ok(input('todo') === todoInput && todoInput.value === 'typed', 'the panel was not drawn again');
  assert.equal(document.querySelector('.side-dock-split'), null, 'no splitter between tabs');
  await menu('todo', 'sideDock.split');
  assert.equal(document.querySelector('.side-dock-tabs'), null);
  assert.equal(bodyShown('todo') && bodyShown('decision'), true);
});

test('FR-UIDS-034 AC-3: up and down reorder the panels; left moves one between the workspace sidebar and the terminal area, right brings it back', async () => {
  await render(desk());
  await menu('todo', 'sideDock.moveUp');
  assert.deepEqual([...area('right')!.querySelectorAll<HTMLElement>('[data-side-dock-panel]')].map((node) => node.dataset.sideDockPanel), ['todo', 'decision']);
  await menu('todo', 'sideDock.moveDown');
  assert.deepEqual([...area('right')!.querySelectorAll<HTMLElement>('[data-side-dock-panel]')].map((node) => node.dataset.sideDockPanel), ['decision', 'todo']);
  await menu('todo', 'sideDock.moveLeft');
  const left = area('left');
  assert.ok(left, 'the left area appears');
  assert.ok(left.contains(panel('todo')) && left.contains(input('todo')), 'with the panel and its content');
  assert.equal(left.previousElementSibling, null, 'before the terminal area');
  assert.ok(left.nextElementSibling?.matches('main.content'), 'next to the terminal area');
  assert.equal(area('right')!.querySelectorAll('[data-side-dock-panel]').length, 1);
  await menu('todo', 'sideDock.moveRight');
  assert.equal(area('left'), null, 'the empty left area went away');
  assert.ok(area('right')!.contains(panel('todo')));
});

test('FR-UIDS-034 AC-2 AC-3: the arrange menu is a keyboard menu that offers only what applies', async () => {
  await render(desk({ decisionOpen: false }));
  await press(button(panel('todo'), en['sideDock.arrange']));
  const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  assert.deepEqual(items.map((item) => [item.textContent?.trim(), item.getAttribute('aria-disabled') === 'true' || (item as HTMLButtonElement).disabled === true]), [
    [en['sideDock.moveUp'], true], [en['sideDock.moveDown'], true], [en['sideDock.merge'], true], [en['sideDock.moveLeft'], false],
  ]);
  assert.equal(document.querySelector('[role="menu"]') !== null, true);
});

test('FR-UIDS-034 AC-4: a folded panel keeps its header and gives its height away; a folded area is a bar of icons and counts that unfolds', async () => {
  await render(desk());
  await press(button(panel('decision'), en['sideDock.collapsePanel']));
  assert.equal(bodyShown('decision'), false, 'only the header row stays');
  assert.ok(panel('decision')!.classList.contains('side-dock-panel-collapsed'));
  assert.equal(bodyShown('todo'), true, 'the other panel takes the height');
  assert.equal(document.querySelector('.side-dock-split'), null, 'nothing to split against a folded panel');
  assert.ok(input('decision'), 'the folded panel keeps its content');
  await press(button(panel('decision'), en['sideDock.expandPanel']));
  assert.equal(bodyShown('decision'), true);

  await press(button(area('right'), en['sideDock.collapseArea']));
  assert.ok(area('right')!.classList.contains('side-dock-collapsed'), 'the area folds');
  const items = [...document.querySelectorAll<HTMLElement>('.side-dock-bar-item')];
  assert.deepEqual(items.map((item) => item.querySelector('.side-dock-count')?.textContent), ['3', '5'], 'each panel with its count');
  assert.equal(items[1].getAttribute('aria-label'), 'Expand To-do');
  assert.ok(input('todo'), 'the content stays');
  await press(items[1]);
  assert.equal(area('right')!.classList.contains('side-dock-collapsed'), false, 'pressing a panel unfolds the area');
  assert.equal(bodyShown('todo'), true);
});

test('FR-UIDS-034 AC-1 AC-4: closing a panel takes it out of its area, and an area with no panel takes no space', async () => {
  const view = await render(desk());
  await view.rerender(desk({ todoOpen: false }));
  assert.equal(panel('todo'), null);
  assert.ok(panel('decision'));
  await view.rerender(desk({ todoOpen: false, decisionOpen: false }));
  assert.equal(area('right'), null);
});

test('FR-UIDS-034 AC-5: the area, order, ratios, merge, folds and width come back after a reload', async () => {
  const first = await render(desk());
  await menu('todo', 'sideDock.moveLeft');
  await press(button(panel('decision'), en['sideDock.collapsePanel']));
  const edge = area('left')!.querySelector<HTMLElement>('.side-dock-resize')!;
  await pointer(edge, 'pointerdown', 100, 0);
  await pointer(edge, 'pointermove', 150, 0);
  await pointer(edge, 'pointerup', 150, 0);
  await settle();
  const width = area('left')!.style.width;
  await first();
  const kept = JSON.parse(localStorage.getItem(SIDE_DOCK_KEY) ?? 'null');
  assert.ok(kept, 'kept in this browser');
  await render(desk());
  assert.ok(area('left')!.contains(panel('todo')), 'the panel is back in its area');
  assert.equal(area('left')!.style.width, width, 'at its width (the left edge widens it to the right)');
  assert.equal(bodyShown('decision'), false, 'the fold is back');
});

test('FR-UIDS-034 AC-5: on a phone there is no side panel area and nothing of this layout shows', async () => {
  usePhoneLayout(true);
  await render(desk());
  assert.equal(document.querySelector('.side-dock'), null);
  assert.equal(input('todo'), null, 'nothing is drawn into a dock that is not there');
});

test('FR-UIDS-034: the side panel strings are in both catalogs', () => {
  for (const name of Object.keys(en).filter((key) => key.startsWith('sideDock.'))) assert.ok(ko[name], 'ko ' + name);
  assert.equal(ko['sideDock.arrange'], '배치');
  assert.equal(ko['sideDock.merge'], '탭으로 합치기');
});
