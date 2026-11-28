import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork } from './testHarness.js';
type Rec = Record<string, unknown>;

test('R2 repro: after continueRoom + restart, a copied message is not pasted again into the same session', async () => {
  const net = new FakeNetwork();
  const sessions = [{ sessionKey: 'a1', name: 'a1' }, { sessionKey: 'a2', name: 'a2' }];
  const alice = await net.add('alice', sessions);
  for (const key of ['a1', 'a2']) alice.bracketed.add(key);
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1', 'a2'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await alice.svc.postFromUi(roomId, '이어가기 전 글');
  await net.idle();
  const before = alice.pastes.filter((p) => p.sessionKey === 'a1' && p.text.includes('이어가기 전 글')).length;
  const continued = await alice.svc.continueRoom(roomId) as Rec;
  assert.equal(continued.ok, true, JSON.stringify(continued));
  const newId = (continued.room as Rec).id as string;
  await net.idle();
  const restarted = await net.add('alice', sessions, alice.store);
  for (const key of ['a1', 'a2']) restarted.bracketed.add(key);
  await restarted.svc.postFromUi(newId, '재시작 뒤 새 방 글');
  await net.idle();
  const after = restarted.pastes.filter((p) => p.sessionKey === 'a1' && p.text.includes('이어가기 전 글')).length;
  console.log('before restart pastes of copied msg into a1:', before, '| after restart:', after,
    '| a1 pastes after restart:', JSON.stringify(restarted.pastes.filter((p) => p.sessionKey === 'a1').map((p) => p.text.slice(0, 60))));
  assert.equal(after, 0, 'copied message pasted again after restart');
});
