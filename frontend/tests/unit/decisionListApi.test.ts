// FR-DEC-022 AC-9: the list window's unapplied-only filter reads GET /api/decisions?status=unapplied
// through decisionListApi, sent with the signed-in browser's token.
// @req FR-DEC-022
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionListApi } from '../../src/services/api.ts';

const TOKEN = 'jwt-token-for-the-decision-list';

async function withFetch(run: (calls: Array<{ url: string; method: string; auth: string }>) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const values = new Map<string, string>([['cws_auth_token', TOKEN]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { dispatchEvent: () => true } });
  const calls: Array<{ url: string; method: string; auth: string }> = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', auth: new Headers(init?.headers).get('Authorization') ?? '' });
    return new Response(JSON.stringify({ decisions: [{ id: 'DR-0007' }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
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

// @req FR-DEC-022 AC-9
test('FR-DEC-022 AC-9: decisionListApi offers listUnapplied, which reads GET /api/decisions?status=unapplied with the browser token', async () => {
  assert.equal(typeof decisionListApi.listUnapplied, 'function');
  await withFetch(async (calls) => {
    const rows = await decisionListApi.listUnapplied?.();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/decisions?status=unapplied');
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].auth, `Bearer ${TOKEN}`);
    assert.equal(rows?.length ?? -1, 1);
    assert.equal(rows?.[0]?.id ?? '', 'DR-0007');
  });
});
