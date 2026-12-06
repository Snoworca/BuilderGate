// FR-MCP-020 (#233): the Remote links tab of the MCP settings window -- draft from the server
// settings, and the patch built back from it.
import './i18nTestSetup.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildPeerLinksPatch,
  createPeerLinksDraft,
  effectivePeerTimeoutSeconds,
  emptyPeerLinkRow,
  needsCertificateTrust,
  peerStateLabelKey,
  type PeerLinksSettingsView,
} from '../../src/components/McpControlManager/peerLinksModel.ts';
import { koCatalog } from './i18nTestSetup.ts';

const view: PeerLinksSettingsView = {
  nodeName: 'corp',
  heartbeatMs: 15_000,
  timeoutMs: null,
  queueTtlMs: 60_000,
  keyQueueTtlMs: 5_000,
  maxQueuedMessages: 256,
  maxQueuedBytes: 1_048_576,
  inboundScopes: ['mcp:sessions.list', 'mcp:message.paste'],
  links: [{ name: 'azure', url: 'wss://a/mcp/peer', hasAccessKey: true, enabled: true, tlsFingerprintSha256: 'ab'.repeat(32) }],
};

test('FR-MCP-020 AC-1: the draft shows seconds, an empty timeout, and no key text', () => {
  const draft = createPeerLinksDraft(view);
  assert.equal(draft.heartbeatSecondsText, '15');
  assert.equal(draft.timeoutSecondsText, '');
  assert.equal(draft.queueTtlSecondsText, '60');
  assert.equal(draft.keyQueueTtlSecondsText, '5');
  assert.equal(draft.maxQueuedMessagesText, '256');
  assert.equal(draft.links[0]!.accessKey, '');
  assert.equal(draft.links[0]!.hasAccessKey, true);
  assert.equal(effectivePeerTimeoutSeconds(draft), 37.5);
  assert.equal(effectivePeerTimeoutSeconds({ ...draft, timeoutSecondsText: '90' }), 90);
});

test('FR-MCP-020 AC-1/AC-2: the patch goes back in ms, keeps an empty key empty, and an empty timeout as null', () => {
  const draft = createPeerLinksDraft(view);
  const result = buildPeerLinksPatch({ ...draft, heartbeatSecondsText: '20', links: [...draft.links, { ...emptyPeerLinkRow(), name: 'lab', url: 'wss://b/mcp/peer', accessKey: ' k2 ' }] });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.patch.heartbeatMs, 20_000);
  assert.equal(result.patch.timeoutMs, null);
  assert.equal(result.patch.queueTtlMs, 60_000);
  // FR-MCP-024 AC-5: the fingerprint is never sent; the server keeps the one it remembered.
  assert.deepEqual(result.patch.links, [
    { name: 'azure', url: 'wss://a/mcp/peer', accessKey: '', enabled: true },
    { name: 'lab', url: 'wss://b/mcp/peer', accessKey: 'k2', enabled: true },
  ]);
});

test('FR-MCP-020 AC-3: numbers that are not numbers are caught before saving', () => {
  const draft = createPeerLinksDraft(view);
  const result = buildPeerLinksPatch({ ...draft, heartbeatSecondsText: 'abc', maxQueuedMessagesText: '-1' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(Object.keys(result.errors).sort(), ['heartbeatSecondsText', 'maxQueuedMessagesText']);
});

test('FR-MCP-020 AC-5: each link state has a label in the catalog', () => {
  for (const state of ['connecting', 'connected', 'disconnected', 'other'] as const) {
    assert.ok(peerStateLabelKey(state) in koCatalog, state);
  }
});

test('FR-MCP-020 AC-3: field errors from the server are named by their field, and by remote number for a link', async () => {
  const { describePeerFieldErrors } = await import('../../src/components/McpControlManager/peerLinksModel.ts');
  const lines = describePeerFieldErrors({ 'links.1.url': 'wss://host:port/mcp/peer', heartbeatMs: 'a whole number', mystery: 'x' });
  assert.deepEqual(lines, [
    `${koCatalog['mcp.peers.link.url']}(원격 2): wss://host:port/mcp/peer`,
    `${koCatalog['mcp.peers.heartbeat']}: a whole number`,
    'mystery: x',
  ]);
});

// FR-MSG-008 / FR-MCP-020: the messenger adds and renames links while this panel is open. Saving
// merges the user's edits onto a fresh read instead of writing back the stale list.
const fresh = (links: PeerLinksSettingsView['links'], nodeName = 'corp'): PeerLinksSettingsView => ({ ...view, nodeName, links });
const room = { name: 'park', url: 'wss://c/mcp/peer', hasAccessKey: true, enabled: true, kind: 'room' };

test('FR-MCP-020: a link added elsewhere after the panel loaded is kept, not dropped', () => {
  const draft = createPeerLinksDraft(view);
  const result = buildPeerLinksPatch(draft, fresh([...view.links, room]));
  assert.ok(result.ok);
  assert.deepEqual(result.patch.links.map((link) => link.name), ['azure', 'park']);
  assert.deepEqual(result.patch.links[1], { name: 'park', url: 'wss://c/mcp/peer', accessKey: '', enabled: true });
});

test('FR-MCP-020: a link renamed elsewhere is not reverted by an untouched row', () => {
  const draft = createPeerLinksDraft(view);
  const renamed = { ...view.links[0]!, name: 'kim' };
  const result = buildPeerLinksPatch(draft, fresh([renamed]));
  assert.ok(result.ok);
  assert.deepEqual(result.patch.links.map((link) => link.name), ['kim']);
});

test('FR-MCP-020: edited rows win, deleted rows stay deleted, new rows are added', () => {
  const base = { ...view, links: [...view.links, { name: 'lab', url: 'wss://b/mcp/peer', hasAccessKey: false, enabled: true }] };
  const draft = createPeerLinksDraft(base);
  const edited = { ...draft, links: [{ ...draft.links[0]!, url: 'wss://a2/mcp/peer' }, { ...emptyPeerLinkRow(), name: 'new', url: 'wss://n/mcp/peer' }] };
  const result = buildPeerLinksPatch(edited, fresh([{ ...base.links[0]!, enabled: false }, { ...base.links[1]!, url: 'wss://b2/mcp/peer' }, room]));
  assert.ok(result.ok);
  assert.deepEqual(result.patch.links.map((link) => [link.name, link.url]), [
    ['azure', 'wss://a2/mcp/peer'],
    ['park', 'wss://c/mcp/peer'],
    ['new', 'wss://n/mcp/peer'],
  ]);
});

test('FR-MCP-020: my name changed elsewhere is kept unless the panel changed it', () => {
  const draft = createPeerLinksDraft(view);
  const untouched = buildPeerLinksPatch(draft, fresh(view.links, 'hong'));
  assert.ok(untouched.ok);
  assert.equal(untouched.patch.nodeName, 'hong');
  const touched = buildPeerLinksPatch({ ...draft, nodeName: 'mine' }, fresh(view.links, 'hong'));
  assert.ok(touched.ok);
  assert.equal(touched.patch.nodeName, 'mine');
});

test('FR-MCP-024 AC-4: only an outbound link refused for a changed certificate offers "trust the new certificate"', () => {
  const base = { name: 'azure', state: 'disconnected' as const, queued: 0 };
  assert.equal(needsCertificateTrust({ ...base, direction: 'outbound', lastError: 'PEER_TLS_FINGERPRINT_MISMATCH' }), true);
  assert.equal(needsCertificateTrust({ ...base, direction: 'inbound', lastError: 'PEER_TLS_FINGERPRINT_MISMATCH' }), false);
  assert.equal(needsCertificateTrust({ ...base, direction: 'outbound', lastError: 'ECONNREFUSED' }), false);
  assert.equal(needsCertificateTrust({ ...base, direction: 'outbound' }), false);
});

test('FR-MCP-024 AC-1/AC-7: the address field asks for the MCP address and the key field is the MCP key', () => {
  assert.equal(koCatalog['mcp.peers.link.url'], 'MCP 주소');
  assert.equal(koCatalog['mcp.peers.link.accessKey'], 'MCP 키');
  assert.equal('mcp.peers.link.fingerprint' in koCatalog, false);
});

test('FR-MCP-020 AC-6 (#267): a refused server name shows the same wording as a messenger rename', async () => {
  const { describePeerFieldErrors } = await import('../../src/components/McpControlManager/peerLinksModel.ts');
  assert.deepEqual(describePeerFieldErrors({ nodeName: 'NAME_HAS_CONTACTS' }), [
    `${koCatalog['mcp.peers.nodeName']}: ${koCatalog['messenger.name.error.hasContacts']}`,
  ]);
  assert.deepEqual(describePeerFieldErrors({ nodeName: 'NAME_TAKEN' }), [
    `${koCatalog['mcp.peers.nodeName']}: ${koCatalog['messenger.name.error.duplicate']}`,
  ]);
});
