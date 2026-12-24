// Issue #484: a room message was typed into the shell that an ended agent left. The room service asks for every paste
// whether an agent is there now; the harness `presence` answers that question, `sessions` only what is shown.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork, type FakeServer } from './testHarness.js';

type Rec = Record<string, unknown>;
const MINUTE = 60_000;

async function soloRoom(sessions = ['a1']) {
  const net = new FakeNetwork();
  const alice = await net.add('alice', sessions.map((sessionKey) => ({ sessionKey, name: sessionKey })));
  for (const key of sessions) alice.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: 'r', sessions, people: [] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  await net.idle();
  alice.pastes.length = 0;
  alice.looks.length = 0;
  return { net, alice, roomId: (created.room as Rec).id as string };
}

/** Lets everything run that does not wait for an agent; idle() would wait for the receipt too. */
const settle = async () => { for (let turn = 0; turn < 50; turn += 1) await new Promise((resolve) => setImmediate(resolve)); };
const pasted = (server: FakeServer, key: string) => server.pastes.filter(({ sessionKey }) => sessionKey === key).map(({ text }) => text).join('\n');
const receipts = async (server: FakeServer, roomId: string) => (((await server.svc.getRoom(roomId, {}) as Rec).messages as Rec[]).at(-1)!).receipts;

test('FR-MSG-004 AC-1: nothing is typed into the shell an ended agent left, though the session is still shown with its agent', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.presence.set('a1', 'none');
  await alice.svc.postFromUi(roomId, 'rm -rf build');
  await net.idle();
  assert.deepEqual(alice.pastes, []);
  assert.deepEqual(await receipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 } });
});

test('FR-MSG-004 AC-1 AC-6: while the agent is looked for the message waits without a refusal, and is typed once when the look is done', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.presence.set('a1', 'awaited');
  await alice.svc.postFromUi(roomId, '하나');
  await alice.svc.postFromUi(roomId, '둘');
  await settle();
  assert.deepEqual(alice.pastes, []);
  alice.presence.set('a1', 'here');
  alice.svc.retryWaiting();
  await net.idle();
  const text = pasted(alice, 'a1');
  assert.ok(text.indexOf('하나') >= 0 && text.indexOf('하나') < text.indexOf('둘'), text);
  assert.equal(text.split('하나').length, 2, 'once');
  assert.equal(alice.logs.some((entry) => entry.retrying === true), false, 'a short look is no refusal');
});

test('FR-MSG-004 AC-1 AC-8: the look finds only a shell: skipped with NO_AGENT, never typed', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.presence.set('a1', 'awaited');
  await alice.svc.postFromUi(roomId, 'ls');
  await settle();
  alice.presence.set('a1', 'none');
  alice.svc.retryWaiting();
  await net.idle();
  assert.deepEqual(alice.pastes, []);
  assert.deepEqual(await receipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { NO_AGENT: 1 } });
});

test('FR-MSG-004 AC-6 AC-9: an agent that is awaited longer is reported as not ready, and the message still ends with the 30-minute limit', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.presence.set('a1', 'awaited');
  await alice.svc.postFromUi(roomId, '기다림');
  await settle();
  net.clock += 5_000;
  await alice.svc.tick();
  await net.idle();
  assert.deepEqual(await receipts(alice, roomId), { targets: 1, delivered: 1, pasted: 0, skipped: 1, skippedReasons: { AGENT_NOT_READY: 1 } });
  net.clock += 31 * MINUTE;
  alice.presence.set('a1', 'here');
  await alice.svc.tick();
  await net.idle();
  assert.equal(pasted(alice, 'a1'), '');
});

test('FR-MSG-004 AC-9: the time an agent is awaited counts from the end of the look, however long that takes', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.presence.set('a1', 'looking');
  await alice.svc.postFromUi(roomId, '느린 목록');
  await settle();
  net.clock += 16_000;
  await alice.svc.tick();
  await settle();
  alice.presence.set('a1', 'awaited');
  alice.svc.retryWaiting();
  await settle();
  assert.deepEqual(await receipts(alice, roomId), { targets: 1, delivered: 0, pasted: 0 });
  net.clock += 5_000;
  alice.presence.set('a1', 'looking');
  await alice.svc.tick();
  await net.idle();
  assert.deepEqual(((await receipts(alice, roomId)) as Rec).skippedReasons, { AGENT_NOT_READY: 1 });
  alice.presence.set('a1', 'here');
  alice.svc.retryWaiting();
  await net.idle();
  assert.ok(pasted(alice, 'a1').includes('느린 목록'));
});

test('FR-MSG-004 AC-9: a session whose agent is looked for does not hold up the others', async () => {
  const { net, alice, roomId } = await soloRoom(['a1', 'a2']);
  alice.presence.set('a1', 'awaited');
  await alice.svc.postFromUi(roomId, '모두에게');
  await settle();
  assert.equal(pasted(alice, 'a1'), '');
  assert.ok(pasted(alice, 'a2').includes('모두에게'));
  assert.deepEqual(await receipts(alice, roomId), { targets: 2, delivered: 1, pasted: 1 }, 'its receipt does not wait either');
  alice.presence.set('a1', 'here');
  alice.svc.retryWaiting();
  await net.idle();
  assert.ok(pasted(alice, 'a1').includes('모두에게'));
});

test('FR-MSG-004 AC-1: each message of a batch asks again, so an agent that ends in between gets no more', async () => {
  const { net, alice, roomId } = await soloRoom();
  alice.bracketed.delete('a1');
  alice.presence.set('a1', 'awaited');
  await alice.svc.postFromUi(roomId, '첫째');
  await alice.svc.postFromUi(roomId, '둘째');
  await settle();
  alice.presence.set('a1', 'here');
  alice.beforePaste = (_key, text) => { if (text.includes('첫째') && !text.includes('\n')) alice.presence.set('a1', 'none'); };
  alice.svc.retryWaiting();
  await net.idle();
  assert.ok(pasted(alice, 'a1').includes('첫째'));
  assert.ok(!pasted(alice, 'a1').includes('둘째'));
});

test('FR-MSG-004 AC-1: showing rooms and the regular tick look at no terminal', async () => {
  const { net, alice, roomId } = await soloRoom();
  await alice.svc.getRoom(roomId, {});
  await alice.svc.tick();
  await net.idle();
  assert.deepEqual(alice.looks, []);
});
