// FR-DEC-002 AC-5: the server instructions point agents at buildergate.decision.request and stay within 4,096 characters.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpHandler, createMcpToolService } from './McpToolService.js';
import { getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';

type Rec = Record<string, unknown>;

/** A host with the launch commands people actually register, so the alias suffix is measured, not left out. */
const REALISTIC_ALIASES = {
  claude: ['claude', 'claudep', 'claude-yolo', 'cc', 'ccr'],
  codex: ['codex', 'codexp', 'codex-full-auto', 'cx'],
};
const INSTRUCTIONS_LIMIT = 4096;

const service = () => createMcpToolService({ getAgentAliases: () => REALISTIC_ALIASES }) as { getInstructions: () => string };

async function instructionsOver(method: 'initialize' | 'server/discover'): Promise<string> {
  const handler = createMcpHttpHandler({
    service: service(),
    listenerController: { evaluateRequest: () => ({ ok: true, actor: { type: 'mcp-fixed-access-key', scopes: getFixedMcpAccessKeyScopes() } }) },
  }) as { handleRequest: (request: unknown) => Promise<Rec> };
  const modern = method === 'server/discover';
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientInfo': { name: 't', version: '1' }, 'io.modelcontextprotocol/clientCapabilities': {} };
  const body = modern
    ? { jsonrpc: '2.0', id: 1, method, params: { _meta: meta } }
    : { jsonrpc: '2.0', id: 1, method, params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } } };
  const headers: Record<string, string> = modern
    ? { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method }
    : { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const response = await handler.handleRequest({
    method: 'POST', path: '/mcp', headers,
    credential: { type: 'mcp-capability', token: 'k' },
    body: Buffer.from(JSON.stringify(body), 'utf8'),
    remoteAddress: '127.0.0.1',
  });
  return String(((response.body as Rec).result as Rec).instructions);
}

test('FR-DEC-002 AC-5: initialize and server/discover tell agents in one sentence to use buildergate.decision.request instead of asking in the terminal', async () => {
  for (const method of ['initialize', 'server/discover'] as const) {
    const instructions = await instructionsOver(method);
    const sentences = instructions.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.includes('buildergate.decision.request'));
    assert.equal(sentences.length, 1, method + ': ' + JSON.stringify(sentences));
    assert.match(sentences[0], /instead of asking in the terminal/, method);
  }
});

test('FR-DEC-002 AC-5: the built instructions with a realistic alias suffix are at most 4,096 characters', () => {
  const instructions = service().getInstructions();
  assert.match(instructions, /Agent launch commands registered on this host: claude \(Claude Code\)/, 'the alias suffix is part of the measured text');
  for (const alias of [...REALISTIC_ALIASES.claude, ...REALISTIC_ALIASES.codex]) assert.equal(instructions.includes(alias), true, alias);
  assert.equal(instructions.length <= INSTRUCTIONS_LIMIT, true, 'instructions are ' + instructions.length + ' characters');
});
