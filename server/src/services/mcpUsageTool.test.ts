// FR-MCP-032: buildergate.usage.get -- every agent account's 5-hour and weekly usage, read again on
// call, one item per server and merged over the linked servers like buildergate.system.stats.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpToolService } from './McpToolService.js';
import { UsageLimitsService } from './usage/UsageLimitsService.js';
import type { UsageReading } from './usage/usageModel.js';

type Rec = Record<string, unknown>;
const TOOL = 'buildergate.usage.get';
const LOCAL = { hostname: 'DESKTOP-LCF0D3R', refreshed: true, lastRefreshAt: '2026-12-06T02:40:11.204Z', accounts: [] };
const REMOTE = { hostname: 'beom-5700g', refreshed: true, lastRefreshAt: '2026-12-06T02:40:12.000Z', accounts: [] };

function setup(options: { usage?: false | ((input: Rec) => Promise<unknown>); peers?: Record<string, 'connected' | 'disconnected'> } = {}) {
  const peers = options.peers ?? {};
  const asked: Rec[] = [];
  const peerCalls: Rec[] = [];
  const peerLinks = {
    nodeName: () => 'master',
    hasPeer: (name: string) => name in peers,
    sendMessage: async () => ({ ok: true }),
    call: async (input: { peer: string; tool: string; arguments: Rec }) => {
      peerCalls.push(input.arguments);
      return input.tool === TOOL ? { ok: true, servers: [{ ...REMOTE }] } : { ok: false, code: 'UNKNOWN_TOOL' };
    },
    list: () => Object.entries(peers).map(([name, state]) => ({ name, direction: 'outbound', state, queued: 0 })),
    messageStatus: () => undefined,
  };
  const snapshot = options.usage || (async (input: Rec) => { asked.push(input); return { ...LOCAL }; });
  const service = createMcpToolService({
    ...(options.usage === false ? {} : { usage: { snapshot } }),
    peerLinks,
  } as never) as { callTool: (r: unknown) => Promise<Rec>; listTools: () => Rec };
  const call = (args: Rec, scopes = ['mcp:sessions.list']) => service.callTool({ name: TOOL, arguments: args, actor: { type: 'mcp', sessionKey: 'k', scopes } })
    .then((result) => (result.structuredContent ?? result) as Rec);
  return { service, call, asked, peerCalls };
}

test('FR-MCP-032 AC-1: the tool is listed, takes a server argument and its own arguments', () => {
  const { service } = setup();
  const tool = (service.listTools().tools as Rec[]).find((entry) => entry.name === TOOL);
  assert.ok(tool, 'listed');
  const properties = (tool.inputSchema as Rec).properties as Rec;
  for (const key of ['server', 'refresh', 'agent', 'includeLoggedOut']) assert.ok(properties[key], key);
  assert.match(String(tool.description), /usage/i);
});

test('FR-MCP-032 AC-1: this server answers one item in servers; it needs mcp:sessions.list', async () => {
  const { call } = setup();
  const result = await call({});
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual((result.servers as Rec[]).map((item) => [item.server, item.hostname]), [['master', 'DESKTOP-LCF0D3R']]);
  assert.equal((await setup().call({}, ['mcp:message.paste'])).code, 'INVALID_SCOPE');
});

test('FR-MCP-032 AC-2 AC-3: refresh is true unless false is given', async () => {
  const { call, asked } = setup();
  await call({});
  await call({ refresh: false });
  await call({ refresh: true });
  assert.deepEqual(asked.map((input) => input.refresh), [true, false, true]);
});

test('FR-MCP-032 AC-4 AC-5: agent and includeLoggedOut reach the snapshot; a bad value is refused', async () => {
  const { call, asked } = setup();
  await call({ agent: 'codex', includeLoggedOut: true });
  await call({});
  assert.deepEqual(asked.map((input) => [input.agent, input.includeLoggedOut]), [['codex', true], [undefined, false]]);
  const before = asked.length;
  assert.equal((await call({ agent: 'gemini' })).code, 'VALIDATION_ERROR');
  assert.equal((await call({ refresh: 'yes' })).code, 'VALIDATION_ERROR');
  assert.equal(asked.length, before, 'not read on a bad argument');
});

test('FR-MCP-032 AC-7: without a server argument every connected server answers per server; the others are unreachable', async () => {
  const { call, peerCalls } = setup({ peers: { 'beom-5700g': 'connected', 'gpu-vm': 'disconnected' } });
  const result = await call({ agent: 'claude' });
  assert.deepEqual((result.servers as Rec[]).map((item) => [item.server, item.hostname]), [
    ['master', 'DESKTOP-LCF0D3R'],
    ['beom-5700g', 'beom-5700g'],
  ]);
  assert.deepEqual((result.unreachable as Rec[]).map((entry) => [entry.server, entry.code]), [['gpu-vm', 'PEER_DISCONNECTED']]);
  assert.equal(peerCalls[0]?.agent, 'claude', 'the arguments go to the linked server too');
  const one = await call({ server: 'beom-5700g' });
  assert.deepEqual((one.servers as Rec[]).map((item) => item.server), ['beom-5700g']);
});

test('FR-MCP-032 AC-8: USAGE_UNAVAILABLE without the service, USAGE_REFRESH_FAILED when reading again throws', async () => {
  assert.equal((await setup({ usage: false }).call({})).code, 'USAGE_UNAVAILABLE');
  const failing = setup({ usage: async () => { throw new Error('EACCES usage-limits.json'); } });
  const result = await failing.call({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'USAGE_REFRESH_FAILED');
});

test('FR-MCP-032 AC-6: over the real usage service the answer has the full email but no folder, channel setting or secret', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-usage-mcp-'));
  const now = Date.parse('2026-12-06T02:40:11.204Z');
  const reading: UsageReading = {
    agent: 'claude', accountKey: '3f9a1c0d2b7e8a41', email: 'someone@example.com', plan: 'max', source: 'windows', observedAt: now - 13_000,
    windows: { fiveHour: { usedPercent: 62, resetsAt: now + 8_389_000 } },
  };
  const usage = new UsageLimitsService({
    dataPath: path.join(dir, 'usage-limits.json'),
    now: () => now,
    machine: 'DESKTOP-LCF0D3R',
    cipher: { encrypt: (v) => `enc:${Buffer.from(v).toString('base64')}`, decrypt: (v) => Buffer.from(v.slice(4), 'base64').toString() },
    readReadings: async () => [reading],
    setClaudeCollection: async (on) => [{ configDir: 'C:/Users/secretuser/.claude', source: 'windows', installed: on, drifted: false }],
    claudeCollectionStatus: async () => [{ configDir: 'C:/Users/secretuser/.claude', source: 'windows', installed: true, drifted: false }],
    sendGoogleChat: async () => ({ ok: true, status: 200 }),
    sendTelegram: async () => ({ ok: true, status: 200 }),
    startTimer: false,
  });
  try {
    await usage.initialize();
    await usage.updateSettings({
      claudeCollection: true,
      alerts: { googleChat: { enabled: true, webhookUrl: 'https://chat.googleapis.com/v1/spaces/AAA/messages?key=K&token=TOKENQk3d' }, telegram: { enabled: true, botToken: '123456:BOT-SECRET-wxyz', chatId: '-100' } },
    });
    const { call } = setup({ usage: (input) => usage.agentSnapshot(input as never) });
    const result = await call({});
    assert.equal(result.ok, true, JSON.stringify(result));
    const account = ((result.servers as Rec[])[0]!.accounts as Rec[])[0]!;
    assert.equal(account.label, 'Max · someone@example.com');
    assert.equal(account.email, 'someone@example.com');
    const text = JSON.stringify(result);
    for (const forbidden of ['secretuser', 'configDir', 'webhook', 'Qk3d', 'botToken', 'BOT-SECRET', 'wxyz', 'chatId', 'settings', 'claudeCollection']) {
      assert.equal(text.includes(forbidden), false, forbidden);
    }
  } finally {
    usage.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});
