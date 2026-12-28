// SEC-BGSTAB-008 (#510): logging out here ends on the login screen without an error and without a new
// login, although the server closes this page's connection as well. A login ended elsewhere still says so.
// The real AuthProvider and WebSocketProvider run; fetch and WebSocket are faked. Runs through test:unit:auth-dom.
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach } from 'node:test';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();
// Node has an Event of its own, which a jsdom window refuses to dispatch.
globalThis.Event = window.Event;

const LOGIN_ENDED = 4401;
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

class FakeSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.OPEN;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    FakeSocket.all.push(this);
    queueMicrotask(() => this.onopen?.());
  }
  send(): void {}
  close(): void { this.readyState = FakeSocket.CLOSED; }
  endedByServer(): void {
    if (this.readyState !== FakeSocket.OPEN) return;
    this.readyState = FakeSocket.CLOSED;
    this.onclose?.({ code: LOGIN_ENDED });
  }
}

/** The server: which token it takes, and what it was asked. */
let validToken: string | null = null;
let localLogin = false;
let bootstrapDelayMs = 0;
let calls: string[] = [];
const endLogin = () => {
  validToken = null;
  for (const socket of FakeSocket.all) socket.endedByServer();
};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const route = String(input);
  calls.push(route);
  if (route.endsWith('/auth/bootstrap-status')) {
    await wait(bootstrapDelayMs);
    return json(200, { setupRequired: false, requesterAllowed: false, allowPolicy: 'configured' });
  }
  if (route.endsWith('/auth/login') || (route.endsWith('/auth/local-login') && localLogin)) {
    validToken = 'next';
    return json(200, { success: true, token: validToken, expiresIn: 600_000 });
  }
  if (route.endsWith('/auth/local-login')) return json(403, {});
  if (new Headers(init?.headers).get('Authorization') !== `Bearer ${validToken}`) return json(401, {});
  if (route.endsWith('/auth/logout')) endLogin();
  return json(200, {});
}) as typeof fetch;
(globalThis as Record<string, unknown>).WebSocket = FakeSocket;

const React = await import('react');
const { act, createElement } = React;
const { createRoot } = await import('react-dom/client');
const { AuthProvider, useAuth } = await import('../../src/contexts/AuthContext.tsx');
const { WebSocketProvider } = await import('../../src/contexts/WebSocketContext.tsx');
const { tokenStorage } = await import('../../src/services/tokenStorage.ts');
const { t } = await import('../../src/i18n/i18n.ts');

let auth: ReturnType<typeof useAuth>;
function App() {
  auth = useAuth();
  return auth.isAuthenticated ? createElement(WebSocketProvider, null) : null;
}

let root: ReturnType<typeof createRoot>;
const settle = (ms = 20) => act(async () => { await wait(ms); });
beforeEach(async () => {
  FakeSocket.all = [];
  localLogin = false;
  bootstrapDelayMs = 0;
  validToken = 'mine';
  tokenStorage.setToken('mine', 600_000);
  root = createRoot(document.createElement('div'));
  await act(async () => { root.render(createElement(AuthProvider, null, createElement(App))); });
  await settle();
  assert.equal(auth.isAuthenticated, true);
  assert.ok(FakeSocket.all.some((socket) => socket.readyState === FakeSocket.OPEN), 'connected');
  calls = [];
});
afterEach(() => act(async () => { root.unmount(); }));

const loggedOutQuietly = () => {
  assert.equal(auth.isAuthenticated, false);
  assert.equal(auth.error, null);
  assert.equal(tokenStorage.getToken(), null);
  assert.deepEqual(calls.filter((route) => /local-login|status$/.test(route) && !/bootstrap/.test(route)), [], 'nothing asks for a login again');
};

test('SEC-BGSTAB-008 AC-9: after a logout here the login screen stays, also when this computer needs no login', async () => {
  localLogin = true;
  await act(() => auth.logout());
  await settle(1300);
  loggedOutQuietly();
});

test('SEC-BGSTAB-008 AC-9: a slow answer during the logout does not turn it into an expired login', async () => {
  bootstrapDelayMs = 1500;
  await act(() => auth.logout());
  await settle(1600);
  assert.equal(auth.isAuthenticated, false);
  assert.equal(auth.error, null);
  assert.equal(calls.some((route) => route.endsWith('/auth/local-login')), false);
});

test('SEC-BGSTAB-008 AC-2: a login ended in another tab or by another device still says so, also after a logout and a new login', async () => {
  for (const relogin of [false, true]) {
    if (relogin) await act(async () => { await auth.login('p'); });
    await settle();
    assert.equal(auth.isAuthenticated, true);
    if (!relogin) {
      await act(() => auth.logout());
      continue;
    }
    act(() => { tokenStorage.clearToken(); endLogin(); });
    await settle(1300);
    assert.equal(auth.isAuthenticated, false);
    assert.equal(auth.error, t('auth.error.sessionExpired'));
  }
});

test('SEC-BGSTAB-008 AC-1: a page whose token was refused by a password change elsewhere says the login ended', async () => {
  act(endLogin);
  await settle(1300);
  assert.equal(auth.isAuthenticated, false);
  assert.equal(auth.error, t('auth.error.sessionExpired'));
});
