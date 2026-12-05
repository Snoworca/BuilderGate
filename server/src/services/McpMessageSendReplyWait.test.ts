// #355: an agent that sends a message to another session must learn, from what the tool gives back,
// that the answer arrives later as input in its own terminal and that it should wait for it.
// @req FR-MCP-011
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpToolService } from './McpToolService.js';

type Rec = Record<string, any>;

const SESSIONS = [
  { sessionKey: 'S', sessionId: 's-s', alias: 'sender', workspaceId: 'ws-1', bindingLifecycle: 'live' },
  { sessionKey: 'R', sessionId: 's-r', alias: 'receiver', workspaceId: 'ws-1', bindingLifecycle: 'live' },
];
const SENDER = { type: 'mcp', sessionKey: 'S', scopes: ['mcp:message.paste', 'mcp:message.submit', 'mcp:sessions.list'] };

function service() {
  const delivered: Rec[] = [];
  const mcp = createMcpToolService({
    listSessions: () => SESSIONS,
    deliverMessage: (delivery: Rec) => { delivered.push(delivery); return { ok: true, status: 'delivered' }; },
  }) as { callTool: (r: unknown) => Promise<Rec>; listTools: () => Rec };
  return { mcp, delivered };
}

/** Every string the caller can read in a result, joined. */
function readableText(result: Rec): string {
  return Object.values(result).filter((value) => typeof value === 'string').join(' \n ');
}

function saysTheAnswerComesLaterAsTerminalInputAndToWait(text: string): boolean {
  return /\b(reply|replies|answer)\b/i.test(text)
    && /\bterminal\b/i.test(text)
    && /\bwait/i.test(text);
}

test('FR-MCP-011 #355: a delivered message.send result tells the caller the reply comes later as input in its own terminal and to wait for it', { skip: 'reproduction of #355, red until the #355 wave of run 2026-12-05.BuilderGate.decision-followup removes this mark' }, async () => {
  const { mcp, delivered } = service();
  const answer = await mcp.callTool({ name: 'buildergate.message.send', arguments: { sessionKey: 'R', prompt: 'status?' }, actor: SENDER });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(delivered.length, 1);
  const text = readableText(answer);
  console.log('message.send result keys:', Object.keys(answer).join(', '), '| readable text:', JSON.stringify(text));
  assert.ok(saysTheAnswerComesLaterAsTerminalInputAndToWait(text),
    `the result gives the caller no sentence about the reply arriving later in its terminal or about waiting: ${JSON.stringify(answer)}`);
});

test('FR-MCP-011 #355: the message.send tool description says the reply comes later as input in the sender\'s terminal and to wait for it', { skip: 'reproduction of #355, red until the #355 wave of run 2026-12-05.BuilderGate.decision-followup removes this mark' }, () => {
  const { mcp } = service();
  const tool = (mcp.listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.message.send');
  assert.ok(tool, 'buildergate.message.send is listed');
  const description = String(tool.description ?? '');
  console.log('message.send description:', JSON.stringify(description));
  assert.ok(saysTheAnswerComesLaterAsTerminalInputAndToWait(description),
    'the description does not tell the sender that the reply arrives later in its terminal or that it should wait');
});
