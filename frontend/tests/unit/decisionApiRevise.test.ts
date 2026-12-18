// FR-DEC-023 AC-13 AC-15: the decision adapter of the window sends the seen requestVersion through the read-mark call and
// asks for the stored versions with includeVersions=1. A fake fetch records the URL, method and body; strings only.
// @req FR-DEC-023
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decisionApi } from '../../src/services/api.ts';

const TOKEN = 'jwt-token-for-the-decision-window';

interface Call { url: string; method: string; body: string }

async function withFetch(reply: unknown, run: (calls: Call[]) => Promise<void>) {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
  const values = new Map<string, string>([['cws_auth_token', TOKEN]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => { values.set(k, v); }, removeItem: (k: string) => { values.delete(k); } },
  });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { dispatchEvent: () => true } });
  const calls: Call[] = [];
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : '' });
    return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } });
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

test('FR-DEC-023 AC-13: the read-mark call sends the seen requestVersion to POST /api/decisions/:id/explanations/read, with answeredThrough when given', async () => {
  const markRead = decisionApi.explanation?.markRead;
  assert.equal(typeof markRead, 'function');
  await withFetch({ explanations: [] }, async (calls) => {
    const versionOnly = await markRead!('DR-0042', undefined, 2);
    assert.equal(versionOnly.ok, true);
    await markRead!('DR-0042', '2026-12-14T03:10:00.000Z', 3);
    await markRead!('DR-0042', '2026-12-14T03:10:00.000Z');
    assert.equal(JSON.stringify(calls.map((call) => [call.method, call.url, call.body])), JSON.stringify([
      ['POST', '/api/decisions/DR-0042/explanations/read', '{"requestVersion":2}'],
      ['POST', '/api/decisions/DR-0042/explanations/read', '{"answeredThrough":"2026-12-14T03:10:00.000Z","requestVersion":3}'],
      ['POST', '/api/decisions/DR-0042/explanations/read', '{"answeredThrough":"2026-12-14T03:10:00.000Z"}'],
    ]));
  });
});

test('FR-DEC-023 AC-15: a read that asks for the change history appends includeVersions=1; a plain read does not', async () => {
  await withFetch({ decision: { id: 'DR-0042' } }, async (calls) => {
    const withVersions = await decisionApi.get('DR-0042', { includeVersions: true });
    assert.equal(withVersions.ok, true);
    await decisionApi.get('DR-0042');
    await decisionApi.get('DR-0042', { includeVersions: false });
    assert.equal(JSON.stringify(calls.map((call) => [call.method, call.url])), JSON.stringify([
      ['GET', '/api/decisions/DR-0042?includeVersions=1'],
      ['GET', '/api/decisions/DR-0042'],
      ['GET', '/api/decisions/DR-0042'],
    ]));
  });
});
