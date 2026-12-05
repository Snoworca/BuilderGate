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

function service(deliveryReply: Rec = { ok: true, status: 'delivered' }) {
  const delivered: Rec[] = [];
  const sentOverLink: Rec[] = [];
  const peerLinks = {
    nodeName: () => 'master',
    hasPeer: (name: string) => name === 'pc-a',
    sendMessage: async (input: Rec) => { sentOverLink.push(input); return { ok: true, status: 'queued', messageId: 'm-1' }; },
    call: async () => ({ ok: false, code: 'UNKNOWN_TOOL' }),
    list: () => [{ name: 'pc-a', direction: 'outbound', state: 'connected', queued: 0 }],
    messageStatus: () => undefined,
  };
  const mcp = createMcpToolService({
    listSessions: () => SESSIONS,
    deliverMessage: (delivery: Rec) => { delivered.push(delivery); return deliveryReply; },
    peerLinks,
  } as never) as { callTool: (r: unknown) => Promise<Rec>; listTools: () => Rec; getInstructions: () => string };
  const send = (args: Rec) => mcp.callTool({ name: 'buildergate.message.send', arguments: { prompt: 'status?', ...args }, actor: SENDER });
  return { mcp, delivered, sentOverLink, send };
}

const REPLY_ARRIVES_LATER_IN_OWN_TERMINAL = /\breply arrives later as input in your (own )?terminal\b/i;
const TAGGED_FROM = /\[from: …\]/;
const END_TURN_AND_WAIT = /\bend your turn and wait\b/i;
const DO_NOT_LOOK_FOR_IT = /buildergate\.terminal\.read/;
const ANSWER_WITH_SUBMIT = /\banswer\b[^.]*\bdeliveryMode:? "?submit\b/i;
const WAITS_UNSUBMITTED = /\bwaits unsubmitted in the receiver's input\b[^.]*\bonly after it is entered\b/i;
const THREE_POINTS = [REPLY_ARRIVES_LATER_IN_OWN_TERMINAL, TAGGED_FROM, END_TURN_AND_WAIT, ANSWER_WITH_SUBMIT];

/** Every string the caller can read in a result, joined. */
function readableText(result: Rec): string {
  return Object.values(result).filter((value) => typeof value === 'string').join(' \n ');
}

function saysTheAnswerComesLaterAsTerminalInputAndToWait(text: string): boolean {
  return /\b(reply|replies|answer)\b/i.test(text)
    && /\bterminal\b/i.test(text)
    && /\bwait/i.test(text);
}

test('FR-MCP-011 AC-9 (#355): a delivered message.send result tells the caller the reply comes later as input in its own terminal and to wait for it', async () => {
  const { mcp, delivered } = service();
  const answer = await mcp.callTool({ name: 'buildergate.message.send', arguments: { sessionKey: 'R', prompt: 'status?' }, actor: SENDER });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(delivered.length, 1);
  const text = readableText(answer);
  console.log('message.send result keys:', Object.keys(answer).join(', '), '| readable text:', JSON.stringify(text));
  assert.ok(saysTheAnswerComesLaterAsTerminalInputAndToWait(text),
    `the result gives the caller no sentence about the reply arriving later in its terminal or about waiting: ${JSON.stringify(answer)}`);
});

test('FR-MCP-011 AC-9 (#355): the message.send tool description says the reply comes later as input in the sender\'s terminal and to wait for it', () => {
  const { mcp } = service();
  const tool = (mcp.listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.message.send');
  assert.ok(tool, 'buildergate.message.send is listed');
  const description = String(tool.description ?? '');
  console.log('message.send description:', JSON.stringify(description));
  assert.ok(saysTheAnswerComesLaterAsTerminalInputAndToWait(description),
    'the description does not tell the sender that the reply arrives later in its terminal or that it should wait');
});

test('FR-MCP-011 AC-9: a submit delivery adds one string next with the three points beside the unchanged fields', async () => {
  const { send, delivered } = service();
  const answer = await send({ sessionKey: 'R', deliveryMode: 'submit' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(delivered[0]!.deliveryMode, 'submit');
  assert.deepEqual(Object.keys(answer).sort(), ['assignmentId', 'auditId', 'next', 'ok', 'status']);
  assert.match(String(answer.assignmentId), /^assignment_/);
  assert.equal(typeof answer.auditId, 'string');
  assert.equal(answer.status, 'delivered');
  assert.equal(typeof answer.next, 'string');
  for (const point of [...THREE_POINTS, DO_NOT_LOOK_FOR_IT]) assert.match(answer.next, point);
  assert.doesNotMatch(answer.next, WAITS_UNSUBMITTED, 'a submitted message does not wait in the input');
});

test('FR-MCP-011 AC-9: a paste delivery (the default) first says the message waits unsubmitted, then the same three points', async () => {
  const { send, delivered } = service();
  const answer = await send({ sessionKey: 'R' });
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(delivered[0]!.deliveryMode, 'paste', 'the default delivery mode stays paste');
  assert.equal(delivered[0]!.prompt, '[from: sender · sessionKey S · sessionId s-s] status?', 'the sender tag format is unchanged');
  assert.deepEqual(Object.keys(answer).sort(), ['assignmentId', 'auditId', 'next', 'ok', 'status']);
  assert.equal(answer.status, 'delivered');
  assert.equal(typeof answer.next, 'string');
  assert.match(answer.next, WAITS_UNSUBMITTED);
  assert.match(answer.next, /deliveryMode:? "?submit"?[^.]*\bnow\b/i);
  for (const point of [...THREE_POINTS, DO_NOT_LOOK_FOR_IT]) assert.match(answer.next, point);
  assert.ok(answer.next.search(WAITS_UNSUBMITTED) < answer.next.search(REPLY_ARRIVES_LATER_IN_OWN_TERMINAL), 'the unsubmitted clause comes first');
});

test('FR-MCP-011 AC-9: a failed delivery (ok false) carries no next', async () => {
  for (const deliveryMode of ['paste', 'submit']) {
    const { send } = service({ ok: false, code: 'TARGET_NOT_LIVE', status: 'failed' });
    const answer = await send({ sessionKey: 'R', deliveryMode });
    assert.equal(answer.ok, false, JSON.stringify(answer));
    assert.equal(answer.code, 'TARGET_NOT_LIVE');
    assert.equal('next' in answer, false, deliveryMode);
  }
  const { send } = service();
  const refused = await send({ sessionKey: 'R', prompt: ' ' });
  assert.equal(refused.ok, false);
  assert.equal('next' in refused, false, 'a refused call carries no next');
});

test('FR-MCP-011 AC-9: a message to a session of a linked server gets the same next sentence as a local one', async () => {
  for (const deliveryMode of [undefined, 'submit']) {
    const mode = deliveryMode ? { deliveryMode } : {};
    const { send, sentOverLink } = service();
    const local = await send({ sessionKey: 'R', ...mode });
    const linked = await send({ target: 'pc-a/k-x', ...mode });
    assert.equal(sentOverLink.length, 1);
    assert.equal(linked.ok, true, JSON.stringify(linked));
    assert.equal(linked.status, 'queued');
    assert.equal(typeof local.next, 'string');
    assert.equal(linked.next, local.next, String(deliveryMode ?? 'default'));
  }
});

test('FR-MCP-011 AC-9: the message.send description states the three points', () => {
  const { mcp } = service();
  const tool = (mcp.listTools().tools as Rec[]).find((entry) => entry.name === 'buildergate.message.send');
  const description = String(tool?.description ?? '');
  for (const point of [...THREE_POINTS, DO_NOT_LOOK_FOR_IT]) assert.match(description, point);
});

test('FR-MCP-011 AC-9: the server instructions tell the sender to end its turn and the receiver to answer with deliveryMode submit', () => {
  const instructions = service().mcp.getInstructions();
  assert.match(instructions, /answer with buildergate\.message\.send to that sessionKey with deliveryMode submit\b/);
  assert.match(instructions, /After buildergate\.message\.send, end your turn\b/);
  assert.match(instructions, /\breply arrives later as input in your terminal\b/);
  assert.match(instructions, /\bwait\b/);
});

// @req FR-MCP-011 AC-9
test('FR-MCP-011 AC-9: a delivered message to a session of a linked server carries next once, at the top level only', async () => {
  for (const deliveryMode of [undefined, 'submit']) {
    const mode = deliveryMode ? { deliveryMode } : {};
    const label = String(deliveryMode ?? 'default');
    const receiverDelivered: Rec[] = [];
    const receiver = createMcpToolService({
      listSessions: () => [{ sessionKey: 'k-x', sessionId: 's-x', alias: 'remote', workspaceId: 'ws-9', bindingLifecycle: 'live' }],
      deliverMessage: (delivery: Rec) => { receiverDelivered.push(delivery); return { ok: true, status: 'delivered' }; },
    } as never) as { callTool: (r: unknown) => Promise<Rec> };
    const peerLinks = {
      nodeName: () => 'master',
      hasPeer: (name: string) => name === 'pc-a',
      // What the receiving end of a link does with a queued frame (peerLinkManager): run the tool as an mcp-peer actor.
      sendMessage: async (input: Rec) => {
        const scopes = input.scopes as string[];
        const result = await receiver.callTool({
          name: input.tool,
          arguments: input.args,
          actor: { type: 'mcp-peer', peer: 'master', scopes, linkScopes: scopes },
        });
        return { ok: true, status: 'delivered', messageId: 'm-1', peer: input.peer, seq: 1, result };
      },
      call: async () => ({ ok: false, code: 'UNKNOWN_TOOL' }),
      list: () => [{ name: 'pc-a', direction: 'outbound', state: 'connected', queued: 0 }],
      messageStatus: () => undefined,
    };
    const sender = createMcpToolService({
      listSessions: () => SESSIONS,
      deliverMessage: () => ({ ok: true, status: 'delivered' }),
      peerLinks,
    } as never) as { callTool: (r: unknown) => Promise<Rec> };
    const send = (args: Rec) => sender.callTool({ name: 'buildergate.message.send', arguments: { prompt: 'status?', ...args }, actor: SENDER });

    const local = await send({ sessionKey: 'R', ...mode });
    const answer = await send({ target: 'pc-a/k-x', ...mode });
    console.log(label, 'linked result keys:', Object.keys(answer).sort().join(', '), '| result keys:', Object.keys(answer.result ?? {}).sort().join(', '));
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.status, 'delivered', label);
    assert.equal(receiverDelivered.length, 1, `the receiving server delivered the message (${label})`);
    assert.equal(receiverDelivered[0]!.deliveryMode, deliveryMode ?? 'paste', label);
    assert.equal(answer.result.ok, true, JSON.stringify(answer.result));
    assert.equal(typeof answer.next, 'string', label);
    assert.equal(answer.next, local.next, label);
    assert.equal('next' in answer.result, false, `the receiving server's own result repeats next (${label}): ${JSON.stringify(Object.keys(answer.result))}`);
  }
});
