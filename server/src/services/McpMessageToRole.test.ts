// FR-MCP-031: buildergate.message.send with to: "lead" or "coordinator" finds the session in the role registry.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpToolService } from './McpToolService.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import { openMemoryDatabase } from './memory/memoryDatabase.js';
import type { SqliteDatabase } from '../utils/nodeSqlite.js';
import { RoleRegistry, type RoleTab } from './roles/RoleRegistry.js';
import { createRoleRecipientFinder } from './roles/roleRecipient.js';

type Rec = Record<string, any>;

// L, C1, C3 and S in ws-1 "One"; C2 in ws-2 "Two"; X in ws-3 "Dup"; Y in ws-4 "Dup".
const SESSIONS = [
  { sessionKey: 'L', sessionId: 's-l', alias: 'lead-agent', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'C1', sessionId: 's-c1', alias: 'coord-one', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'C3', sessionId: 's-c3', alias: 'coord-three', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'S', sessionId: 's-s', alias: 'sender', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'C2', sessionId: 's-c2', alias: 'coord-two', workspaceId: 'ws-2', bindingLifecycle: 'live' },
  { sessionKey: 'X', sessionId: 's-x', alias: 'x', workspaceId: 'ws-3', bindingLifecycle: 'live' },
  { sessionKey: 'Y', sessionId: 's-y', alias: 'y', workspaceId: 'ws-4', bindingLifecycle: 'live' },
];
const WORKSPACES = [{ id: 'ws-1', name: 'One' }, { id: 'ws-2', name: 'Two' }, { id: 'ws-3', name: 'Dup' }, { id: 'ws-4', name: 'Dup' }];
const PASTE_ONLY = ['mcp:message.paste', 'mcp:message.submit', 'mcp:sessions.list'];

async function withSend(body: (h: {
  send: (args: Rec, actor?: Rec) => Promise<Rec>;
  delivered: Rec[];
  roles: RoleRegistry;
  listTools: () => Rec[];
  instructions: () => string;
  /** The recipients whose message the session board was asked to store. */
  stored: string[];
}) => Promise<void>, options: { registry?: boolean; peerLinks?: Rec; supervisorOf?: (sessionKey: string) => string | null } = {}) {
  const opened = await openMemoryDatabase(':memory:');
  const db = (opened as { db: SqliteDatabase }).db;
  const tabOf = (key: string): RoleTab | undefined => {
    const session = SESSIONS.find((entry) => entry.sessionKey === key);
    if (!session) return undefined;
    return { alias: session.alias, workspaceId: session.workspaceId, workspaceName: WORKSPACES.find((ws) => ws.id === session.workspaceId)!.name, currentSessionId: session.sessionId };
  };
  const roles = new RoleRegistry({ db, now: () => new Date(), tabOf, publish: () => undefined });
  const delivered: Rec[] = [];
  const stored: string[] = [];
  const service = createMcpToolService({
    listSessions: () => SESSIONS,
    deliverMessage: (delivery: Rec) => { delivered.push(delivery); return { ok: true, status: 'delivered' }; },
    sessionBoard: () => ({ takeMessage: ({ recipient }: Rec) => { stored.push(recipient); return undefined; } }) as never,
    ...(options.peerLinks ? { peerLinks: options.peerLinks as never } : {}),
    ...(options.registry === false ? {} : { findRoleRecipient: createRoleRecipientFinder({ roles, tabOf, workspaces: () => WORKSPACES, supervisorOf: options.supervisorOf ?? (() => null) }) }),
  }) as { callTool: (r: unknown) => Promise<Rec>; listTools: () => Rec; getInstructions: () => string };
  try {
    await body({
      send: (args, actor = { type: 'mcp', sessionKey: 'S', scopes: PASTE_ONLY }) => service.callTool({ name: 'buildergate.message.send', arguments: args, actor }),
      delivered,
      stored,
      roles,
      listTools: () => service.listTools().tools as Rec[],
      instructions: () => service.getInstructions(),
    });
  } finally {
    db.close();
  }
}

test('FR-MCP-031 AC-1/AC-8: to lead delivers to the lead like a sessionKey send, without the roles scope', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.setByUser('L', 'lead');
    const answer = await send({ to: 'lead', prompt: 'status?' });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.deepEqual(answer.recipient, { sessionKey: 'L', alias: 'lead-agent' });
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].sessionKey, 'L');
    assert.equal(delivered[0].prompt, '[from: sender · sessionKey S · sessionId s-s] status?');
    assert.equal(delivered[0].deliveryMode, 'paste');
    const byKey = await send({ sessionKey: 'L', prompt: 'status?' });
    assert.equal(byKey.ok, true);
    assert.equal(delivered[1].prompt, delivered[0].prompt);
    assert.equal(delivered[1].source, delivered[0].source);
  });
});

test('FR-MCP-031 AC-2: to coordinator goes to the coordinator of the sender\'s workspace only', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.register('L', { sessionKey: 'C1' });
    roles.register('L', { sessionKey: 'C2' });
    assert.equal((await send({ to: 'coordinator', prompt: 'hi' })).ok, true);
    assert.deepEqual(delivered.map((entry) => entry.sessionKey), ['C1']);
    assert.equal((await send({ to: 'coordinator', prompt: 'hi' }, { type: 'mcp', sessionKey: 'C2', scopes: PASTE_ONLY })).ok, true);
    assert.deepEqual(delivered.map((entry) => entry.sessionKey), ['C1', 'C2']);
  });
});

test('FR-MCP-031 AC-3: workspace by id or exact name; unknown is TARGET_NOT_FOUND, a shared name AMBIGUOUS_TARGET', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.register('L', { sessionKey: 'C2' });
    assert.deepEqual((await send({ to: 'coordinator', workspace: 'ws-2', prompt: 'a' })).recipient, { sessionKey: 'C2', alias: 'coord-two' });
    assert.equal((await send({ to: 'coordinator', workspace: 'Two', prompt: 'b' })).ok, true);
    assert.deepEqual(delivered.map((entry) => entry.sessionKey), ['C2', 'C2']);
    const missing = await send({ to: 'coordinator', workspace: 'Nowhere', prompt: 'c' });
    assert.equal(missing.code, 'TARGET_NOT_FOUND');
    const ambiguous = await send({ to: 'coordinator', workspace: 'Dup', prompt: 'd' });
    assert.equal(ambiguous.code, 'AMBIGUOUS_TARGET');
    assert.deepEqual(ambiguous.candidates, [{ id: 'ws-3', name: 'Dup' }, { id: 'ws-4', name: 'Dup' }]);
    assert.equal(delivered.length, 2);
  });
});

test('FR-MCP-031 AC-4: an empty role is ROLE_NOT_ASSIGNED and nothing is sent', async () => {
  await withSend(async ({ send, delivered }) => {
    const lead = await send({ to: 'lead', prompt: 'x' });
    assert.equal(lead.code, 'ROLE_NOT_ASSIGNED');
    assert.equal(lead.role, 'lead');
    const coordinator = await send({ to: 'coordinator', workspace: 'Two', prompt: 'x' });
    assert.equal(coordinator.code, 'ROLE_NOT_ASSIGNED');
    assert.equal(coordinator.role, 'coordinator');
    assert.deepEqual(coordinator.workspace, { id: 'ws-2', name: 'Two' });
    assert.deepEqual(delivered, []);
  });
});

test('FR-MCP-031 AC-5: a fixed-key caller uses the workspace of the sender it names, and must name one', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.register('L', { sessionKey: 'C1' });
    const fixed = { type: 'mcp-fixed-access-key', scopes: getFixedMcpAccessKeyScopes() };
    assert.equal((await send({ to: 'coordinator', fromSessionKey: 'S', prompt: 'x' }, fixed)).ok, true);
    assert.deepEqual(delivered.map((entry) => entry.sessionKey), ['C1']);
    assert.equal((await send({ to: 'coordinator', prompt: 'x' }, fixed)).code, 'SENDER_REQUIRED');
    assert.equal(delivered.length, 1);
  });
});

test('FR-MCP-031 AC-6/AC-7: to with a selector, a server or a stray workspace is VALIDATION_ERROR', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.setByUser('L', 'lead');
    for (const args of [
      { to: 'lead', sessionKey: 'L' }, { to: 'lead', target: 'L' }, { to: 'lead', alias: 'lead-agent' }, { to: 'lead', sessionId: 's-l' },
      { workspace: 'One' }, { to: 'lead', workspace: 'One' }, { to: 'boss' }, { to: 'lead', server: 'away' }, { to: 'lead', target: 'away/L' },
    ]) {
      const answer = await send({ ...args, prompt: 'x' });
      assert.equal(answer.code, 'VALIDATION_ERROR', JSON.stringify(args));
    }
    assert.deepEqual(delivered, []);
  });
});

test('FR-MCP-031 AC-9: the schema and the instructions name to and workspace', async () => {
  await withSend(async ({ listTools, instructions }) => {
    const schema = listTools().find((tool) => tool.name === 'buildergate.message.send')!.inputSchema;
    assert.deepEqual(schema.properties.to.enum, ['lead', 'coordinator']);
    assert.match(schema.properties.to.description, /lead/);
    assert.equal(schema.properties.workspace.type, 'string');
    assert.match(schema.properties.workspace.description, /coordinator/);
    assert.match(instructions(), /to: "lead"/);
  });
});

test('FR-MCP-031 AC-9: the schema and the instructions say what happens when a workspace has several coordinators', async () => {
  await withSend(async ({ listTools, instructions }) => {
    const { to, workspace } = listTools().find((tool) => tool.name === 'buildergate.message.send')!.inputSchema.properties;
    assert.match(to.description, /a coordinator of your workspace/);
    assert.match(to.description, /several.*AMBIGUOUS_TARGET.*candidates/);
    assert.doesNotMatch(`${to.description} ${workspace.description} ${instructions()}`, /the coordinator of your workspace|your workspace's coordinator|whose coordinator/);
  });
});

test('FR-MCP-031 AC-10: among several coordinators only the one that supervises the sender receives the message', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.register('L', { sessionKey: 'C1' });
    roles.register('L', { sessionKey: 'C3' });
    const answer = await send({ to: 'coordinator', prompt: 'done' });
    assert.equal(`${answer.ok} ${answer.recipient?.sessionKey} ${answer.recipient?.alias}`, 'true C3 coord-three');
    assert.equal(delivered.map((entry) => entry.sessionKey).join(), 'C3');
  }, { supervisorOf: (sessionKey) => (sessionKey === 'S' ? 'C3' : null) });
});

test('FR-MCP-031 AC-11: several coordinators and none the supervisor: nothing is typed or stored, and the candidates come back in registration order', async () => {
  // C2 supervises the sender, but coordinates another workspace.
  await withSend(async ({ send, delivered, stored, roles }) => {
    roles.register('L', { sessionKey: 'C3' });
    roles.register('L', { sessionKey: 'C1' });
    roles.register('L', { sessionKey: 'C2' });
    for (const workspace of [undefined, 'One']) {
      const answer = await send({ to: 'coordinator', prompt: 'done', ...(workspace ? { workspace } : {}) });
      assert.equal(`${answer.ok} ${answer.code} ${answer.role}`, 'false AMBIGUOUS_TARGET coordinator');
      assert.equal(JSON.stringify(answer.workspace), JSON.stringify({ id: 'ws-1', name: 'One' }));
      assert.equal(JSON.stringify(answer.candidates), JSON.stringify([{ sessionKey: 'C3', alias: 'coord-three' }, { sessionKey: 'C1', alias: 'coord-one' }]));
      assert.match(answer.next, /alias or sessionKey/);
    }
    assert.equal(`${delivered.length} ${stored.length}`, '0 0');
    assert.equal((await send({ sessionKey: 'C1', prompt: 'done' })).ok, true);
    assert.equal(stored.join(), 'C1', 'the same message to a named coordinator is offered to the board');
  }, { supervisorOf: () => 'C2' });
});

test('CON-MEM-001 AC-6: without the role registry, to answers MEMORY_STORE_UNAVAILABLE', async () => {
  await withSend(async ({ send, delivered }) => {
    assert.equal((await send({ to: 'lead', prompt: 'x' }, { type: 'mcp', sessionKey: 'S', scopes: getDefaultMcpSessionScopes() })).code, 'MEMORY_STORE_UNAVAILABLE');
    assert.deepEqual(delivered, []);
  }, { registry: false });
});

const PEER_LINKS = {
  nodeName: () => 'home',
  hasPeer: (name: string) => name === 'away',
  list: () => [{ name: 'away', state: 'connected' }],
  call: async () => ({ ok: true, remote: true }),
  sendMessage: async () => ({ ok: true, remote: true }),
  messageStatus: () => undefined,
};

test('FR-MCP-031 AC-7 (review L-1): with a linked server, to with another server is VALIDATION_ERROR naming to', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.setByUser('L', 'lead');
    const answer = await send({ to: 'lead', server: 'away', prompt: 'x' });
    assert.equal(answer.code, 'VALIDATION_ERROR');
    assert.ok('to' in (answer.fieldErrors ?? {}) || 'server' in (answer.fieldErrors ?? {}), JSON.stringify(answer));
    assert.doesNotMatch(JSON.stringify(answer), /required with server/);
    assert.deepEqual(delivered, []);
    // The server's own name is this server: the role is found here.
    assert.equal((await send({ to: 'lead', server: 'home', prompt: 'y' })).ok, true);
  }, { peerLinks: PEER_LINKS });
});

test('FR-MCP-031 AC-7 (review L-2): a message relayed from a linked server cannot use to', async () => {
  await withSend(async ({ send, delivered, roles }) => {
    roles.setByUser('L', 'lead');
    const relayed = { type: 'mcp-peer', peer: 'away', scopes: PASTE_ONLY };
    const answer = await send({ to: 'lead', prompt: 'x', peerSender: { sessionKey: 'far', alias: 'far' } }, relayed);
    assert.equal(answer.ok, false);
    assert.equal(answer.code, 'VALIDATION_ERROR');
    assert.deepEqual(delivered, []);
  }, { peerLinks: PEER_LINKS });
});
