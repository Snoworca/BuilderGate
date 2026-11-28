import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork } from './testHarness.js';
type Rec = Record<string, unknown>;
const pastedText = (s: any, k: string) => s.pastes.filter((p: any) => p.sessionKey === k).map((p: any) => p.text).join('\n');

test('repro A1: a session added after a message is not given that older message after a restart', async () => {
  const net = new FakeNetwork();
  const sessions = [{ sessionKey: 'a1', name: 'a1' }, { sessionKey: 'a2', name: 'a2' }];
  const alice = await net.add('alice', sessions);
  alice.bracketed.add('a1'); alice.bracketed.add('a2');
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await alice.svc.postFromSession('a1', roomId, 'a2 가 들어오기 전 글');
  await net.idle();
  const invited = await alice.svc.invite(roomId, { sessions: ['a2'] }) as Rec;
  assert.equal(invited.ok, true, JSON.stringify(invited));
  await net.idle();
  await alice.svc.postFromUi(roomId, '들어온 뒤 글 1');
  await net.idle();
  assert.equal(pastedText(alice, 'a2').includes('a2 가 들어오기 전 글'), false, 'before restart: not pasted (baseline)');
  const restarted = await net.add('alice', sessions, alice.store);
  restarted.bracketed.add('a1'); restarted.bracketed.add('a2');
  await restarted.svc.postFromUi(roomId, '재시작 뒤 글');
  await restarted.svc.idle();
  assert.equal(pastedText(restarted, 'a2').includes('a2 가 들어오기 전 글'), false, `after restart a message from before a2 joined was pasted into a2: ${pastedText(restarted, 'a2')}`);
});

test('repro A2: store from before `settled` (pasted only) — a NO_AGENT skip is pasted after the upgrade restart', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'a1' }]);
  const bob = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  net.befriend('alice', 'bob');
  alice.bracketed.add('a1'); bob.bracketed.add('b1');
  const created = await alice.svc.createRoom({ name: '팀', sessions: ['a1'], people: ['bob'] }) as Rec;
  const roomId = (created.room as Rec).id as string;
  await net.idle();
  await bob.svc.acceptInvite(bob.svc.state().invites[0]!.id, { sessions: ['b1'], personOnly: false });
  await net.idle();
  bob.sessions[0]!.agent = null;
  await alice.svc.postFromUi(roomId, '셸에는 안 감');
  await net.idle();
  const state = await bob.store.load();
  for (const r of state.rooms) delete (r.meta as any).settled; // older store file: no settled field
  await bob.store.saveState(state);
  const restarted = await net.add('bob', [{ sessionKey: 'b1', name: 'api' }], bob.store);
  restarted.bracketed.add('b1');
  await alice.svc.postFromUi(roomId, '재시작 뒤 새 글');
  await net.idle();
  assert.equal(pastedText(restarted, 'b1').includes('셸에는 안 감'), false, `pasted after upgrade restart: ${pastedText(restarted, 'b1')}`);
});
