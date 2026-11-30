// FR-MEM-025 AC-11 AC-14: the menu's register and release calls - POST /api/roles and
// DELETE /api/roles/:sessionKey?role= - each sent with the signed-in browser's token.
// @req FR-MEM-025
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roleApi } from '../../src/services/api.ts';

const TOKEN = 'jwt-token-for-the-roles-route';

async function withFetch(respond: () => Response, run: (calls: Array<{ url: string; init: RequestInit | undefined }>) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const values = new Map<string, string>([['cws_auth_token', TOKEN]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { dispatchEvent: () => true } });
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => { calls.push({ url: String(input), init }); return respond(); };
  try {
    await run(calls);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else delete (globalThis as { localStorage?: Storage }).localStorage;
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
    else delete (globalThis as { window?: unknown }).window;
  }
}

const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const registry = { lead: null, coordinators: [], serverTime: '2026-12-01T00:00:00.000Z' };
const authOf = (init: RequestInit | undefined) => new Headers(init?.headers).get('Authorization');

// @req FR-MEM-025 AC-11 AC-14
test('FR-MEM-025 AC-11 AC-14: registering posts the session key and the role with the browser token', async () => {
  await withFetch(json(200, registry), async (calls) => {
    assert.deepEqual(await roleApi.change('set-lead', 'k/1'), { kind: 'changed', snapshot: registry });
    assert.equal(calls[0].url, '/api/roles');
    assert.equal(calls[0].init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(calls[0].init?.body)), { sessionKey: 'k/1', role: 'lead' });
    assert.equal(authOf(calls[0].init), `Bearer ${TOKEN}`);
  });
});

// @req FR-MEM-025 AC-11 AC-14
test('FR-MEM-025 AC-11 AC-14: releasing deletes the session key with the role in the query', async () => {
  await withFetch(json(200, registry), async (calls) => {
    await roleApi.change('clear-coordinator', 'k/1');
    assert.equal(calls[0].url, '/api/roles/k%2F1?role=coordinator');
    assert.equal(calls[0].init?.method, 'DELETE');
    assert.equal(calls[0].init?.body, undefined);
    assert.equal(authOf(calls[0].init), `Bearer ${TOKEN}`);
  });
});

// @req FR-MEM-025 AC-13 AC-14
test('FR-MEM-025 AC-13 AC-14: a refusal is answered, not thrown', async () => {
  await withFetch(json(409, { error: { code: 'ROLE_TAKEN', current: { sessionKey: 'k-2', alias: 'shell' } } }), async () => {
    assert.deepEqual(await roleApi.change('set-coordinator', 'k-1'), {
      kind: 'taken', role: 'coordinator', holder: { sessionKey: 'k-2', alias: 'shell', workspaceName: null },
    });
  });
  await withFetch(() => new Response('oops', { status: 500 }), async () => {
    assert.deepEqual(await roleApi.change('set-lead', 'k-1'), { kind: 'failed' });
  });
});
