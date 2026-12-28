// FR-MCP-020 AC-2/AC-3/AC-4 (#233): the peer link settings file and the control behind
// GET/PUT /api/mcp-control/peers.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CryptoService } from '../CryptoService.js';
import { createPeerLinkControl, createPeerLinkFileStore } from './peerLinkStore.js';
import { DEFAULT_PEER_LINK_SETTINGS, type PeerLinkSettings } from './peerLinkSettings.js';

const link = { name: 'azure', url: 'wss://20.1.2.3:3333/mcp/peer', accessKey: 'secret-key-123', enabled: true };

async function tempPath() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-store-'));
  return path.join(dir, 'mcp-peer-links.json');
}

test('FR-MCP-020 AC-2: the access key is stored encrypted and read back', async () => {
  const dataPath = await tempPath();
  const crypto = new CryptoService('machine-a');
  const store = createPeerLinkFileStore({ dataPath, crypto, hostName: 'CORP-PC01' });
  const empty = await store.load();
  assert.equal(empty.nodeName, 'CORP-PC01');
  assert.deepEqual(empty.links, []);
  await store.save({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [link] });
  const raw = await fs.readFile(dataPath, 'utf8');
  assert.equal(raw.includes('secret-key-123'), false);
  const loaded = await store.load();
  assert.equal(loaded.nodeName, 'corp');
  assert.equal(loaded.links[0]!.accessKey, 'secret-key-123');
  // Another machine cannot read the key; the link stays, without it.
  const other = await createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-b'), hostName: 'x', warn: () => {} }).load();
  assert.equal(other.links[0]!.name, 'azure');
  assert.equal(other.links[0]!.accessKey, '');
});

test('SEC-BGSTAB-007 AC-5: saving other settings keeps an access key this installation cannot read', async () => {
  const dataPath = await tempPath();
  const owner = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  await owner.save({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [link] });
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-b'), hostName: 'corp', warn: () => {} });
  const loaded = await store.load();
  await store.save({ ...loaded, nodeName: 'renamed' });
  const kept = await owner.load();
  assert.equal(kept.nodeName, 'renamed');
  assert.equal(kept.links[0]!.accessKey, 'secret-key-123');
  // A key typed again replaces it, and a removed link takes it along.
  await store.save({ ...loaded, links: [{ ...link, accessKey: 'typed-again' }] });
  assert.equal((await store.load()).links[0]!.accessKey, 'typed-again');
});

test('FR-MCP-020 AC-2/AC-3/AC-4: the control hides keys, refuses bad values, and applies a good save', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const applied: PeerLinkSettings[] = [];
  const control = createPeerLinkControl({
    store,
    initial: await store.load(),
    apply: (settings) => applied.push(settings),
    status: () => [{ name: 'azure', direction: 'outbound', state: 'connecting', queued: 0 }],
  });
  const bad = await control.update({ heartbeatMs: 10 });
  assert.equal(bad.ok, false);
  assert.ok('heartbeatMs' in (bad.fieldErrors as Record<string, string>));
  assert.equal(applied.length, 0);

  const saved = await control.update({ links: [link] });
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(applied.length, 1);
  assert.equal(applied[0]!.links[0]!.accessKey, 'secret-key-123');
  assert.equal(JSON.stringify(saved).includes('secret-key-123'), false);

  const view = control.get();
  assert.equal(JSON.stringify(view).includes('secret-key-123'), false);
  const links = (view.settings as { links: Array<Record<string, unknown>> }).links;
  assert.equal(links[0]!.hasAccessKey, true);
  assert.equal(links[0]!.accessKey, undefined);
  assert.deepEqual(view.peers, [{ name: 'azure', direction: 'outbound', state: 'connecting', queued: 0 }]);
  assert.equal((view.defaults as Record<string, unknown>).timeoutRatio, 2.5);

  // Saving the same link with an empty key keeps the stored key.
  const again = await control.update({ links: [{ ...link, accessKey: '' }] });
  assert.equal(again.ok, true);
  assert.equal(applied[1]!.links[0]!.accessKey, 'secret-key-123');
  assert.equal((await store.load()).links[0]!.accessKey, 'secret-key-123');
});

test('FR-MSG-009: a room link keeps its kind across save and load', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  await store.save({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [link, { ...link, name: 'host1', kind: 'room' }] });
  const loaded = await store.load();
  assert.equal(loaded.links[0]!.kind, undefined);
  assert.equal(loaded.links[1]!.kind, 'room');
});

test('FR-MSG-008: the control hands the current settings, keys included, to the messenger', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  await control.update({ links: [link] });
  assert.equal(control.settings().links[0]!.accessKey, 'secret-key-123');
});

test('FR-MCP-020 AC-6 (#267): a server name change in the remote links tab goes through the messenger rename check', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const applied: PeerLinkSettings[] = [];
  const asked: string[] = [];
  const control = createPeerLinkControl({
    store,
    initial: await store.load(),
    apply: (settings) => applied.push(settings),
    status: () => [],
    checkNodeName: (name) => { asked.push(name); return 'NAME_HAS_CONTACTS'; },
  });
  const refused = await control.update({ nodeName: 'renamed' });
  assert.deepEqual([refused.ok, refused.code, refused.fieldErrors], [false, 'VALIDATION_ERROR', { nodeName: 'NAME_HAS_CONTACTS' }]);
  assert.deepEqual(applied, [], 'a refused rename is not applied');
  assert.equal((await store.load()).nodeName, 'corp', 'a refused rename is not saved');
  // A save that keeps the name is not checked.
  const kept = await control.update({ nodeName: 'corp', links: [link] });
  assert.equal(kept.ok, true, JSON.stringify(kept));
  assert.deepEqual(asked, ['renamed']);
});

test('SEC-MSG-003 AC-4: a link that proved its key stays so across a panel save, a rename and a restart, until it gets another key', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  const proven = () => control.settings().links.map((entry) => entry.requiresKeyProof);
  await control.update({ links: [link, { ...link, name: 'other', accessKey: 'other-key-123' }] });
  assert.deepEqual(proven(), [undefined, undefined]);
  await control.learnKeyProof('secret-key-123');
  assert.deepEqual(proven(), [true, undefined]);
  await control.update({ links: [{ ...link, accessKey: '' }] });
  assert.deepEqual(proven(), [true]);
  await control.update({ links: [{ ...link, name: 'renamed' }] });
  assert.deepEqual(proven(), [true]);
  assert.equal((await store.load()).links[0]!.requiresKeyProof, true);
  await control.update({ links: [{ ...link, name: 'renamed', accessKey: 'new-key-123' }] });
  assert.deepEqual(proven(), [undefined]);
});

test('SEC-MSG-003 AC-6: a replaced key is saved on its links, and a save that was made with the key before it does not bring that back', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  const other = { ...link, name: 'other', accessKey: 'other-key-123' };
  await control.update({ links: [link, other] });
  const before = control.settings().links;
  const replacing = control.replaceKey(link, 'agreed-key-456');
  // The messenger renames a link as soon as it is connected, from the settings it read before the key was saved.
  const renaming = control.update({ links: before.map((entry) => (entry.name === 'azure' ? { ...entry, name: 'cloud' } : entry)) });
  assert.equal((await replacing).ok, true);
  assert.equal((await renaming).ok, true);
  for (const settings of [control.settings(), await store.load()]) {
    assert.deepEqual(settings.links.map(({ name, accessKey, requiresKeyProof }) => [name, accessKey, requiresKeyProof]),
      [['cloud', 'agreed-key-456', true], ['other', 'other-key-123', undefined]]);
  }
  assert.equal((await control.replaceKey({ ...link, accessKey: 'no-such-key' }, 'x')).ok, false, 'no link has that key any more');
  assert.doesNotMatch(JSON.stringify(control.get()), /replacedKeyHash/u, 'the browser is not told of it');
  // The same connection code pasted again names the old key, also after a restart.
  const restarted = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  for (let i = 0; i < 2; i += 1) {
    await restarted.update({ links: [{ ...link, name: 'cloud' }] });
    assert.deepEqual(restarted.settings().links.map((entry) => entry.accessKey), ['agreed-key-456']);
  }
  // Whoever knows the old key does not get the new one sent to a server of theirs.
  const elsewhere = { ...link, name: 'mallory' };
  for (const change of [{ url: 'wss://mallory.example/mcp/peer' }, { tlsFingerprintSha256: 'ef'.repeat(32) }]) {
    await restarted.update({ links: [...restarted.settings().links.slice(0, 1), { ...elsewhere, ...change }] });
    assert.deepEqual(restarted.settings().links.map((entry) => entry.accessKey), ['agreed-key-456', 'secret-key-123']);
  }
  await restarted.update({ links: [{ ...link, name: 'cloud', accessKey: 'another-key-789' }] });
  assert.deepEqual(restarted.settings().links.map((entry) => entry.accessKey), ['another-key-789']);
});

test('SEC-MSG-003 AC-6: a new key goes only to the links of the server it was agreed with', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  const pinned = { ...link, tlsFingerprintSha256: 'ab'.repeat(32) };
  await control.update({ links: [
    pinned,
    { ...link, name: 'elsewhere', url: 'wss://mallory.example/mcp/peer' },
    { ...link, name: 'other-certificate', tlsFingerprintSha256: 'ef'.repeat(32) },
  ] });
  assert.equal((await control.replaceKey(pinned, 'agreed-key-456')).ok, true);
  assert.deepEqual(control.settings().links.map((entry) => entry.accessKey), ['agreed-key-456', 'secret-key-123', 'secret-key-123']);
});

test('SEC-MSG-003 AC-6: after several changes of the key, and a new connection code, every code used before still leads to the link as it is', async () => {
  const dataPath = await tempPath();
  const store = createPeerLinkFileStore({ dataPath, crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  const paste = async (accessKey: string) => { await control.update({ links: [{ ...link, accessKey }] }); return control.settings().links[0]!.accessKey; };
  await paste('first-token');
  await control.replaceKey({ ...link, accessKey: 'first-token' }, 'K1');
  await control.replaceKey({ ...link, accessKey: 'K1' }, 'K2');
  for (const used of ['first-token', 'K1']) assert.equal(await paste(used), 'K2', used);
  assert.equal(await paste('second-token'), 'second-token', 'a new code is a new key');
  await control.replaceKey({ ...link, accessKey: 'second-token' }, 'K3');
  assert.equal((await control.update({ links: [{ ...link, name: 'renamed', accessKey: 'K3' }] })).ok, true);
  await control.update({ links: [{ ...link, accessKey: 'K3' }] });
  for (const used of ['first-token', 'K1', 'second-token']) assert.equal(await paste(used), 'K3', used);
});

test('SEC-MSG-003 AC-6: a link of the same name to another server does not take over the codes used for the one before', async () => {
  const store = createPeerLinkFileStore({ dataPath: await tempPath(), crypto: new CryptoService('machine-a'), hostName: 'corp' });
  const control = createPeerLinkControl({ store, initial: await store.load(), apply: () => {}, status: () => [] });
  await control.update({ links: [{ ...link, accessKey: 'first-token' }] });
  await control.replaceKey({ ...link, accessKey: 'first-token' }, 'K1');
  assert.equal((await control.update({ links: [{ ...link, url: 'wss://198.51.100.77:2001/mcp/peer', accessKey: 'other-token' }] })).ok, true);
  assert.equal(control.settings().links[0]!.replacedKeyHashes, undefined);
});
