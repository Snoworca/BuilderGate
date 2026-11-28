import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const ROOT = process.env.ROOT!;
const { createMessengerKeys } = await import(ROOT + '/server/src/services/messenger/keys.ts');
const { createMessengerNet } = await import(ROOT + '/server/src/services/messenger/contacts.ts');
const { DEFAULT_PEER_LINK_SETTINGS } = await import(ROOT + '/server/src/services/peer/peerLinkSettings.ts');
test('bob converted its link with K1; a repeated add whose peer call fails must not leave bob without a working key', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reofferf-'));
  const keys = createMessengerKeys({ path: path.join(dir, 'k.json') });
  const peers = [{ name: 'bob', direction: 'inbound', state: 'connected', queued: 0 }] as any;
  const sent: string[] = [];
  const answers = [{ ok: true, state: 'converted' }, { ok: false, code: 'PEER_CALL_TIMEOUT' }];
  const net = createMessengerNet({ keys, peers: { nodeName: () => 'alice', list: () => peers, dropPeer: () => {}, call: async (c: any) => { sent.push(c.arguments.key); return answers.shift(); } },
    peerSettings: { get: () => ({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'alice', links: [] }), update: async () => ({ ok: true }) },
    lan: { status: () => ({ receiving: true, port: 3334, protocol: 'http', allowList: [] }), set: async () => ({ ok: true }) } as any,
    certificateFingerprint: () => '', lanAddresses: () => ['10.1.2.3'], http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    notify: () => {}, dataPath: path.join(dir, 'c.json') } as any);
  net.notePeerHello('bob', { listener: 'lan', messengerKey: true });
  await net.addParticipantContact('bob');
  const second = await net.addParticipantContact('bob');
  console.log('second ->', JSON.stringify(second), 'authenticate(K1) ->', JSON.stringify(keys.authenticate(sent[0], 'bob')), 'contactNodes ->', JSON.stringify(keys.contactNodes()));
  assert.notEqual(keys.authenticate(sent[0], 'bob'), null);
});
