// FR-MSG-004 AC-8: the real paster (index.ts createMessengerPaster) first resolves the target session. When that refuses
// (TARGET_NOT_LIVE, TARGET_NOT_FOUND), the paster must pass the code on like an input gateway refusal — a bare `false` is a
// write error and ends as PASTE_FAILED, so the room never shows SESSION_GONE and the entrance notice is not sent again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { pasterTargetAnswer } from './roomService.js';

test('FR-MSG-004 AC-8: a target the paster cannot resolve answers its refusal code, not a write error', () => {
  for (const code of ['TARGET_NOT_LIVE', 'TARGET_NOT_FOUND']) {
    assert.deepEqual(pasterTargetAnswer({ ok: false, code, message: 'refused' }), { ok: false, code });
  }
});

test('FR-MSG-004 AC-8: a resolved target lets the paste go on; a refusal without a code is a bare PASTE_FAILED', () => {
  assert.equal(pasterTargetAnswer({ ok: true, binding: { sessionKey: 'a1' } }), null);
  assert.deepEqual(pasterTargetAnswer({ ok: false }), { ok: false, code: 'PASTE_FAILED' });
});
