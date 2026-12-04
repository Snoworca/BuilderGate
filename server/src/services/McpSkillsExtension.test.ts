// IR-DEC-005: the Skills over MCP extension answers, apart from the HTTP handler (McpModernProtocol.test.ts holds the protocol tests).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadDecisionSkill, type DecisionSkill } from './decision/decisionSkill.js';
import {
  DECISION_SKILL_URI,
  MCP_SKILLS_EXTENSION_ID,
  answerMcpSkillsRequest,
  mcpSkillsCapabilities,
} from './McpSkillsExtension.js';

type Rec = Record<string, unknown>;

const skillOf = (text: string): DecisionSkill => loadDecisionSkill({ here: '/srv/bg/server/src/services/decision', read: () => Buffer.from(text, 'utf8') });
const UNAVAILABLE: DecisionSkill = { ok: false, reason: 'SKILL.md was not found in /nowhere' };

test('IR-DEC-005 AC-1: the capabilities to declare are resources and extensions["io.modelcontextprotocol/skills"]', () => {
  assert.equal(MCP_SKILLS_EXTENSION_ID, 'io.modelcontextprotocol/skills');
  assert.deepEqual(mcpSkillsCapabilities(), { resources: {}, extensions: { 'io.modelcontextprotocol/skills': {} } });
});

test('IR-DEC-005 AC-3: the skill entry carries the LF front matter, the sha256 digest and the byte size of the read text', () => {
  const text = '---\nname: decision-request\ndescription: Decide: one option, or another.\nlicense: MIT\n---\n# Guide\n';
  const answer = answerMcpSkillsRequest(skillOf(text), 'skills/list', {});
  assert.equal(answer?.ok, true);
  if (!answer?.ok) return;
  const skills = answer.result.skills as Rec[];
  assert.equal(DECISION_SKILL_URI, 'skill://buildergate/decision-request/SKILL.md');
  assert.deepEqual(skills, [{
    uri: DECISION_SKILL_URI,
    frontmatter: { name: 'decision-request', description: 'Decide: one option, or another.', license: 'MIT' },
    resources: [{ uri: DECISION_SKILL_URI, digest: 'sha256:' + createHash('sha256').update(text, 'utf8').digest('hex'), size: Buffer.byteLength(text, 'utf8') }],
  }]);
  assert.match(String((skills[0].resources as Rec[])[0].digest), /^sha256:[0-9a-f]{64}$/);
});

test('IR-DEC-005 AC-3: a server whose build left SKILL.md out lists no skill and no resource', () => {
  const answer = answerMcpSkillsRequest(UNAVAILABLE, 'skills/list', {});
  assert.equal(answer?.ok, true);
  if (answer?.ok) assert.deepEqual(answer.result.skills, []);
  const resources = answerMcpSkillsRequest(UNAVAILABLE, 'resources/list', {});
  assert.equal(resources?.ok, true);
  if (resources?.ok) assert.deepEqual(resources.result.resources, []);
});

test('IR-DEC-005 AC-4: skills/get and resources/read refuse a URI the server does not serve with -32602', () => {
  const skill = skillOf('---\nname: decision-request\ndescription: d\n---\n');
  for (const [held, method, params] of [
    [skill, 'skills/get', { uri: 'skill://buildergate/other/SKILL.md' }],
    [skill, 'skills/get', { uri: 42 }],
    [skill, 'resources/read', { uri: 'file:///etc/passwd' }],
    [UNAVAILABLE, 'skills/get', { uri: DECISION_SKILL_URI }],
    [UNAVAILABLE, 'resources/read', { uri: DECISION_SKILL_URI }],
  ] as Array<[DecisionSkill, string, Rec]>) {
    const answer = answerMcpSkillsRequest(held, method, params);
    assert.equal(answer?.ok, false, method + ' ' + JSON.stringify(params));
    if (answer && !answer.ok) assert.equal(answer.code, -32602);
  }
});

test('IR-DEC-005 AC-2: methods outside the extension are left to the caller', () => {
  for (const method of ['tools/list', 'tools/call', 'server/discover', 'prompts/get']) {
    assert.equal(answerMcpSkillsRequest(skillOf('x'), method, {}), undefined, method);
  }
});
