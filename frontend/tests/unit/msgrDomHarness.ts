// FR-MSG-019: renders the real messenger window under jsdom for behaviour tests.
// The server is answered at the network edge (globalThis.fetch), as fileApiWrite.test.ts does;
// every messenger component, hook and the shared ContextMenu run as shipped.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);

export const React = await import('react');
export const { act } = React;
const { createRoot } = await import('react-dom/client');
const { MessengerLayer } = await import('../../src/components/Messenger/MessengerWindow.tsx');
const { useMessengerMenu } = await import('../../src/components/Messenger/messengerContextMenu.ts');
const { ContextMenu } = await import('../../src/components/ContextMenu/ContextMenu.tsx');
import type { MessengerState, Room, RoomDetail, RoomMessage, RoomSession, RoomSummary } from '../../src/components/Messenger/messengerTypes.ts';
import type { MenuBuilder } from '../../src/components/Messenger/messengerContextMenu.ts';

type View = Window & typeof globalThis;

/**
 * Asserts that `element` is absent. Never hand a rendered element to assert.equal: a failing assert.equal inspects its
 * actual value to a depth of 1000 with getters, and a React-rendered jsdom node reaches the whole fiber tree and window
 * through its __reactFiber$ key. That inspection grew one failing run past 4.5 GB. This reports the element's text instead.
 */
export function assertAbsent(element: Element | null | undefined, message: string): void {
  assert.ok(element === null || element === undefined, `${message} (found: ${JSON.stringify(element?.textContent ?? '')})`);
}

/** Asserts that `element` has the focus, reporting the focused element's text instead of the element itself (see assertAbsent). */
export function assertFocused(element: Element | null | undefined, message: string): void {
  const focused = document.activeElement;
  assert.ok(element != null && focused === element, `${message} (focused: ${focused?.tagName ?? 'nothing'} ${JSON.stringify(focused?.textContent ?? '')})`);
}
export const view = () => document.defaultView as View;

// jsdom has no clipboard; the copy actions write to this one.
export const clipboard: string[] = [];
const fakeClipboard = { writeText: async (text: string) => { clipboard.push(text); } };
// Node has its own global navigator, which the copy helper reads; the page's is jsdom's.
for (const nav of new Set([globalThis.navigator, view().navigator])) Object.defineProperty(nav, 'clipboard', { configurable: true, value: fakeClipboard });

// jsdom has no visual viewport; a desktop browser without an on-screen keyboard reports none either.
if (!('visualViewport' in view())) Object.defineProperty(view(), 'visualViewport', { configurable: true, value: null });

// jsdom lays nothing out; the messenger reads its width to pick the split layout.
Object.defineProperty(view().HTMLElement.prototype, 'clientWidth', { configurable: true, get() { return 900; } });

export const session = (node: string, sessionKey: string, name: string): RoomSession => ({
  id: `${node}::${sessionKey}`, node, sessionKey, name, enter: false, pasteAll: false, agent: { kind: 'claude', status: 'idle' },
});

export function roomOf(id: string, name: string, overrides: Partial<Room> = {}): Room {
  return {
    id, name, hostNode: 'hong', createdBy: 'hong', createdAt: '2026-11-28T00:00:00Z',
    settings: { invitePolicy: 'auto', holdLimit: 5, visibility: 'public' },
    people: [
      { node: 'hong', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
      { node: 'kim', joinedAt: '2026-11-28T00:00:00Z', state: 'joined' },
    ],
    sessions: [session('hong', 'k1', 'api-server'), session('kim', 'k2', 'frontend-auth')],
    agentRun: 0, held: false, lastSeq: 3,
    ...overrides,
  };
}

export function message(roomId: string, seq: number, from: string, text: string, at = `2026-11-28T09:0${seq}:00Z`): RoomMessage {
  return { seq, clientMsgId: `${roomId}-m${seq}`, roomId, at, from: { node: from, kind: 'human' }, to: [], text };
}

export function summaryOf(room: Room, overrides: Partial<RoomSummary> = {}): RoomSummary {
  return {
    id: room.id, name: room.name, hostNode: room.hostNode, isHost: true, hostOnline: true, lastAt: '2026-11-28T09:00:00Z',
    lastText: '', lastFrom: '', unread: 0, mention: 0, held: false, invitedPending: [], visibility: 'public', ...overrides,
  };
}

export function stateOf(rooms: RoomSummary[], overrides: Partial<MessengerState> = {}): MessengerState {
  return {
    me: { name: 'hong' }, lan: { receiving: false }, hasWebhook: false, rooms,
    contacts: [{ name: 'kim', state: 'connected' }], invites: [], requests: [], approvals: [], directory: [], sessionRooms: {},
    unread: { total: 0, mention: 0 }, ...overrides,
  };
}

/** A fake storage PC: answers the messenger routes the window calls and records each request. */
export function fakeServer(details: Record<string, RoomDetail>) {
  const requests: string[] = [];
  /** Room fetches held back until `release(id)`. */
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ''}`);
    if (url.startsWith('/api/mcp')) return json({ sessions: [] });
    const room = /^\/api\/messenger\/rooms\/([^/?]+)(\?|$)/.exec(url);
    if (room && method === 'GET') {
      const id = decodeURIComponent(room[1]!);
      if (holding.has(id)) await new Promise<void>((resolve) => held.set(id, [...(held.get(id) ?? []), resolve]));
      const detail = details[id];
      return detail ? json({ ok: true, ...detail }) : json({ ok: false, code: 'ROOM_NOT_FOUND' }, 404);
    }
    if (url.endsWith('/invite-code')) return json({ ok: true, code: 'bgi1.test' });
    return json({ ok: true });
  };
  return {
    fetch,
    requests,
    hold: (id: string) => { holding.add(id); },
    release: (id: string) => { holding.delete(id); for (const resolve of held.get(id) ?? []) resolve(); held.delete(id); },
  };
}

export function useFakeServer(server: { fetch: typeof fetch }) {
  const previous = globalThis.fetch;
  globalThis.fetch = server.fetch as typeof fetch;
  return () => { globalThis.fetch = previous; };
}

const mounted = new Set<() => Promise<void>>();
export async function cleanupAll() { for (const cleanup of [...mounted]) await cleanup(); }

export const settle = async (ms = 0) => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); }); };

export async function render(element: React.ReactElement) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return { container, rerender: async (next: React.ReactElement) => { await act(async () => { root.render(next); }); await settle(); }, cleanup };
}

/** Fires a DOM event the way the browser would and answers whether a handler cancelled it. */
export async function fire(target: Element, event: Event): Promise<boolean> {
  let cancelled = false;
  await act(async () => { cancelled = !target.dispatchEvent(event); });
  await settle();
  return cancelled;
}

export const contextMenu = (target: Element, x = 40, y = 40) =>
  fire(target, new (view().MouseEvent)('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y, button: 2 }));

export const keyDown = (target: Element, key: string, init: KeyboardEventInit = {}) =>
  fire(target, new (view().KeyboardEvent)('keydown', { key, bubbles: true, cancelable: true, ...init }));

export function touch(target: Element, type: 'touchstart' | 'touchend', x = 30, y = 30) {
  const point = { identifier: 1, target, clientX: x, clientY: y, pageX: x, pageY: y, screenX: x, screenY: y };
  const event = new (view().TouchEvent)(type, { bubbles: true, cancelable: true });
  const list = type === 'touchend' ? [] : [point];
  Object.defineProperty(event, 'touches', { value: list });
  Object.defineProperty(event, 'changedTouches', { value: [point] });
  return fire(target, event);
}

const itemLabel = (element: Element) => ((element.querySelector('.context-menu-label-main') ?? element.querySelector('.context-menu-label'))?.textContent ?? '').trim();

export function menuLabels(menu: Element | null): string[] {
  return Array.from(menu?.querySelectorAll(':scope > [role="menuitem"]') ?? []).map(itemLabel);
}

/** The open context menu's item labels; null when no menu is open. */
export function openMenuLabels(): string[] | null {
  const menu = document.querySelector('.context-menu:not(.context-submenu)');
  if (menu === null) return null;
  return menuLabels(menu);
}

export function menuItem(label: string): HTMLElement {
  const item = Array.from(document.querySelectorAll<HTMLElement>('.context-menu [role="menuitem"]')).find((element) => itemLabel(element) === label);
  if (!item) throw new Error(`no menu item "${label}" in ${JSON.stringify(openMenuLabels())}`);
  return item;
}

export async function pick(target: Element, label: string) {
  await contextMenu(target);
  await settle(10);
  await act(async () => { menuItem(label).click(); });
  await settle(20);
}

export function MenuRow({ build, children }: { build: MenuBuilder; children?: React.ReactNode }) {
  const menu = useMessengerMenu();
  return React.createElement('div', null,
    React.createElement('div', { className: 'row', tabIndex: 0, ...menu.trigger(build) }, ...React.Children.toArray(children)),
    menu.menuProps === null ? null : React.createElement(ContextMenu, menu.menuProps));
}

export const messengerLayer = (state: MessengerState, refresh: () => Promise<void> = async () => undefined, changeSeq = 0) => React.createElement(MessengerLayer, {
  open: true, onOpen: () => undefined, onClose: () => undefined, messenger: { state, error: null, change: { seq: changeSeq }, refresh },
  workspaces: [], isMobile: false,
});

export async function renderMessenger(state: MessengerState, refresh?: () => Promise<void>) {
  const r = await render(messengerLayer(state, refresh));
  await settle(10);
  return r;
}

export const roomRow = (name: string) => Array.from(document.querySelectorAll<HTMLElement>('.msgr-rooms .msgr-room')).find((row) => row.querySelector('.msgr-room-n')?.textContent === name)!;

export async function focus(element: HTMLElement) {
  await act(async () => { element.focus(); });
}

export async function closeMenu() {
  const item = document.querySelector('.context-menu [role="menuitem"]');
  if (item) await keyDown(item, 'Escape');
}

/** Sets a controlled text field's value the way typing does, so React sees the change. */
export async function type(field: HTMLTextAreaElement | HTMLInputElement, value: string) {
  const proto = field instanceof view().HTMLTextAreaElement ? view().HTMLTextAreaElement.prototype : view().HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value);
    field.dispatchEvent(new (view().Event)('input', { bubbles: true }));
  });
  await settle();
}
