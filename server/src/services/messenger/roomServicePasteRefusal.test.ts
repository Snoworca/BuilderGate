// Issue #268: a received room message was sometimes not pasted into the member session.
// The real paster (index.ts createMessengerPaster) answers a bare `false` when the input gateway
// refuses the write for a moment, e.g. INPUT_REJECTED_REPLAY_PENDING while a browser client of that
// session has a replay or screen repair pending (SessionInputGateway.ts, replayPolicy 'reject').
// The harness `failPaste` answers the same `false`; the refusal clears before the next message.
import test from 'node:test';
import assert from 'node:assert/strict';
import { FakeNetwork } from './testHarness.js';

type Rec = Record<string, unknown>;

test.skip('repro #268: a message refused for a moment is still pasted once the session takes input again', async () => {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  alice.bracketed.add('a1');
  const created = await alice.svc.createRoom({ name: 'r', sessions: ['a1'], people: [] }) as Rec;
  assert.equal(created.ok, true, JSON.stringify(created));
  const roomId = (created.room as Rec).id as string;
  await net.idle();

  alice.failPaste.add('a1');
  const first = await alice.svc.postFromUi(roomId, '첫 번째 지시') as Rec;
  await net.idle();
  alice.failPaste.delete('a1');
  await alice.svc.postFromUi(roomId, '두 번째 지시');
  await net.idle();

  const pasted = alice.pastes.filter((paste) => paste.sessionKey === 'a1').map((paste) => paste.text);
  console.log('first send delivery:', JSON.stringify(first.delivery));
  console.log('pastes into a1:', JSON.stringify(pasted));
  assert.ok(
    pasted.some((text) => text.includes('첫 번째 지시')),
    `the first message never reached session a1; pastes: ${JSON.stringify(pasted)}`,
  );
});
