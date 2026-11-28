import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const ROOT = process.env.ROOT!;
const { createMessengerKeys } = await import(ROOT + '/server/src/services/messenger/keys.ts');
const { createMessengerNet } = await import(ROOT + '/server/src/services/messenger/contacts.ts');
const { DEFAULT_PEER_LINK_SETTINGS } = await import(ROOT + '/server/src/services/peer/peerLinkSettings.ts');
for (const answerState of ['converted', 'pending']) {
test(`a second "add to contacts" for bob after the offer was answered ${answerState} keeps the key bob holds`, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reoffer-'));
  const keys = createMessengerKeys({ path: path.join(dir, 'k.json') });
  const peers = [{ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 }] as any;
  const sent: string[] = [];
  const net = createMessengerNet({ keys, peers: { nodeName: () => 'alice', list: () => peers, dropPeer: () => {}, call: async (c: any) => { sent.push(c.arguments.key); return { ok: true, state: answerState }; } },
    peerSettings: { get: () => ({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'alice', links: [] }), update: async () => ({ ok: true }) },
    lan: { status: () => ({ receiving: true, port: 3334, protocol: 'http', allowList: [] }), set: async () => ({ ok: true }) } as any,
    certificateFingerprint: () => '', lanAddresses: () => ['10.1.2.3'], http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    notify: () => {}, dataPath: path.join(dir, 'c.json') } as any);
  net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  const first = await net.addParticipantContact('bob');
  const second = await net.addParticipantContact('bob');
  const k1 = sent[0]!;
  console.log(answerState, 'first ->', JSON.stringify(first), 'second ->', JSON.stringify(second), 'offers sent:', sent.length, 'authenticate(K1) ->', JSON.stringify(keys.authenticate(k1, 'bob')));
  assert.equal(sent.length, 1, 'no second offer');
  assert.notEqual(keys.authenticate(k1, 'bob'), null, 'the key bob stored still works');
});
}
