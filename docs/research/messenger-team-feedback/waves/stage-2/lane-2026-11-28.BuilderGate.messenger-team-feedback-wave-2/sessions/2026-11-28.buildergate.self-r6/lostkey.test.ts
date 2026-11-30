import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ALL_WIRES, roomGuestAndHost, settleBoth } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r6/harness.ts';

test('AC-10: a key request whose answer is lost, then a decline of the card, leaves no contact key at the sender', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  const [card] = alpha.net.requestsView();
  // zulu's answers to alpha are lost on the current wire (alpha dialed zulu)
  for (const wire of ALL_WIRES) wire.dropToDialer = true;
  const accepting = alpha.net.acceptRequest(card!.id);
  await clock.advance(31_000);
  const accepted = await accepting;
  console.log('accept result', accepted, 'zulu key holders', zulu.keys.contactNodes(), 'alpha cards', alpha.net.requestsView().length);
  for (const wire of ALL_WIRES) wire.dropToDialer = false;
  await settleBoth(clock, alpha, zulu);
  const [still] = alpha.net.requestsView();
  assert.ok(still, 'the card stays after a failed accept');
  assert.equal((await alpha.net.declineRequest(still!.id)).ok, true);
  await settleBoth(clock, alpha, zulu);
  console.log('after decline: zulu key holders', zulu.keys.contactNodes(), 'zulu view', JSON.stringify(zulu.net.contactsView()), 'alpha links', alpha.settings().links.map((l) => l.kind));
  assert.deepEqual(zulu.keys.contactNodes(), [], 'a declined request leaves no key to take back');
});
