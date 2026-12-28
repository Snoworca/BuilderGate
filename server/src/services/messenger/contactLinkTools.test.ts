// SEC-MCP-006: what a messenger contact reaches over its link: the guard of the messenger, then the MCP tool service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { BUILDERGATE_MCP_TOOL_NAMES, createMcpToolService } from '../McpToolService.js';
import { DEFAULT_PEER_LINK_SETTINGS } from '../peer/peerLinkSettings.js';
import { CONTACT_LINK_TOOLS, CONTACT_SCOPES, guardMessengerPeerCall } from './keys.js';

type Rec = Record<string, unknown>;

/** A link the contact opened with its key, and a link this server dialed to the contact (its inbound scopes and mcp:room). */
const CONTACT_LINKS = [
  [...CONTACT_SCOPES],
  [...DEFAULT_PEER_LINK_SETTINGS.inboundScopes, 'mcp:room'],
  ['mcp:sessions.list', 'mcp:sessions.search', 'mcp:message.paste', 'mcp:message.submit', 'mcp:room'],
];

function setup() {
  const delivered: Rec[] = [];
  const service = createMcpToolService({
    listSessions: () => [{ sessionKey: 'k-w', sessionId: 's-w', alias: 'worker', bindingLifecycle: 'live' }],
    deliverMessage: (delivery: Rec) => { delivered.push(delivery); return { ok: true, status: 'delivered' }; },
  } as never) as { callTool: (request: unknown) => Promise<Rec> };
  const call = async (linkScopes: string[], tool: string, args: Rec): Promise<Rec> => {
    const actor = { type: 'mcp-peer', peer: 'bob', scopes: linkScopes, linkScopes };
    return guardMessengerPeerCall({ tool, args, actor }, () => 'all') ?? service.callTool({ name: tool, arguments: args, actor });
  };
  return { delivered, call };
}

test('SEC-MCP-006 AC-2: a contact link sends no terminal.input, whatever the key and the scopes of the link', async () => {
  const { delivered, call } = setup();
  for (const link of CONTACT_LINKS) {
    for (const args of [{ keys: ['down'] }, { keys: ['a'] }, { keys: ['ctrl+c'] }, { keys: ['enter'] }, { command: 'ls' }]) {
      const result = await call(link, 'buildergate.terminal.input', { target: 'worker', ...args });
      assert.equal(result.code, 'INVALID_SCOPE', JSON.stringify(args));
    }
  }
  assert.equal(delivered.length, 0);
});

test('SEC-MCP-006 AC-2: a contact link reaches only the tools on its list', () => {
  const allowed = BUILDERGATE_MCP_TOOL_NAMES.filter((tool) => CONTACT_LINKS.every((scopes) =>
    guardMessengerPeerCall({ tool, args: {}, actor: { type: 'mcp-peer', peer: 'bob', scopes, linkScopes: scopes } }, () => 'all') === null));
  assert.deepEqual([...allowed].sort(), [...CONTACT_LINK_TOOLS].sort());
  assert.deepEqual([...allowed].sort(), [
    'buildergate.message.send', 'buildergate.session.list', 'buildergate.session.search', 'buildergate.system.stats', 'buildergate.usage.get',
  ]);
  // Judged by the link, which the caller cannot narrow.
  const narrowed = { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:message.paste'], linkScopes: [...CONTACT_SCOPES] };
  assert.deepEqual(guardMessengerPeerCall({ tool: 'buildergate.terminal.input', args: {}, actor: narrowed }, () => 'all'), { ok: false, code: 'INVALID_SCOPE' });
});

test('SEC-MCP-006 AC-3: a contact link still lists, searches, pastes, and reaches the room and file calls', async () => {
  const { delivered, call } = setup();
  for (const link of CONTACT_LINKS) {
    assert.equal(((await call(link, 'buildergate.session.list', {})).sessions as unknown[]).length, 1);
    assert.equal((await call(link, 'buildergate.session.search', { query: 'worker' })).allowed, true);
    const pasted = await call(link, 'buildergate.message.send', { target: 'worker', prompt: '안녕', peerSender: { alias: 'lead', sessionKey: 'k-l' } });
    assert.equal(pasted.ok, true, JSON.stringify(pasted));
    for (const tool of ['invite', 'post', 'deliver', 'fileGrant', 'fileChunk']) {
      const actor = { type: 'mcp-peer', peer: 'bob', scopes: ['mcp:room'], linkScopes: link };
      assert.equal(guardMessengerPeerCall({ tool: `buildergate.room.peer.${tool}`, args: { roomId: 'rm_a' }, actor }, () => 'all'), null, tool);
    }
  }
  assert.deepEqual(delivered.map((delivery) => delivery.deliveryMode), CONTACT_LINKS.map(() => 'paste'));
});

test('SEC-MCP-006 AC-4: a linked server that is no contact keeps terminal.input with the submit scope', async () => {
  const { delivered, call } = setup();
  const result = await call(['mcp:sessions.list', 'mcp:message.paste', 'mcp:message.submit'], 'buildergate.terminal.input', { target: 'worker', keys: ['down'] });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(delivered.length, 1);
});
