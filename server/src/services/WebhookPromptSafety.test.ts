// SEC-MCP-007: a webhook prompt goes into a terminal as text only, and not into a shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHeldMessages, createSessionLocks, createSubagentAwareDelivery } from './mainConversationDelivery.js';
import { createSessionInputGateway, submitMcpDeliveryInput } from './SessionInputGateway.js';
import { createWebhookInvocationService } from './WebhookInvocationService.js';

type Rec = Record<string, unknown>;

/** The webhook over the real order of messages and the real input gateway, as index.ts puts them together. */
function setup({ target = 'k-w', away = false, bracketed = true }: { target?: string; away?: boolean; bracketed?: boolean } = {}) {
  const writes: string[] = [];
  const opened: Rec[] = [];
  const gateway = createSessionInputGateway({
    writeInput: (write) => { writes.push(String(write.data)); return true; },
    resolveTarget: () => ({ ok: true, binding: { sessionKey: 'k-w', currentSessionId: 's-w' } }),
  });
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'ready' }, exclusive: createSessionLocks(), sessionIdOf: () => 's-w',
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: null }), log: () => undefined }),
    agentIsAway: async () => (away ? 'away' : false),
    deliverNow: async ({ source, prompt, actor, deliveryMode: mode }) => {
      const result = await submitMcpDeliveryInput(gateway, { target: { sessionKey: 'k-w' }, data: prompt, actor, delivery: { mode, submit: mode === 'submit' }, replayPolicy: 'reject' }, source);
      return { ok: result.accepted, accepted: result.accepted, code: result.code };
    },
  });
  const service = createWebhookInvocationService({
    webhookRecord: { keyId: 'wh_1', fullKey: 'hook-key', targetSessionKey: target, profileId: 'p', mode: 'send-only', scopes: ['mcp:webhook.invoke'] },
    defaultProfile: { id: 'p', enabled: true },
    openAgent: (request) => { opened.push(request as Rec); return { ok: true }; },
    deliverMessage: (request) => deliver(request as Rec),
    bracketedPaste: () => bracketed,
  }) as { invokeWebhook: (request: unknown) => Promise<Rec> };
  const send = (prompt: string) => service.invokeWebhook({ method: 'POST', remoteAddress: '127.0.0.1', headers: { authorization: 'Bearer hook-key' }, prompt });
  return { writes, opened, send };
}

test('SEC-MCP-007 AC-1: a webhook prompt with a control character is refused with the reason and nothing is typed', async () => {
  for (const target of ['k-w', '']) {
    const { writes, opened, send } = setup({ target });
    for (const code of [0x00, 0x03, 0x1b, 0x7f, 0x9b]) {
      const result = await send(`a${String.fromCharCode(code)}b`);
      assert.equal(result.ok, false, code.toString(16));
      assert.equal(result.code, 'VALIDATION_ERROR');
      assert.match(String(result.message), /control character/i);
      assert.ok((result.fieldErrors as Rec).prompt);
      assert.ok(result.auditId);
    }
    assert.equal(writes.length + opened.length, 0);
  }
});

test('SEC-MCP-007 AC-2: a webhook prompt does not go into a terminal with a shell in front, and the answer says why', async () => {
  const { writes, send } = setup({ away: true });
  const result = await send('hello');
  assert.equal(result.ok, false);
  assert.equal(result.code, 'AGENT_NOT_FOREGROUND');
  assert.match(String(result.message), /shell/);
  assert.equal(writes.length, 0);
});

test('SEC-MCP-007 AC-3: a webhook prompt in Korean, with emoji, tabs or several lines arrives as it is, not entered', async () => {
  const { writes, send } = setup();
  assert.equal((await send('한글 👩‍💻\t탭')).ok, true);
  const lines = await send('첫 줄\n둘째 줄 🚀\r\n셋째');
  assert.equal(lines.ok, true, JSON.stringify(lines));
  assert.deepEqual(writes, ['한글 👩‍💻\t탭', '\u001b[200~첫 줄\n둘째 줄 🚀\n셋째\u001b[201~']);
});

test('SEC-MCP-007 AC-3: several webhook lines are refused with the reason where a line break would act as Enter', async () => {
  const { writes, send } = setup({ bracketed: false });
  const result = await send('a\nb');
  assert.equal(result.code, 'INPUT_REJECTED_ENTER_POLICY');
  assert.match(String(result.message), /line/);
  assert.equal(writes.length, 0);
});

test('SEC-MCP-007 AC-2: a webhook to an agent that is known to still run waits for no look; a message between agents is looked at as before', async () => {
  const asked: string[] = [];
  const typed: unknown[] = [];
  let stillRuns = true;
  const deliver = createSubagentAwareDelivery({
    gate: { prepare: async () => 'ready' }, exclusive: createSessionLocks(), sessionIdOf: () => 's-w',
    held: createHeldMessages({ probe: async () => ({ alive: true, screen: null }), log: () => undefined }),
    agentStillRuns: async () => { asked.push('known'); return stillRuns; },
    agentIsAway: async () => { asked.push('look'); return 'away'; },
    deliverNow: async ({ prompt }) => { typed.push(prompt); return { ok: true }; },
  });
  const webhook = { sessionKey: 'k-w', source: 'webhook', prompt: 'hook', deliveryMode: 'paste', actor: { type: 'webhook' } };
  assert.equal((await deliver(webhook)).ok, true);
  assert.deepEqual([asked.splice(0), typed.splice(0)], [['known'], ['hook']]);
  stillRuns = false;
  assert.equal((await deliver(webhook)).code, 'AGENT_NOT_FOREGROUND');
  assert.deepEqual([asked.splice(0), typed], [['known', 'look'], []]);
  stillRuns = true;
  for (const source of ['mcp-message-send', 'mcp-reply-to-leader']) {
    assert.equal((await deliver({ ...webhook, source, actor: { type: 'mcp' } })).code, 'AGENT_NOT_FOREGROUND');
  }
  assert.deepEqual([asked, typed], [['look', 'look'], []]);
});
