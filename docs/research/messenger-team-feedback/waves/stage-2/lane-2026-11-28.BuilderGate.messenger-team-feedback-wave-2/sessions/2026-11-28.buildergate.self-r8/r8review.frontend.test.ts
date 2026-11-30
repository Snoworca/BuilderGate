import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { messengerErrorKey } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/frontend/src/components/Messenger/messengerErrors.ts';
const en = JSON.parse(fs.readFileSync('/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/frontend/public/locales/messages.en.json', 'utf8'));
test('PROBE T1 (P6): an accept refused INVALID_REQUEST by the sender tells the user to check what they entered', () => {
  const key = messengerErrorKey('INVALID_REQUEST');
  assert.doesNotMatch(en[key as string], /Check what you entered/u, `accept of a withdrawn contact request shows: ${en[key as string]}`);
});
test('PROBE CC (dead key): connectFailureKey never yields receivingOff', async () => {
  const { connectFailureKey } = await import('/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/frontend/src/components/Messenger/messengerModel.ts');
  const codes = ['LAN_OFF', 'CODE_INVALID', 'ADDRESS_UNREACHABLE', 'TLS_FINGERPRINT_CHANGED', 'LAN_ADDRESS_DENIED', 'PEER_HAS_MCP_LINK', 'RECEIVING_OFF', undefined];
  assert.ok(codes.some((code) => connectFailureKey(code) === 'messenger.connect.error.receivingOff'), 'no code maps to receivingOff');
});
