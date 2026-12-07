// IR-MCP-006: MCP revision 2026-07-28 (stateless) served next to the 2025-11-25 session protocol.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMcpHttpHandler, createMcpToolService, MCP_SUPPORTED_PROTOCOL_VERSIONS } from './McpToolService.js';
import { getDefaultMcpSessionScopes, getFixedMcpAccessKeyScopes } from './McpSecurityContract.js';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { loadDecisionSkill, type DecisionSkill } from './decision/decisionSkill.js';
import { callMcpDecisionTool } from './McpDecisionTools.js';

type Rec = Record<string, unknown>;

const MODERN = '2026-07-28';

function createHandler(options: { decisionSkill?: DecisionSkill; claimCodes?: Map<string, Rec> } = {}) {
  const service = createMcpToolService({
    listSessions: () => [{ sessionKey: 'k-1', sessionId: 's-1', alias: 'build', bindingLifecycle: 'live' }],
    ...(options.decisionSkill ? { decisionSkill: options.decisionSkill } : {}),
    ...(options.claimCodes ? {
      claimCodes: options.claimCodes,
      resolveClaimSession: (sessionKey: string) => (sessionKey === 'k-1' ? { sessionKey: 'k-1', bindingLifecycle: 'live' } : undefined),
    } : {}),
  } as never);
  const listenerController = {
    evaluateRequest: (request: Rec) => {
      const credential = (request.credential ?? {}) as Rec;
      if (credential.type === 'mcp-claim-bootstrap' && request.allowClaimBootstrap === true) {
        return { ok: true, actor: { type: 'mcp-claim-bootstrap', scopes: ['mcp:session.claim'] } };
      }
      return credential.token === 'good-key'
        ? { ok: true, actor: { type: 'mcp-fixed-access-key', scopes: getFixedMcpAccessKeyScopes() } }
        : { ok: false, code: 'INVALID_TOKEN', auditId: 'audit_x' };
    },
  };
  const handler = createMcpHttpHandler({ service, listenerController }) as { handleRequest: (r: unknown) => Promise<Rec> };
  return handler;
}

function modernBody(method: string, params: Rec = {}, id: unknown = 1, version = MODERN): Rec {
  return {
    jsonrpc: '2.0',
    id,
    method,
    params: {
      ...params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': version,
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
}

function modernHeaders(body: Rec, overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const params = (body.params ?? {}) as Rec;
  const meta = (params._meta ?? {}) as Rec;
  const headers: Record<string, string | undefined> = {
    'content-type': 'application/json',
    'mcp-protocol-version': String(meta['io.modelcontextprotocol/protocolVersion']),
    'mcp-method': String(body.method),
    ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
    ...overrides,
  };
  return Object.fromEntries(Object.entries(headers).filter(([, v]) => v !== undefined)) as Record<string, string>;
}

async function post(handler: { handleRequest: (r: unknown) => Promise<Rec> }, body: Rec, headers: Record<string, string>, token = 'good-key') {
  const response = await handler.handleRequest({
    method: 'POST',
    path: '/mcp',
    headers,
    credential: token ? { type: 'mcp-capability', token } : undefined,
    body: Buffer.from(JSON.stringify(body), 'utf8'),
    remoteAddress: '127.0.0.1',
  });
  return { status: response.status as number, headers: (response.headers ?? {}) as Rec, body: response.body as Rec };
}

test('IR-MCP-006 AC-3: server/discover advertises versions, capabilities and identity', async () => {
  const handler = createHandler();
  const body = modernBody('server/discover');
  const response = await post(handler, body, modernHeaders(body));
  assert.equal(response.status, 200);
  const result = response.body.result as Rec;
  assert.equal(result.resultType, 'complete');
  assert.deepEqual(result.supportedVersions, [...MCP_SUPPORTED_PROTOCOL_VERSIONS]);
  assert.equal((result.supportedVersions as string[])[0], MODERN);
  assert.ok((result.supportedVersions as string[]).includes('2025-11-25'));
  assert.ok((result.capabilities as Rec).tools);
  assert.equal(((result._meta as Rec)['io.modelcontextprotocol/serverInfo'] as Rec).name, 'BuilderGate MCP Server');
  assert.equal(typeof result.instructions, 'string');
  // FR-MCP-002 AC-9: the instructions name the orchestrator use and that a submit already presses Enter.
  assert.match(String(result.instructions), /orchestrate other sessions/);
  assert.match(String(result.instructions), /already presses Enter, so do not send a separate message just to submit/);
  // FR-MCP-009 AC-5: and how to read a screen without typing into it.
  assert.match(String(result.instructions), /buildergate\.terminal\.read returns a terminal's text without sending input/);
  // FR-MCP-012 AC-8
  assert.match(String(result.instructions), /buildergate\.editor\.open_markdown shows the user a markdown file or markdown text/);
  assert.match(String(result.instructions), /open_code and buildergate\.editor\.open_image open saved files/);
  // FR-MCP-013 AC-3
  assert.match(String(result.instructions), /buildergate\.editor\.open_html shows the user an HTML file or HTML text/);
  assert.equal(typeof result.ttlMs, 'number');
  assert.ok(['public', 'private'].includes(String(result.cacheScope)));
  assert.equal(response.headers['mcp-session-id'], undefined, 'no session is minted');
});

test('IR-MCP-006 AC-1/AC-4: stateless tools/list and tools/call with per-request Bearer', async () => {
  const handler = createHandler();
  const listBody = modernBody('tools/list');
  const list = await post(handler, listBody, modernHeaders(listBody));
  assert.equal(list.status, 200);
  const listResult = list.body.result as Rec;
  assert.equal(listResult.resultType, 'complete');
  assert.equal(listResult.cacheScope, 'private');
  assert.equal(typeof listResult.ttlMs, 'number');
  const names = (listResult.tools as Rec[]).map(tool => String(tool.name));
  assert.deepEqual(names, [...names].sort(), 'deterministic order');
  const again = await post(handler, listBody, modernHeaders(listBody));
  assert.deepEqual((again.body.result as Rec).tools, listResult.tools);

  const callBody = modernBody('tools/call', { name: 'buildergate.session.list', arguments: {} }, 2);
  const call = await post(handler, callBody, modernHeaders(callBody));
  assert.equal(call.status, 200);
  const callResult = call.body.result as Rec;
  assert.equal(callResult.resultType, 'complete');
  assert.ok(((callResult._meta as Rec)['io.modelcontextprotocol/serverInfo'] as Rec).name);
  assert.equal(call.headers['mcp-session-id'], undefined);

  const denied = await post(handler, callBody, modernHeaders(callBody), 'bad-key');
  assert.equal(denied.status, 403, 'each request authenticates on its own');
});

test('IR-MCP-006 AC-1: a Base64 sentinel Mcp-Name is decoded before comparison', async () => {
  const handler = createHandler();
  const callBody = modernBody('tools/call', { name: 'buildergate.session.list', arguments: {} });
  const encoded = `=?base64?${Buffer.from('buildergate.session.list', 'utf8').toString('base64')}?=`;
  const response = await post(handler, callBody, modernHeaders(callBody, { 'mcp-name': encoded }));
  assert.equal(response.status, 200);
});

test('IR-MCP-006 AC-2: header problems answer 400 / -32020', async () => {
  const handler = createHandler();
  const callBody = modernBody('tools/call', { name: 'buildergate.session.list', arguments: {} });
  for (const overrides of [
    { 'mcp-protocol-version': undefined },
    { 'mcp-protocol-version': '2025-11-25' },
    { 'mcp-method': undefined },
    { 'mcp-method': 'tools/list' },
    { 'mcp-name': undefined },
    { 'mcp-name': 'buildergate.session.search' },
  ]) {
    const response = await post(handler, callBody, modernHeaders(callBody, overrides));
    assert.equal(response.status, 400, JSON.stringify(overrides));
    assert.equal((response.body.error as Rec).code, -32020, JSON.stringify(overrides));
    assert.equal(response.body.id, 1);
  }
});

test('IR-MCP-006 AC-2: unsupported version answers 400 / -32022 with supported and requested', async () => {
  const handler = createHandler();
  const body = modernBody('tools/list', {}, 7, '1900-01-01');
  const response = await post(handler, body, modernHeaders(body));
  assert.equal(response.status, 400);
  const error = response.body.error as Rec;
  assert.equal(error.code, -32022);
  assert.deepEqual((error.data as Rec).supported, [...MCP_SUPPORTED_PROTOCOL_VERSIONS]);
  assert.equal((error.data as Rec).requested, '1900-01-01');
});

test('IR-MCP-006 AC-2: unknown modern method answers 404 / -32601', async () => {
  const handler = createHandler();
  const body = modernBody('prompts/list');
  const response = await post(handler, body, modernHeaders(body));
  assert.equal(response.status, 404);
  assert.equal((response.body.error as Rec).code, -32601);
});

test('IR-MCP-006 AC-5: initialize keeps the legacy session and clamps the version', async () => {
  const handler = createHandler();
  const init = async (protocolVersion: string) => post(handler, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }, { 'content-type': 'application/json' });
  const legacy = await init('2025-06-18');
  assert.equal(legacy.status, 200);
  assert.equal((legacy.body.result as Rec).protocolVersion, '2025-06-18');
  assert.equal(typeof legacy.headers['mcp-session-id'], 'string');
  const unknown = await init('2099-01-01');
  assert.equal((unknown.body.result as Rec).protocolVersion, '2025-11-25');
});

test('IR-MCP-006 AC-6: tools/call results carry content, structuredContent and isError in both eras', async () => {
  const handler = createHandler();
  const ok = modernBody('tools/call', { name: 'buildergate.session.list', arguments: {} });
  const okResult = (await post(handler, ok, modernHeaders(ok))).body.result as Rec;
  assert.equal(okResult.isError, false);
  const content = okResult.content as Rec[];
  assert.equal(content.length, 1);
  assert.equal(content[0].type, 'text');
  assert.deepEqual(JSON.parse(String(content[0].text)), okResult.structuredContent);
  assert.ok(Array.isArray((okResult.structuredContent as Rec).sessions));

  const failing = modernBody('tools/call', { name: 'buildergate.session.whoami', arguments: {} });
  const failResult = (await post(handler, failing, modernHeaders(failing))).body.result as Rec;
  assert.equal(failResult.isError, true);

  // Legacy era: the same wrapping, raw fields kept for existing callers.
  const init = await post(handler, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }, { 'content-type': 'application/json' });
  const sessionId = String(init.headers['mcp-session-id']);
  const legacy = await post(handler, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'buildergate.session.list', arguments: {} },
  }, { 'content-type': 'application/json', 'mcp-session-id': sessionId });
  const legacyResult = legacy.body.result as Rec;
  assert.equal(legacyResult.isError, false);
  assert.ok(Array.isArray(legacyResult.content));
  assert.ok(Array.isArray(legacyResult.sessions), 'raw fields stay for legacy callers');
});

// IR-DEC-005: the Skills over MCP extension (io.modelcontextprotocol/skills, SEP-2640) on the 2026-07-28 path.
const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const SKILL_URI = 'skill://buildergate/decision-request/SKILL.md';
const SKILL_FILE = new URL('../mcp-skills/decision-request/SKILL.md', import.meta.url);
// CRLF front matter, a non-ASCII body and a trailing blank line: the digest and size are of the bytes, not of a re-encoding.
const SKILL_BYTES = Buffer.from('---\r\nname: decision-request\r\ndescription: Ask the user to decide something.\r\n---\r\n# Guide \u00e9 \u{1F600}\n\n', 'utf8');
const injectedSkill = (): DecisionSkill => loadDecisionSkill({ here: '/srv/bg/server/src/services/decision', read: () => SKILL_BYTES });
const sha256Of = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

function namedHeaders(body: Rec, name: string): Record<string, string> {
  return modernHeaders(body, { 'mcp-name': name });
}

async function guideText(skill: DecisionSkill): Promise<string> {
  const answer = await callMcpDecisionTool(undefined, 'buildergate.decision.guide', { scopes: getDefaultMcpSessionScopes() }, {},
    { sessionKey: 'k-1', alias: 'build' }, skill);
  assert.equal(answer.ok, true, JSON.stringify({ ok: answer.ok, code: answer.code }));
  return String(answer.text);
}

test('IR-DEC-005 AC-1: server/discover on the 2026-07-28 path declares resources and the skills extension', async () => {
  const handler = createHandler({ decisionSkill: injectedSkill() });
  const body = modernBody('server/discover');
  const response = await post(handler, body, modernHeaders(body));
  assert.equal(response.status, 200);
  const capabilities = (response.body.result as Rec).capabilities as Rec;
  assert.ok(capabilities.tools, 'tools stays declared');
  assert.equal(typeof capabilities.resources, 'object', 'the extension requires the resources capability');
  assert.notEqual(capabilities.resources, null);
  const extensions = capabilities.extensions as Rec | undefined;
  assert.equal(typeof extensions, 'object', 'capabilities.extensions is declared');
  assert.equal(typeof extensions?.[SKILLS_EXTENSION], 'object', 'extensions names io.modelcontextprotocol/skills');
  assert.notEqual(extensions?.[SKILLS_EXTENSION], null);

  // A client that sees the resources capability lists resources: SKILL.md is there, named from its front matter.
  const listBody = modernBody('resources/list', {}, 2);
  const listed = await post(handler, listBody, modernHeaders(listBody));
  assert.equal(listed.status, 200, JSON.stringify(listed.body.error ?? {}));
  const listResult = listed.body.result as Rec;
  assert.equal(listResult.resultType, 'complete');
  assert.equal(typeof listResult.ttlMs, 'number');
  assert.ok(['public', 'private'].includes(String(listResult.cacheScope)));
  assert.deepEqual(listResult.resources, [{
    uri: SKILL_URI, name: 'decision-request', description: 'Ask the user to decide something.', mimeType: 'text/markdown',
  }]);
});

test('IR-DEC-005 AC-2: a legacy revision answers initialize and the skills methods exactly as before the extension', async () => {
  const handler = createHandler({ decisionSkill: injectedSkill() });
  const init = await post(handler, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }, { 'content-type': 'application/json' });
  assert.equal(init.status, 200);
  assert.deepEqual((init.body.result as Rec).capabilities, { tools: { listChanged: false } }, 'initialize declares tools only');
  const sessionId = String(init.headers['mcp-session-id']);
  for (const [id, method, params] of [
    [2, 'skills/list', {}],
    [3, 'skills/get', { uri: SKILL_URI }],
    [4, 'resources/read', { uri: SKILL_URI }],
  ] as const) {
    const answer = await post(handler, { jsonrpc: '2.0', id, method, params }, { 'content-type': 'application/json', 'mcp-session-id': sessionId });
    assert.equal(answer.status, 200, method);
    assert.deepEqual(answer.body.result, { ok: false, code: 'UNKNOWN_METHOD' }, method + ' answers as any unknown legacy method');
    assert.equal(answer.body.error, undefined, method);
  }
});

test('IR-DEC-005 AC-3: skills/list lists the decision request skill with the digest and size of the decisionSkill.ts text', async () => {
  const handler = createHandler({ decisionSkill: injectedSkill() });
  const body = modernBody('skills/list');
  const response = await post(handler, body, modernHeaders(body));
  assert.equal(response.status, 200, JSON.stringify(response.body.error ?? {}));
  const result = response.body.result as Rec;
  assert.equal(result.resultType, 'complete');
  assert.equal(typeof result.ttlMs, 'number');
  assert.ok((result.ttlMs as number) > 0);
  assert.ok(['public', 'private'].includes(String(result.cacheScope)), 'cacheScope is public or private');
  assert.equal(result.nextCursor, undefined, 'one page');
  const skills = result.skills as Rec[];
  assert.equal(skills.length, 1);
  assert.equal(skills[0].uri, SKILL_URI);
  assert.deepEqual(skills[0].frontmatter, { name: 'decision-request', description: 'Ask the user to decide something.' });
  assert.equal(SKILL_URI.split('/').at(-2), (skills[0].frontmatter as Rec).name, 'the last skill-path segment is the front matter name');
  assert.deepEqual(skills[0].resources, [{ uri: SKILL_URI, digest: 'sha256:' + sha256Of(SKILL_BYTES), size: SKILL_BYTES.byteLength }]);

  const getBody = modernBody('skills/get', { uri: SKILL_URI }, 2);
  const got = await post(handler, getBody, modernHeaders(getBody));
  assert.equal(got.status, 200, JSON.stringify(got.body.error ?? {}));
  assert.equal((got.body.result as Rec).resultType, 'complete');
  assert.deepEqual((got.body.result as Rec).skill, skills[0], 'skills/get returns the same entry');

  // The shipped SKILL.md: digest and size of the real file.
  const real = createHandler();
  const realList = await post(real, body, modernHeaders(body));
  const realEntry = ((realList.body.result as Rec).skills as Rec[])[0];
  assert.equal((realEntry.frontmatter as Rec).name, SKILL_URI.split('/').at(-2), 'the shipped SKILL.md name matches the skill path');
  const resource = (realEntry.resources as Rec[])[0];
  assert.equal(resource.digest, 'sha256:' + sha256Of(readFileSync(SKILL_FILE)));
  assert.equal(resource.size, statSync(SKILL_FILE).size);
});

test('IR-DEC-005 AC-4: skills/get with an unknown or missing URI answers JSON-RPC error -32602', async () => {
  const handler = createHandler({ decisionSkill: injectedSkill() });
  for (const params of [{ uri: 'skill://buildergate/other/SKILL.md' }, { uri: SKILL_URI + 'x' }, {}] as Rec[]) {
    const body = modernBody('skills/get', params, 5);
    const response = await post(handler, body, modernHeaders(body));
    assert.equal(response.body.result, undefined, JSON.stringify(params));
    assert.equal((response.body.error as Rec | undefined)?.code, -32602, JSON.stringify(params));
    assert.equal(response.body.id, 5);
  }
});

test('IR-DEC-005 AC-5: resources/read of the skill URI returns the buildergate.decision.guide text as text/markdown', async () => {
  const skill = injectedSkill();
  const handler = createHandler({ decisionSkill: skill });
  const body = modernBody('resources/read', { uri: SKILL_URI });
  const response = await post(handler, body, namedHeaders(body, SKILL_URI));
  assert.equal(response.status, 200, JSON.stringify(response.body.error ?? {}));
  const result = response.body.result as Rec;
  assert.equal(result.resultType, 'complete');
  const contents = result.contents as Rec[];
  assert.equal(contents.length, 1);
  assert.equal(contents[0].uri, SKILL_URI);
  assert.equal(contents[0].mimeType, 'text/markdown');
  assert.equal(contents[0].text, await guideText(skill), 'the same text as buildergate.decision.guide');
  assert.equal(Buffer.compare(Buffer.from(String(contents[0].text), 'utf8'), SKILL_BYTES), 0, 'byte for byte');

  const unknownBody = modernBody('resources/read', { uri: 'skill://buildergate/other/SKILL.md' }, 6);
  const unknown = await post(handler, unknownBody, namedHeaders(unknownBody, 'skill://buildergate/other/SKILL.md'));
  assert.equal(unknown.body.result, undefined);
  assert.equal((unknown.body.error as Rec | undefined)?.code, -32602, 'an unknown resource is invalid params');

  const real = createHandler();
  const realRead = await post(real, body, namedHeaders(body, SKILL_URI));
  assert.equal(((realRead.body.result as Rec).contents as Rec[])[0].text, readFileSync(SKILL_FILE, 'utf8'));
});

test('IR-DEC-005 AC-6: a connection in claim bootstrap is not served skills', async () => {
  const claimCodes = new Map<string, Rec>([['claim_boot', {
    claimCode: 'claim_boot', sessionKey: 'k-1', used: false, expiresAt: new Date(Date.now() + 60_000).toISOString(),
  }]]);
  const handler = createHandler({ decisionSkill: injectedSkill(), claimCodes });
  // Control: the claim code is a working bootstrap credential.
  const listBody = modernBody('tools/list');
  const listed = await post(handler, listBody, modernHeaders(listBody), 'claim_boot');
  assert.equal(listed.status, 200, JSON.stringify(listed.body.error ?? {}));
  assert.deepEqual(((listed.body.result as Rec).tools as Rec[]).map(tool => tool.name), ['buildergate.session.claim']);

  const requests: Array<[Rec, Record<string, string>]> = [];
  const skillsList = modernBody('skills/list');
  requests.push([skillsList, modernHeaders(skillsList)]);
  const skillsGet = modernBody('skills/get', { uri: SKILL_URI });
  requests.push([skillsGet, modernHeaders(skillsGet)]);
  const read = modernBody('resources/read', { uri: SKILL_URI });
  requests.push([read, namedHeaders(read, SKILL_URI)]);
  for (const [body, headers] of requests) {
    const bootstrap = await post(handler, body, headers, 'claim_boot');
    assert.equal(bootstrap.body.result, undefined, String(body.method) + ' serves nothing in claim bootstrap');
    assert.notEqual(bootstrap.status, 200, String(body.method));
    const keyed = await post(handler, body, headers);
    assert.equal(keyed.status, 200, String(body.method) + ' is served to a full credential: ' + JSON.stringify(keyed.body.error ?? {}));
    assert.notEqual(keyed.body.result, undefined, String(body.method));
  }
});

test('IR-DEC-005 AC-7: buildergate.decision.guide stays listed for clients without the extension', async () => {
  const handler = createHandler({ decisionSkill: injectedSkill() });
  const body = modernBody('tools/list');
  const modern = await post(handler, body, modernHeaders(body));
  assert.ok(((modern.body.result as Rec).tools as Rec[]).some(tool => tool.name === 'buildergate.decision.guide'), 'listed on the 2026-07-28 path');
  const init = await post(handler, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } },
  }, { 'content-type': 'application/json' });
  const legacy = await post(handler, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    { 'content-type': 'application/json', 'mcp-session-id': String(init.headers['mcp-session-id']) });
  assert.ok(((legacy.body.result as Rec).tools as Rec[]).some(tool => tool.name === 'buildergate.decision.guide'), 'listed on the legacy path');
});
