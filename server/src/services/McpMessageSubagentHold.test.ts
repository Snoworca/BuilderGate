// @req FR-MCP-034 AC-3: a message held for a subagent view tells the sender it is held.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpToolService } from './McpToolService.js';

type Rec = Record<string, any>;

const SESSIONS = [
  { sessionKey: 'S', sessionId: 's-s', alias: 'sender', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'T', sessionId: 's-t', alias: 'target', workspaceId: 'ws-1', bindingLifecycle: 'live' },
];

function serviceAnswering(answer: Rec) {
  return createMcpToolService({
    listSessions: () => SESSIONS,
    deliverMessage: () => answer,
  }) as { callTool: (r: unknown) => Promise<Rec> };
}

const send = (service: { callTool: (r: unknown) => Promise<Rec> }) => service.callTool({
  name: 'buildergate.message.send',
  arguments: { sessionKey: 'T', prompt: 'hello', deliveryMode: 'submit' },
  actor: { type: 'mcp', sessionKey: 'S', scopes: ['mcp:message.paste', 'mcp:message.submit', 'mcp:sessions.list'] },
});

test('FR-MCP-034 AC-3: a held delivery answers ok with status held, its code and a next text saying it waits', async () => {
  const result = await send(serviceAnswering({ ok: true, accepted: true, status: 'held', code: 'TARGET_SUBAGENT_VIEW' }));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'held');
  assert.equal(result.code, 'TARGET_SUBAGENT_VIEW');
  assert.match(String(result.next), /held/i);
  assert.match(String(result.next), /main conversation/i);
});

test('FR-MCP-034 AC-5: a delivered message keeps its answer: no code, the usual next text', async () => {
  const result = await send(serviceAnswering({ ok: true, accepted: true, status: 'delivered' }));
  assert.equal(result.ok, true);
  assert.equal(result.status, 'delivered');
  assert.equal(result.code, undefined);
  assert.doesNotMatch(String(result.next), /held/i);
});
