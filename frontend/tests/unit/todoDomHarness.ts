// Renders the real to-do panel under jsdom with a fake server for behaviour tests: the list it
// answers with, the updates it receives and the `todos:changed` broadcast. A second jsdom window
// stands in for the separate one, as in todoPanelPopoutDom.test.ts.
import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';
import type { TodoItem } from '../../src/components/Todo/todoModel.ts';

installJsdomEnvironment();
for (const key of ['SVGElement', 'HTMLInputElement', 'HTMLButtonElement'] as const) {
  const value = (document.defaultView as unknown as Record<string, unknown>)[key];
  if ((globalThis as Record<string, unknown>)[key] === undefined) (globalThis as Record<string, unknown>)[key] = value;
}

export type View = Window & typeof globalThis;
export const view = () => document.defaultView as View;

type TodoUpdate = { title?: string; detail?: string; done?: boolean; inProgress?: boolean };

export const entry = (id: number, parentId: number | null, title: string, over: Partial<TodoItem> = {}): TodoItem => ({
  id, parentId, title, detail: '', done: false, inProgress: false, createdAt: '', updatedAt: '', ...over,
});

/** The fake server: what it holds, what it was asked, and gates to hold its answers back. */
export const server = {
  items: [] as TodoItem[],
  updates: [] as Array<TodoUpdate & { id: number }>,
  added: [] as string[],
  refuse: null as string | null,
  /** Set to hold every update back until it resolves. */
  updateGate: null as Promise<void> | null,
  /** Set to hold the lists read from then on back; they answer with what was held when they were asked. */
  listGate: null as Promise<void> | null,
  handlers: new Set<() => void>(),
};

/** As TodoService: starting reopens, done ends the progress. */
function apply(id: number, { ...input }: TodoUpdate): void {
  if (input.inProgress === true) input.done = false;
  if (input.done === true) input.inProgress = false;
  server.items = server.items.map((item) => (item.id === id ? { ...item, ...input } : item));
}

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status: 'connected', clientId: null }),
    useWebSocketActions: () => ACTIONS,
  },
});
const ACTIONS = {
  registerAppEventHandler: (type: string, handler: () => void) => {
    if (type !== 'todos:changed') return () => undefined;
    server.handlers.add(handler);
    return () => { server.handlers.delete(handler); };
  },
};

mock.module('../../src/services/api.ts', {
  namedExports: {
    todoApi: {
      list: async () => {
        const answer = structuredClone(server.items);
        await server.listGate;
        return answer;
      },
      add: async (input: { parentId: number | null; title: string }) => {
        server.added.push(input.title);
        return entry(99, input.parentId, input.title);
      },
      move: async () => undefined,
      update: async (id: number, input: TodoUpdate) => {
        server.updates.push({ id, ...input });
        await server.updateGate;
        if (server.refuse !== null) throw new Error(server.refuse);
        apply(id, input);
        return server.items.find((item) => item.id === id);
      },
      remove: async () => [],
    },
  },
});

export const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
export const { act } = React;
const { createRoot } = await import('react-dom/client');
const { TodoPanel } = await import('../../src/components/Todo/TodoPanel.tsx');
const { SideDockArea } = await import('../../src/components/sideDock/SideDockArea.tsx');
const { useResponsive } = await import('../../src/hooks/useResponsive.ts');
const { defaultSideDockLayout, sideDockStore } = await import('../../src/components/sideDock/sideDockModel.ts');
export const { todoPanelStore } = await import('../../src/components/Todo/todoPanelStore.ts');
const { MOBILE_LAYOUT_QUERY } = await import('../../src/utils/layoutMode.ts');

const h = React.createElement;

let phone = false;
const matchMedia = (query: string) => ({
  get matches() { return phone && query === MOBILE_LAYOUT_QUERY; },
  media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
});
(globalThis as Record<string, unknown>).matchMedia = matchMedia;
(view() as unknown as Record<string, unknown>).matchMedia = matchMedia;

export const settle = async (ms = 20) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

function Page() {
  return h(TodoPanel, { isMobile: useResponsive().isMobile });
}

let unmount: (() => Promise<void>) | null = null;

export async function renderTodo(items: TodoItem[], options: { phone?: boolean } = {}): Promise<void> {
  phone = options.phone === true;
  Object.assign(server, { items, updates: [], added: [], refuse: null, updateGate: null, listGate: null });
  todoPanelStore.setOpen(true);
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(h('div', null, h('textarea', { className: 'terminal-stand-in' }), h(SideDockArea, { side: 'right' }), h(Page))); });
  await settle();
  unmount = async () => { await act(async () => { root.unmount(); }); container.remove(); };
}

export async function cleanup(): Promise<void> {
  await act(async () => { view().dispatchEvent(new (view().Event)('pagehide')); });
  await act(async () => {
    todoPanelStore.setOpen(false);
    todoPanelStore.select(null);
    for (const id of Object.keys(todoPanelStore.getState().collapsed)) todoPanelStore.setCollapsed(Number(id), false);
    sideDockStore.update(() => defaultSideDockLayout());
  });
  await unmount?.();
  unmount = null;
  await settle(60);
}

/** What another browser, or an agent, changed: the server's list, then its broadcast. */
export async function broadcast(items: TodoItem[] = server.items): Promise<void> {
  server.items = items;
  await act(async () => { for (const handler of server.handlers) handler(); });
  await settle(140);
}

export function gate(): { held: Promise<void>; open: () => void } {
  let open = () => {};
  const held = new Promise<void>((resolve) => { open = resolve; });
  return { held, open };
}

const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
export async function popOut(): Promise<View> {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { closed = true; };
  win.focus = () => undefined;
  (win as unknown as Record<string, unknown>).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  view().open = (() => win) as View['open'];
  await click(document.querySelector(`[aria-label="${en['dialog.popout.open']}"]`));
  if (win.document.readyState !== 'complete') await act(async () => { await new Promise<void>((resolve) => { win.addEventListener('load', () => resolve(), { once: true }); }); });
  await settle();
  return win;
}

const viewOf = (element: Element) => element.ownerDocument.defaultView as View;

/** A press and its click, as a browser sends them. The click's default action (opening a link) is reported, not run. */
export async function click(element: Element | null | undefined): Promise<{ defaultPrevented: boolean }> {
  assert.ok(element, 'nothing to click');
  const win = viewOf(element);
  const event = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  await act(async () => {
    element.dispatchEvent(new win.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    element.dispatchEvent(event);
  });
  await settle();
  return { defaultPrevented: event.defaultPrevented };
}

export async function fire(element: Element | null | undefined, type: string, init: MouseEventInit = {}): Promise<boolean> {
  assert.ok(element, `nothing to send ${type} to`);
  const win = viewOf(element);
  let cancelled = false;
  await act(async () => { cancelled = !element.dispatchEvent(new win.MouseEvent(type, { bubbles: true, cancelable: true, clientX: 10, clientY: 10, ...init })); });
  await settle();
  return cancelled;
}

export async function key(element: Element | null | undefined, name: string, init: KeyboardEventInit = {}): Promise<void> {
  assert.ok(element, `nothing to press ${name} on`);
  const win = viewOf(element);
  await act(async () => { element.dispatchEvent(new win.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init })); });
  await settle();
}

/** Types `value` into a field, as React sees a user do it. */
export async function type(field: Element | null | undefined, value: string): Promise<void> {
  assert.ok(field, 'nothing to type into');
  const win = viewOf(field);
  const setter = Object.getOwnPropertyDescriptor((field.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement : win.HTMLInputElement).prototype, 'value')?.set;
  await act(async () => {
    setter?.call(field, value);
    field.dispatchEvent(new win.Event('input', { bubbles: true }));
  });
}

export const rowOf = (id: number, doc: Document = document): HTMLElement => {
  const row = Array.from(doc.querySelectorAll<HTMLElement>('.todo-row')).find((element) => element.querySelector('.todo-row__id')?.textContent === `#${id}`);
  assert.ok(row, `row #${id} is drawn`);
  return row;
};
/** The control that shows and changes the state: a checkbox, or a category's circle. */
export const mark = (id: number, doc: Document = document): HTMLElement => {
  const element = rowOf(id, doc).querySelector<HTMLElement>('button.todo-check, button.todo-status');
  assert.ok(element, `row #${id} has its state button`);
  return element;
};
export const stateName = (id: number, doc: Document = document): string => mark(id, doc).getAttribute('aria-label') ?? '';
/** The open menu, as text: a radio item is marked with (x) or ( ), a heading with a colon, a line as ---. */
export function menuText(doc: Document = document): string[] {
  const menu = doc.querySelector('.context-menu, .context-menu-dialog-list');
  return Array.from(menu?.children ?? []).map((child) => {
    if (child.classList.contains('context-menu-separator')) return '---';
    if (child.classList.contains('context-menu-group')) return `${child.textContent}:`;
    const checked = child.getAttribute('aria-checked') ?? child.getAttribute('aria-pressed');
    const label = child.querySelector('.context-menu-label')?.textContent ?? '';
    return checked === null ? label : `(${checked === 'true' ? 'x' : ' '}) ${label}`;
  });
}
export const menuItem = (label: string, doc: Document = document): Element | undefined =>
  Array.from(doc.querySelectorAll('.context-menu-item, .context-menu-dialog-item')).find((item) => item.querySelector('.context-menu-label')?.textContent === label);
