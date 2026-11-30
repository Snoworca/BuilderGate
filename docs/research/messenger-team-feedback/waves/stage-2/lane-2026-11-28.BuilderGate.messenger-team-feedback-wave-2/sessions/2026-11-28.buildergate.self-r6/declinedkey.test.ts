import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MESSENGER_CONTACT_KEY_TOOL } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.ts';
import { FakeClock, messengerServer, roomGuestAndHost, settleBoth, type MessengerServer } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/.kiwi/sessions/2026-11-28.buildergate.self-r6/harness.ts';

test('AC-10: after the receiver declined, the sender issues no contact key over that connection', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  const [card] = alpha.net.requestsView();
  assert.equal((await alpha.net.declineRequest(card!.id)).ok, true);
  await settleBoth(clock, alpha, zulu);
  assert.deepEqual(zulu.net.contactsView(), [], 'zulu stopped waiting');
  // the room-key holder asks for the contact key anyway, over its own connection
  const answer = await alpha.manager.call({ peer: 'zulu', tool: MESSENGER_CONTACT_KEY_TOOL, arguments: { name: 'alpha' }, scopes: [] });
  console.log('key answer after decline', answer, 'zulu key holders', zulu.keys.contactNodes());
  assert.equal(answer.ok, false, 'a declined request leaves nothing that issues a key');
  assert.deepEqual(zulu.keys.contactNodes(), []);
});

test('AC-10: a sender whose add fell back to a code (no request sent) issues no contact key on demand', async () => {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  const alpha = await messengerServer(clock, 'alpha', '10.0.0.1', network);
  const zulu = await messengerServer(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start();
  zulu.manager.start();
  // zulu's user clicked Add to contacts for alpha while alpha was not connected here: nothing was sent
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'none' });
  const ticket = zulu.keys.issueRoomTicket({ roomId: 'r1', invitee: 'alpha' });
  assert.equal((await alpha.net.ensureRoomLink({ hostNode: 'zulu', urls: zulu.net.connectInfo().urls, fp: '', token: ticket.token })).ok, true);
  await clock.advance(2_000);
  const answer = await alpha.manager.call({ peer: 'zulu', tool: MESSENGER_CONTACT_KEY_TOOL, arguments: { name: 'alpha' }, scopes: [] });
  console.log('key answer without any request', answer, 'zulu key holders', zulu.keys.contactNodes(), 'zulu allowedRooms(alpha)', zulu.keys.allowedRooms('alpha'));
  assert.equal(answer.ok, false, 'a key is issued only for a request zulu sent and alpha accepted');
});
