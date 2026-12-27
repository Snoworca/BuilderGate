// FR-MSG-008 AC-4/AC-6, FR-MSG-009 AC-1/AC-2/AC-4: the messenger key store -- pairing tokens that
// turn into contact keys, room tickets that turn into room keys, revocation, and the guard that
// keeps a room-key link to room tools.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { peerKeyHash } from '../peer/peerKeyExchange.js';
import {
  CONTACT_SCOPES,
  ROOM_SCOPES,
  createMessengerKeys,
  guardMessengerPeerCall,
} from './keys.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function tempPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'messenger-keys-'));
  return path.join(dir, 'messenger', 'keys.json');
}

function counter() {
  let n = 0;
  return () => `token-${++n}`;
}

async function makeKeys(start = 0) {
  const clock = { t: start };
  const keysPath = await tempPath();
  const keys = createMessengerKeys({ path: keysPath, now: () => clock.t, random: counter() });
  return { keys, clock, keysPath };
}

test('FR-MSG-008 AC-4: a pairing token used once becomes a contact key bound to the node that used it', async () => {
  const { keys } = await makeKeys();
  const { token, expiresAt } = keys.issuePairingToken();
  assert.equal(expiresAt, new Date(DAY).toISOString());
  assert.deepEqual(keys.authenticate(token, 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  // The same value keeps working for that node only.
  assert.deepEqual(keys.authenticate(token, 'CORP'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.equal(keys.authenticate(token, 'home'), null);
  assert.equal(keys.allowedRooms('corp'), 'all');
  assert.deepEqual(CONTACT_SCOPES, ['mcp:sessions.list', 'mcp:sessions.search', 'mcp:message.paste', 'mcp:room']);
});

test('FR-MSG-008 AC-4: a pairing token expires after 24 hours', async () => {
  const { keys, clock } = await makeKeys();
  const { token } = keys.issuePairingToken();
  clock.t = DAY + 1;
  assert.equal(keys.authenticate(token, 'corp'), null);
});

test('FR-MSG-009 AC-1: a room ticket is one-time, limited to its room, and expires after 7 days', async () => {
  const { keys, clock } = await makeKeys();
  const ticket = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  assert.equal(ticket.expiresAt, new Date(7 * DAY).toISOString());
  assert.deepEqual(keys.authenticate(ticket.token, 'guest'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_a'] });
  assert.deepEqual(keys.allowedRooms('guest'), ['rm_a']);
  // Used once: another node cannot take it.
  assert.equal(keys.authenticate(ticket.token, 'other'), null);

  const late = keys.issueRoomTicket({ roomId: 'rm_b', invitee: 'late' });
  clock.t = 7 * DAY + 1;
  assert.equal(keys.authenticate(late.token, 'late'), null);
  assert.equal(keys.allowedRooms('late'), 'none');
});

test('FR-MSG-009 AC-1: a second ticket for the same node adds its room to that node\'s room key', async () => {
  const { keys } = await makeKeys();
  const first = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  keys.authenticate(first.token, 'guest');
  const second = keys.issueRoomTicket({ roomId: 'rm_b', invitee: 'guest' });
  assert.deepEqual(keys.authenticate(second.token, 'guest'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_a', 'rm_b'] });
  assert.deepEqual(keys.allowedRooms('guest'), ['rm_a', 'rm_b']);
});

test('FR-MSG-009 AC-4: kicking removes that room from the node\'s room key; the last room removes the key', async () => {
  const { keys } = await makeKeys();
  const ticket = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  keys.authenticate(ticket.token, 'guest');
  const second = keys.issueRoomTicket({ roomId: 'rm_b', invitee: 'guest' });
  keys.authenticate(second.token, 'guest');
  keys.revokeRoomKey({ roomId: 'rm_a', node: 'guest' });
  assert.deepEqual(keys.allowedRooms('guest'), ['rm_b']);
  keys.revokeRoomKey({ roomId: 'rm_b', node: 'guest' });
  assert.equal(keys.allowedRooms('guest'), 'none');
  assert.equal(keys.authenticate(second.token, 'guest'), null);
});

test('FR-MSG-008 AC-6: a revoked contact key no longer authenticates; issueContactKey replaces the old one', async () => {
  const { keys } = await makeKeys();
  const first = keys.issueContactKey('corp');
  assert.deepEqual(keys.authenticate(first, 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  const second = keys.issueContactKey('corp');
  assert.equal(keys.authenticate(first, 'corp'), null);
  assert.deepEqual(keys.authenticate(second, 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  keys.revokeContact('corp');
  assert.equal(keys.authenticate(second, 'corp'), null);
  assert.equal(keys.allowedRooms('corp'), 'none');
});

test('FR-MSG-008: a key that is not a messenger key answers null', async () => {
  const { keys } = await makeKeys();
  assert.equal(keys.authenticate('fixed-mcp-key', 'corp'), null);
  assert.equal(keys.authenticate('', 'corp'), null);
});

test('FR-MSG-008/009: keys are stored hashed and survive a restart', async () => {
  const { keys, keysPath } = await makeKeys();
  const contact = keys.issueContactKey('corp');
  const ticket = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  keys.authenticate(ticket.token, 'guest');
  const pairing = keys.issuePairingToken();
  await keys.whenSaved();
  const raw = await fs.readFile(keysPath, 'utf8');
  for (const plain of [contact, ticket.token, pairing.token]) assert.equal(raw.includes(plain), false, plain);
  const again = createMessengerKeys({ path: keysPath, now: () => 0 });
  assert.deepEqual(again.authenticate(contact, 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(again.allowedRooms('guest'), ['rm_a']);
  assert.deepEqual(again.authenticate(pairing.token, 'home'), { kind: 'contact', scopes: CONTACT_SCOPES });
});

test('SEC-MSG-002 AC-2: fileGrantKey is 32 random bytes created once by createMessengerKeys and kept in keys.json', async () => {
  const { keys, keysPath } = await makeKeys();
  const key = keys.fileGrantKey();
  assert.equal(key.length, 32);
  assert.equal(Buffer.compare(keys.fileGrantKey(), key), 0, 'the same key on every read');
  await keys.whenSaved();
  const raw = JSON.parse(await fs.readFile(keysPath, 'utf8')) as Record<string, unknown>;
  assert.equal(Buffer.from(String(raw.fileGrantKey), 'base64').length, 32);
  const again = createMessengerKeys({ path: keysPath, now: () => 0 });
  assert.equal(Buffer.compare(again.fileGrantKey(), key), 0, 'kept across a restart');
  const other = await makeKeys();
  assert.notEqual(Buffer.compare(other.keys.fileGrantKey(), key), 0, 'random per store');
});

const roomActor = { type: 'mcp-peer', peer: 'guest', scopes: ['mcp:room'] };

test('FR-MSG-009 AC-2: a room-key link may call room peer tools only', () => {
  const allowed = () => ['rm_a'] as string[];
  for (const tool of ['buildergate.session.list', 'buildergate.message.send', 'buildergate.sessions.search']) {
    assert.deepEqual(guardMessengerPeerCall({ tool, args: {}, actor: roomActor }, allowed), { ok: false, code: 'INVALID_SCOPE' }, tool);
  }
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.room.peer.sync', args: { roomId: 'rm_a' }, actor: roomActor }, allowed), null);
});

test('FR-MSG-009 AC-2: a room-key link may reach only the rooms of its key', () => {
  const allowed = () => ['rm_a'] as string[];
  for (const tool of ['join', 'sync', 'post', 'decline', 'member']) {
    const name = `buildergate.room.peer.${tool}`;
    assert.equal(guardMessengerPeerCall({ tool: name, args: { roomId: 'rm_a' }, actor: roomActor }, allowed), null, name);
    assert.deepEqual(guardMessengerPeerCall({ tool: name, args: { roomId: 'rm_b' }, actor: roomActor }, allowed), { ok: false, code: 'INVALID_SCOPE' }, name);
  }
  assert.deepEqual(guardMessengerPeerCall({ tool: 'buildergate.room.peer.invite', args: {}, actor: roomActor }, allowed), { ok: false, code: 'INVALID_SCOPE' });
});

test('FR-MSG-009 AC-2, SEC-MCP-006 AC-3: a contact keeps the session list and the room calls; fixed-key peers are not narrowed by the guard', () => {
  const contact = { type: 'mcp-peer', peer: 'corp', scopes: CONTACT_SCOPES };
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.session.list', args: {}, actor: contact }, () => 'all'), null);
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.room.peer.invite', args: {}, actor: contact }, () => 'all'), null);
  const fixed = { type: 'mcp-peer', peer: 'azure', scopes: ['mcp:sessions.list'] };
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.room.peer.deliver', args: { roomId: 'rm_x' }, actor: fixed }, () => 'none'), null);
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.session.list', args: {}, actor: { type: 'mcp-session', scopes: ['mcp:room'] } }, () => 'none'), null);
});

test('FR-MSG-008: contactNodes lists the nodes holding a contact key here', async () => {
  const { keys } = await makeKeys();
  keys.issueContactKey('corp');
  const pairing = keys.issuePairingToken();
  keys.authenticate(pairing.token, 'home');
  assert.deepEqual(keys.contactNodes(), ['corp', 'home']);
  keys.revokeContact('corp');
  assert.deepEqual(keys.contactNodes(), ['home']);
});

test('review H1: a ticket made for one node cannot be used under another node\'s name', async () => {
  const { keys } = await makeKeys();
  const ticket = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  assert.equal(keys.authenticate(ticket.token, 'bob'), null);
  assert.deepEqual(keys.authenticate(ticket.token, 'guest'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_a'] });
});

test('review H1: a ticket cannot take over a contact\'s name, and an open ticket cannot take over a room guest', async () => {
  const { keys } = await makeKeys();
  const contactKey = keys.issueContactKey('bob');
  const named = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'bob' });
  assert.equal(keys.authenticate(named.token, 'bob'), null);
  assert.deepEqual(keys.authenticate(contactKey, 'bob'), { kind: 'contact', scopes: CONTACT_SCOPES });
  const first = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  keys.authenticate(first.token, 'guest');
  const open = keys.issueRoomTicket({ roomId: 'rm_b', invitee: '' });
  assert.equal(keys.authenticate(open.token, 'guest'), null, 'an open ticket may not join an existing room key');
  assert.deepEqual(keys.authenticate(first.token, 'guest'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_a'] });
  assert.deepEqual(keys.authenticate(open.token, 'newcomer'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_b'] });
});

test('review H1: a pairing token cannot take over a name that already holds a contact key', async () => {
  const { keys } = await makeKeys();
  const existing = keys.issueContactKey('bob');
  const pairing = keys.issuePairingToken();
  assert.equal(keys.authenticate(pairing.token, 'bob'), null);
  assert.deepEqual(keys.authenticate(existing, 'bob'), { kind: 'contact', scopes: CONTACT_SCOPES });
});

test('review: after a second ticket the first room-key value stops working', async () => {
  const { keys } = await makeKeys();
  const first = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  keys.authenticate(first.token, 'guest');
  const second = keys.issueRoomTicket({ roomId: 'rm_b', invitee: 'guest' });
  keys.authenticate(second.token, 'guest');
  assert.equal(keys.authenticate(first.token, 'guest'), null);
});

test('review M4/H2: room-only is judged from the link scopes, not the scopes the caller sent', () => {
  const sneaky = { type: 'mcp-peer', peer: 'guest', scopes: [], linkScopes: ['mcp:room'] };
  assert.deepEqual(guardMessengerPeerCall({ tool: 'buildergate.session.list', args: {}, actor: sneaky }, () => ['rm_a']), { ok: false, code: 'INVALID_SCOPE' });
  // A room host calling deliver over my outbound room link: no key of mine, membership is checked by the rooms side.
  const host = { type: 'mcp-peer', peer: 'host1', scopes: ['mcp:room'], linkScopes: ['mcp:room'] };
  assert.equal(guardMessengerPeerCall({ tool: 'buildergate.room.peer.deliver', args: { roomId: 'rm_x' }, actor: host }, () => 'none'), null);
  assert.deepEqual(guardMessengerPeerCall({ tool: 'buildergate.session.list', args: {}, actor: host }, () => 'none'), { ok: false, code: 'INVALID_SCOPE' });
});

test('FR-MSG-008 AC-17: a re-pairing token is bound to one node, replaces that node\'s contact key on its first use only, and expires after 24 hours', async () => {
  const { keys, clock } = await makeKeys();
  const oldKey = keys.issueContactKey('corp');
  const { token, expiresAt } = keys.issuePairingToken({ node: 'corp' });
  assert.equal(expiresAt, new Date(DAY).toISOString());
  assert.equal(keys.authenticate(token, 'home'), null);
  assert.deepEqual(keys.authenticate(oldKey, 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(keys.authenticate(token, 'CORP'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.equal(keys.authenticate(oldKey, 'corp'), null);
  assert.deepEqual(keys.contactNodes(), ['corp'], 'still one contact key for the node');

  const late = keys.issuePairingToken({ node: 'corp' });
  clock.t += DAY + 1;
  assert.equal(keys.authenticate(late.token, 'corp'), null);
});

test('FR-MSG-008 AC-10/AC-17: bound names the node a contact or room key is bound to, without using up a token', async () => {
  const { keys } = await makeKeys();
  const contact = keys.issueContactKey('corp');
  const ticket = keys.issueRoomTicket({ roomId: 'r1', invitee: 'home' });
  const pairing = keys.issuePairingToken();
  assert.equal(keys.bound(contact)?.node ?? null, 'corp');
  assert.equal(keys.bound(ticket.token)?.node ?? null, null, 'an unused ticket is bound to no node yet');
  assert.equal(keys.bound(pairing.token)?.node ?? null, null);
  assert.equal(keys.bound('fixed-mcp-key')?.node ?? null, null);
  keys.authenticate(ticket.token, 'home');
  assert.equal(keys.bound(ticket.token)?.node ?? null, 'home');
  assert.deepEqual(keys.authenticate(pairing.token, 'lab'), { kind: 'contact', scopes: CONTACT_SCOPES }, 'bound did not use the pairing token');
});

test('FR-MSG-008 AC-10 (FND-004): bound tells a contact key from a room key, without using up a token', async () => {
  const { keys } = await makeKeys();
  const contact = keys.issueContactKey('corp');
  const ticket = keys.issueRoomTicket({ roomId: 'r1', invitee: 'home' });
  const pairing = keys.issuePairingToken();
  assert.equal(keys.bound(contact)?.kind ?? null, 'contact');
  assert.equal(keys.bound(ticket.token)?.kind ?? null, null, 'an unused ticket is no key yet');
  assert.equal(keys.bound(pairing.token)?.kind ?? null, null);
  assert.equal(keys.bound('fixed-mcp-key')?.kind ?? null, null);
  assert.equal(keys.bound('')?.kind ?? null, null);
  keys.authenticate(ticket.token, 'home');
  assert.equal(keys.bound(ticket.token)?.kind ?? null, 'room');
  assert.deepEqual(keys.authenticate(pairing.token, 'lab'), { kind: 'contact', scopes: CONTACT_SCOPES }, 'bound did not use the pairing token');
});

// ---- FR-MSG-008 AC-10 (review FND-202, decision D-008): a contact key offered and not yet accepted ----

// ---- FR-MSG-008 AC-6, AC-17 (FND-401): a re-pairing token outlives no contact ----

test('FR-MSG-008 AC-6, AC-17 (FND-401): revoking a contact also voids the re-pairing token bound to that node', async () => {
  const { keys } = await makeKeys();
  keys.issueContactKey('corp');
  const { token } = keys.issuePairingToken({ node: 'corp' });
  keys.revokeContact('CORP');
  assert.equal(keys.authenticate(token, 'corp'), null, 'the removed contact cannot come back with its re-pairing token');
  assert.notEqual(keys.allowedRooms('corp'), 'all');
  assert.deepEqual(keys.contactNodes(), []);
});

test('FR-MSG-008 AC-17 (FND-401): a re-pairing token only replaces the contact key its node holds; with none it authenticates nothing', async () => {
  const { keys } = await makeKeys();
  const { token } = keys.issuePairingToken({ node: 'corp' });
  assert.equal(keys.authenticate(token, 'corp'), null);
  assert.deepEqual(keys.contactNodes(), [], 'no contact key is made from it');
});

// @req FR-MSG-018 AC-5
test('FR-MSG-018 AC-5: a relayed pairing token issued with the 20-second lifetime is single-use and expires after 20 seconds', async () => {
  const { keys, clock } = await makeKeys();
  const { token, expiresAt } = keys.issuePairingToken({ ttlMs: 20_000 });
  assert.equal(expiresAt, new Date(20_000).toISOString());
  assert.deepEqual(keys.authenticate(token, 'park'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.equal(keys.authenticate(token, 'kim'), null, 'a second use under another name finds nothing');

  const late = keys.issuePairingToken({ ttlMs: 20_000 });
  clock.t += 20_001;
  assert.equal(keys.authenticate(late.token, 'choi'), null, 'past 20 seconds the token is gone');
});

/** What a hello that proves `key` is checked with. */
const proofOf = (key: string) => ({ matches: (keyHash: Buffer) => keyHash.equals(peerKeyHash(key)) });

test('SEC-MSG-003 AC-1: a pairing token, a contact key and a room ticket work by proof as they do in the clear', async () => {
  const { keys } = await makeKeys();
  const { token } = keys.issuePairingToken();
  assert.equal(keys.authenticate(proofOf('another'), 'corp'), null);
  assert.deepEqual(keys.authenticate(proofOf(token), 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.deepEqual(keys.authenticate(proofOf(token), 'corp'), { kind: 'contact', scopes: CONTACT_SCOPES });
  assert.equal(keys.authenticate(proofOf(token), 'home'), null);
  assert.deepEqual(keys.bound(proofOf(token)), { node: 'corp', kind: 'contact' });
  const ticket = keys.issueRoomTicket({ roomId: 'rm_a', invitee: 'guest' });
  assert.deepEqual(keys.authenticate(proofOf(ticket.token), 'guest'), { kind: 'room', scopes: ROOM_SCOPES, rooms: ['rm_a'] });
  assert.deepEqual(keys.bound(proofOf(ticket.token)), { node: 'guest', kind: 'room' });
});

test('SEC-MSG-003 AC-4: a key that was proved once is refused in the clear, also after a restart, until the node gets a new one', async () => {
  const { keys, keysPath } = await makeKeys();
  const key = keys.issueContactKey('corp');
  // Until then a server from before the upgrade keeps connecting (AC-3).
  assert.ok(keys.authenticate(key, 'corp'));
  assert.ok(keys.authenticate(proofOf(key), 'corp'));
  assert.equal(keys.authenticate(key, 'corp'), null);
  const paired = keys.issuePairingToken();
  assert.ok(keys.authenticate(proofOf(paired.token), 'home'));
  assert.equal(keys.authenticate(paired.token, 'home'), null);
  await keys.whenSaved();
  const reloaded = createMessengerKeys({ path: keysPath });
  assert.equal(reloaded.authenticate(key, 'corp'), null);
  assert.ok(reloaded.authenticate(proofOf(key), 'corp'));
  assert.ok(reloaded.authenticate(reloaded.issueContactKey('corp'), 'corp'));
});
