// SEC-MDE-002 AC-6 (#141): the drafts of all HTML view tokens share one memory budget.
// Run: cwd=server/, npx tsx --test src/services/HtmlViewTokenStore.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { HTML_VIEW_DRAFT_BUDGET_BYTES, HTML_VIEW_MAX_MS, HtmlViewTokenStore, isBlobTarget, type HtmlViewClientRequest } from './HtmlViewTokenStore.js';

const from = (remoteAddress: string, headers: Record<string, string> = {}): HtmlViewClientRequest => ({ socket: { remoteAddress }, headers: { host: 'localhost:2222', ...headers } }) as unknown as HtmlViewClientRequest;
const PC = from('127.0.0.1');

const target = (n: number) => ({ sessionId: 's', userId: 'u', root: '/r', filePath: `p${n}.html` });

test('SEC-MDE-002 AC-6: over the total draft budget the least recently used tokens lose their drafts first, the newest stays', () => {
  assert.equal(HTML_VIEW_DRAFT_BUDGET_BYTES, 64 * 1024 * 1024);
  const clock = { now: 1000 };
  const store = new HtmlViewTokenStore({ now: () => clock.now, draftBudgetBytes: 100 });
  const a = store.issue(target(1), PC);
  const b = store.issue(target(2), PC);
  const c = store.issue(target(3), PC);
  clock.now += 1;
  assert.equal(store.setDraft(a, 's', 'u', Buffer.alloc(40)), 1);
  clock.now += 1;
  assert.equal(store.setDraft(b, 's', 'u', Buffer.alloc(40)), 1);
  clock.now += 1;
  store.use(a, PC); // a is now more recently used than b
  clock.now += 1;
  store.setDraft(c, 's', 'u', Buffer.alloc(40)); // 120 > 100: b goes
  assert.notEqual(store.draft(a), null);
  assert.equal(store.draft(b), null, 'the least recently used draft is dropped');
  assert.notEqual(store.draft(c), null, 'the newest draft stays');
  assert.notEqual(store.use(b, PC), null, 'the token itself stays; its page falls back to the file');

  // One draft larger than the budget still stays as the newest; every other draft goes.
  clock.now += 1;
  store.setDraft(b, 's', 'u', Buffer.alloc(150));
  assert.notEqual(store.draft(b), null);
  assert.equal(store.draft(a), null);
  assert.equal(store.draft(c), null);

  // Replacing a draft counts only the new size.
  clock.now += 1;
  store.setDraft(b, 's', 'u', Buffer.alloc(10));
  store.setDraft(a, 's', 'u', Buffer.alloc(80));
  assert.notEqual(store.draft(a), null);
  assert.notEqual(store.draft(b), null, '10 + 80 fits');
});

test('FR-MSG-039 AC-2: a blob-source token names one room file, is used and revoked like any token, and is never a session token', () => {
  const store = new HtmlViewTokenStore();
  const token = store.issue({ kind: 'blob', userId: 'u', roomId: 'rm_1', id: 'f'.repeat(64) }, PC);
  const used = store.use(token, PC);
  assert.ok(used !== null && isBlobTarget(used));
  assert.equal(isBlobTarget(used) ? `${used.roomId}/${used.id}` : '', `rm_1/${'f'.repeat(64)}`);
  assert.equal(store.peek(token, null, 'u', PC), null, 'the session routes never see a blob token');
  assert.equal(store.setDraft(token, '', 'u', Buffer.from('x')), null, 'no draft replaces the room file');
  assert.equal(store.revoke(token, 'someone else'), false);
  assert.equal(store.revoke(token, 'u'), true);
  assert.equal(store.use(token, PC), null);
  const session = store.issue(target(9), PC);
  assert.equal(isBlobTarget(store.use(session, PC)!), false);
});

test('SEC-BGSTAB-008 AC-7: clear() revokes every token and drops its draft', () => {
  const store = new HtmlViewTokenStore();
  const file = store.issue(target(1), PC);
  const blob = store.issue({ kind: 'blob', userId: 'u', roomId: 'r', id: 'f' }, PC);
  store.setDraft(file, 's', 'u', Buffer.from('draft'));
  store.clear();
  assert.equal(store.use(file, PC), null);
  assert.equal(store.draft(file), null);
  assert.equal(store.use(blob, PC), null);
  assert.notEqual(store.use(store.issue(target(2), PC), PC), null, 'a new one works');
});

test('SEC-BGSTAB-007 AC-8: a token is good only for the client address it was issued to, and a refused request does not keep it alive', () => {
  const clock = { now: 1000 };
  const store = new HtmlViewTokenStore({ now: () => clock.now, idleMs: 100 });
  const phone = from('192.168.0.10', { host: 'pc.lan:2222' });
  const token = store.issue(target(1), phone);
  assert.notEqual(store.use(token, from('::ffff:192.168.0.10', { host: 'pc.lan:2222' })), null, 'the same address, written as IPv6');
  assert.notEqual(store.peek(token, 's', 'u', phone), null);
  clock.now += 90;
  for (const other of [from('192.168.0.11', { host: 'pc.lan:2222' }), PC, from('192.168.0.11', { 'x-forwarded-for': '192.168.0.10' })]) {
    assert.equal(store.use(token, other), null);
    assert.equal(store.peek(token, 's', 'u', other), null);
  }
  clock.now += 11;
  assert.equal(store.use(token, phone), null, 'the refused requests did not restart its idle clock');
});

test('SEC-BGSTAB-007 AC-8: this computer is one client by either loopback address, apart from what comes through the tunnel or a proxy', () => {
  const store = new HtmlViewTokenStore({ viaTunnel: (request) => request.socket.localPort === 7 });
  const tunnel = { ...PC, socket: { remoteAddress: '127.0.0.1', localPort: 7 } } as unknown as HtmlViewClientRequest;
  const proxied = (forwardedFor: string) => from('127.0.0.1', { 'x-forwarded-for': forwardedFor });
  const local = store.issue(target(1), PC);
  for (const same of [from('::1', { host: '[::1]:2222' }), from('::ffff:127.0.0.1'), from('127.0.0.1', { origin: 'null' })]) {
    assert.notEqual(store.use(local, same), null, JSON.stringify(same));
  }
  for (const other of [tunnel, proxied('203.0.113.5'), from('127.0.0.1', { host: 'pc.example' })]) assert.equal(store.use(local, other), null);

  const throughTunnel = store.issue(target(2), tunnel);
  assert.notEqual(store.use(throughTunnel, tunnel), null);
  assert.equal(store.use(throughTunnel, PC), null);

  // Behind a proxy every device has the proxy's address, so the device the proxy names counts too.
  const throughProxy = store.issue(target(3), proxied('203.0.113.5:40001'));
  assert.notEqual(store.use(throughProxy, proxied('203.0.113.5:40002')), null, 'the port changes by connection');
  assert.equal(store.use(throughProxy, proxied('203.0.113.6')), null);
  assert.equal(store.use(throughProxy, PC), null);
  // Most proxies add to the header the sender wrote, so what it says first proves nothing.
  assert.equal(store.use(throughProxy, proxied('203.0.113.5, 203.0.113.6')), null, 'another device that names this one');

  // Some proxies name the device in X-Real-IP alone.
  const named = (device: string, headers: Record<string, string> = {}) => from('127.0.0.1', { 'x-real-ip': device, ...headers });
  const throughNaming = store.issue(target(5), named('203.0.113.5'));
  assert.notEqual(store.use(throughNaming, named('203.0.113.5')), null);
  assert.equal(store.use(throughNaming, named('203.0.113.6')), null);
  assert.equal(store.use(throughNaming, named('203.0.113.6', { 'x-forwarded-for': '203.0.113.5' })), null, 'another device that names this one in a header of its own');

  // Such a proxy passes on the header of Cloudflare as the sender wrote it.
  assert.equal(store.use(throughProxy, from('127.0.0.1', { 'x-forwarded-for': '203.0.113.6', 'cf-connecting-ip': '203.0.113.5' })), null, 'another device that names this one for Cloudflare');

  // Cloudflare in front of a proxy is another hop by request, and says itself which device it answers.
  const cloudflare = (device: string, forwardedFor: string) => from('127.0.0.1', { 'x-forwarded-for': forwardedFor, 'cf-connecting-ip': device });
  const throughCloudflare = store.issue(target(4), cloudflare('203.0.113.5', '203.0.113.5, 172.64.0.1'));
  assert.notEqual(store.use(throughCloudflare, cloudflare('203.0.113.5', '203.0.113.5, 172.64.0.9')), null);
  assert.equal(store.use(throughCloudflare, cloudflare('203.0.113.6', '203.0.113.5, 203.0.113.6, 172.64.0.1')), null);
});

test('SEC-BGSTAB-007 AC-8: use does not keep a token past its longest life', () => {
  const clock = { now: 1000 };
  const store = new HtmlViewTokenStore({ now: () => clock.now });
  const token = store.issue(target(1), PC);
  const end = clock.now + HTML_VIEW_MAX_MS;
  for (clock.now += 20 * 60_000; clock.now <= end; clock.now += 20 * 60_000) assert.notEqual(store.use(token, PC), null, String(clock.now));
  clock.now = end + 1;
  assert.equal(store.use(token, PC), null);
  assert.equal(HTML_VIEW_MAX_MS, 12 * 60 * 60_000);
});
