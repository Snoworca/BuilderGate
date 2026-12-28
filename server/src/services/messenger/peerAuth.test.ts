// FR-MSG-008/009 (contract §7): the peer-link hello is checked against messenger keys first (they
// work even when the fixed MCP key is off), then the fixed key; the listener guard applies to both.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MessengerCredential } from './keys.js';
import { createPeerHelloAuthenticator } from './peerAuth.js';
import type { MessengerKeys } from './keys.js';

/** Keys that know one contact key, for 'corp', with the room scope only. */
const roomOnlyContactKeys: Pick<MessengerKeys, 'authenticate' | 'bound'> = {
  bound: () => null,
  authenticate: (key, node) => (key === 'contact-key' && node === 'corp' ? { kind: 'contact', scopes: ['mcp:room'] } : null),
};

function make(options: { denied?: string | null } = {}) {
  const fixedCalls: MessengerCredential[] = [];
  const warnings: string[] = [];
  const authenticate = createPeerHelloAuthenticator({
    onMessengerKeyAtMcpListener: (contact) => { warnings.push(contact); },
    keys: {
      bound: () => null,
      authenticate: (key, node) => (key === 'contact-key' && node === 'corp'
        ? { kind: 'contact', scopes: ['mcp:sessions.list', 'mcp:room'] }
        : key === 'room-key' ? { kind: 'room', scopes: ['mcp:room'], rooms: ['rm_a'] } : null),
    },
    checkAddress: () => options.denied ?? null,
    fixedKey: async (key) => {
      fixedCalls.push(key);
      return key === 'fixed' ? { ok: true, scopes: ['mcp:sessions.list'] } : { ok: false, code: 'PEER_AUTH_FAILED' };
    },
  });
  return { authenticate, fixedCalls, warnings };
}

test('contract §7: a messenger key authenticates with its own scopes before the fixed key is tried', async () => {
  const { authenticate, fixedCalls } = make();
  assert.deepEqual(await authenticate('contact-key', {}, 'corp'), { ok: true, scopes: ['mcp:sessions.list', 'mcp:room'] });
  assert.deepEqual(await authenticate('room-key', {}, 'guest'), { ok: true, scopes: ['mcp:room'] });
  assert.deepEqual(fixedCalls, []);
});

test('contract §7: a key that is not a messenger key falls through to the fixed key', async () => {
  const { authenticate, fixedCalls } = make();
  assert.deepEqual(await authenticate('fixed', {}, 'azure'), { ok: true, scopes: ['mcp:sessions.list'] });
  assert.deepEqual(await authenticate('contact-key', {}, 'other'), { ok: false, code: 'PEER_AUTH_FAILED' });
  assert.deepEqual(fixedCalls, ['fixed', 'contact-key']);
});

test('contract §7: the listener guard still applies to messenger keys', async () => {
  const { authenticate } = make({ denied: 'MCP_WHITELIST_DENIED' });
  assert.deepEqual(await authenticate('contact-key', {}, 'corp'), { ok: false, code: 'PEER_AUTH_FAILED' });
});

test('FR-MSG-014: a hello that came through the LAN listener is checked by the LAN whitelist and never by the fixed key', async () => {
  const fixedCalls: MessengerCredential[] = [];
  const authenticate = createPeerHelloAuthenticator({
    keys: roomOnlyContactKeys,
    checkAddress: () => 'MCP_LOOPBACK_ONLY',
    lanAddressAllowed: (address) => address === '192.168.0.7',
    fixedKey: async (key) => { fixedCalls.push(key); return { ok: true, scopes: ['mcp:sessions.list'] }; },
  });
  assert.deepEqual(await authenticate('contact-key', { via: 'lan', remoteAddress: '192.168.0.7' }, 'corp'), { ok: true, scopes: ['mcp:room'] });
  assert.deepEqual(await authenticate('contact-key', { via: 'lan', remoteAddress: '8.8.8.8' }, 'corp'), { ok: false, code: 'PEER_AUTH_FAILED' });
  assert.deepEqual(await authenticate('fixed', { via: 'lan', remoteAddress: '192.168.0.7' }, 'azure'), { ok: false, code: 'PEER_AUTH_FAILED' });
  assert.deepEqual(fixedCalls, []);
});

test('FR-MCP-016 AC-4: the MCP listener accepts the fixed key or a messenger key and refuses anything else', async () => {
  const { authenticate } = make();
  assert.deepEqual(await authenticate('fixed', {}, 'azure'), { ok: true, scopes: ['mcp:sessions.list'] });
  assert.deepEqual(await authenticate('contact-key', {}, 'corp'), { ok: true, scopes: ['mcp:sessions.list', 'mcp:room'] });
  assert.deepEqual(await authenticate('wrong', {}, 'corp'), { ok: false, code: 'PEER_AUTH_FAILED' });
});

test('FR-MCP-016 AC-8: a messenger key on the MCP listener still authenticates and warns with the contact name each time', async () => {
  const { authenticate, warnings } = make();
  assert.deepEqual(await authenticate('contact-key', { remoteAddress: '10.0.0.9' }, 'corp'), { ok: true, scopes: ['mcp:sessions.list', 'mcp:room'] });
  assert.deepEqual(await authenticate('contact-key', { remoteAddress: '10.0.0.9' }, 'corp'), { ok: true, scopes: ['mcp:sessions.list', 'mcp:room'] });
  assert.deepEqual(await authenticate('room-key', { remoteAddress: '10.0.0.8' }, 'guest'), { ok: true, scopes: ['mcp:room'] });
  assert.deepEqual(warnings, ['corp', 'corp', 'guest']);
});

test('FR-MCP-016 AC-8: no warning for the fixed key, a refused key, a denied address or the LAN listener', async () => {
  const { authenticate, warnings } = make();
  await authenticate('fixed', {}, 'azure');
  await authenticate('wrong', {}, 'corp');
  const denied = make({ denied: 'MCP_WHITELIST_DENIED' });
  await denied.authenticate('contact-key', {}, 'corp');
  const lanWarnings: string[] = [];
  const lan = createPeerHelloAuthenticator({
    keys: roomOnlyContactKeys,
    checkAddress: () => null,
    lanAddressAllowed: () => true,
    fixedKey: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
    onMessengerKeyAtMcpListener: (contact) => { lanWarnings.push(contact); },
  });
  assert.deepEqual(await lan('contact-key', { via: 'lan', remoteAddress: '192.168.0.7' }, 'corp'), { ok: true, scopes: ['mcp:room'] });
  assert.deepEqual(warnings, []);
  assert.deepEqual(denied.warnings, []);
  assert.deepEqual(lanWarnings, []);
});

test('FR-MCP-016 AC-8: without a handler the warning goes to the server log and names the contact', async () => {
  const logged: unknown[][] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { logged.push(args); };
  try {
    const authenticate = createPeerHelloAuthenticator({
      keys: roomOnlyContactKeys,
      checkAddress: () => null,
      fixedKey: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
    });
    assert.deepEqual(await authenticate('contact-key', {}, 'corp'), { ok: true, scopes: ['mcp:room'] });
  } finally {
    console.warn = original;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0]!.map(String).join(' '), /corp/);
});

test('SEC-MSG-003 AC-6: a hello that is offered a new key is answered once the key is on disk, and refused when its key was taken back meanwhile', async () => {
  const proof = { matches: () => true, newKeyHash: () => Buffer.alloc(32) };
  let bound = true;
  let finishSave!: (saved: boolean) => void;
  const authenticate = createPeerHelloAuthenticator({
    keys: {
      authenticate: () => ({ kind: 'contact', scopes: ['mcp:room'], newKeySaved: new Promise((resolve) => { finishSave = resolve; }) }),
      bound: () => (bound ? { node: 'corp', kind: 'contact' } : null),
    },
    checkAddress: () => null,
    fixedKey: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
    onMessengerKeyAtMcpListener: () => {},
  });
  let answered = false;
  const first = authenticate(proof, {}, 'corp');
  void first.then(() => { answered = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(answered, false);
  finishSave(true);
  assert.deepEqual(await first, { ok: true, scopes: ['mcp:room'], offersNewKey: true });
  const unsaved = authenticate(proof, {}, 'corp');
  finishSave(false);
  assert.deepEqual(await unsaved, { ok: false, code: 'PEER_KEY_NOT_SAVED' }, 'the dialer tries again, before its token ends');
  const removed = authenticate(proof, {}, 'corp');
  bound = false;
  finishSave(true);
  assert.deepEqual(await removed, { ok: false, code: 'PEER_AUTH_FAILED' });
});

test('SEC-MSG-003 AC-6: a contact whose key has no end is let in with it when the new one cannot be saved, unless the key was taken back meanwhile', async () => {
  const proof = { matches: () => true, newKeyHash: () => Buffer.alloc(32) };
  let bound = true;
  const authenticate = createPeerHelloAuthenticator({
    keys: {
      authenticate: () => ({ kind: 'contact', scopes: ['mcp:room'], newKeySaved: Promise.resolve(false), oldKeyStays: true }),
      bound: () => (bound ? { node: 'corp', kind: 'contact' } : null),
    },
    checkAddress: () => null,
    fixedKey: async () => ({ ok: false, code: 'PEER_AUTH_FAILED' }),
    onMessengerKeyAtMcpListener: () => {},
  });
  assert.deepEqual(await authenticate(proof, {}, 'corp'), { ok: true, scopes: ['mcp:room'] });
  bound = false;
  assert.deepEqual(await authenticate(proof, {}, 'corp'), { ok: false, code: 'PEER_AUTH_FAILED' });
});
