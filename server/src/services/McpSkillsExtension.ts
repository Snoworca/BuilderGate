// IR-DEC-005: the Skills over MCP extension (io.modelcontextprotocol/skills, SEP-2640, beta, implemented without an SDK)
// for the 2026-07-28 protocol path. It serves the one SKILL.md that buildergate.decision.guide returns (FR-DEC-002), with
// the text, digest and size decisionSkill.ts read at start. The legacy session protocol does not route here.
import type { DecisionSkill } from './decision/decisionSkill.js';

type Rec = Record<string, unknown>;

export const MCP_SKILLS_EXTENSION_ID = 'io.modelcontextprotocol/skills';
/** The final skill-path segment equals the SKILL.md front matter name (SEP-2640). */
export const DECISION_SKILL_URI = 'skill://buildergate/decision-request/SKILL.md';

const INVALID_PARAMS = -32602;
const LIST_TTL_MS = 5 * 60 * 1000;

export type McpSkillsAnswer =
  | { ok: true; result: Rec }
  | { ok: false; code: typeof INVALID_PARAMS; message: string };

// @req IR-DEC-005 AC-1
/** What server/discover adds to its capabilities; the extension requires the resources capability. */
export function mcpSkillsCapabilities(): Rec {
  return { resources: {}, extensions: { [MCP_SKILLS_EXTENSION_ID]: {} } };
}

// @req IR-DEC-005 AC-1 AC-3 AC-4 AC-5
/**
 * The answer to skills/list, skills/get, resources/list or resources/read; undefined for any other method. A server
 * whose build left SKILL.md out serves no skill: the lists are empty and a read of the skill URI is an unknown URI.
 */
export function answerMcpSkillsRequest(skill: DecisionSkill, method: string, params: Rec): McpSkillsAnswer | undefined {
  switch (method) {
    case 'skills/list':
      return { ok: true, result: { skills: skill.ok ? [skillEntry(skill)] : [], ttlMs: LIST_TTL_MS, cacheScope: 'private' } };
    case 'skills/get':
      return served(skill, params) ? { ok: true, result: { skill: skillEntry(skill) } } : unknownUri(params);
    case 'resources/list':
      return { ok: true, result: { resources: skill.ok ? [resourceEntry(skill)] : [], ttlMs: LIST_TTL_MS, cacheScope: 'private' } };
    case 'resources/read':
      return served(skill, params)
        ? { ok: true, result: { contents: [{ uri: DECISION_SKILL_URI, mimeType: 'text/markdown', text: skill.text }] } }
        : unknownUri(params);
    default:
      return undefined;
  }
}

type LoadedSkill = Extract<DecisionSkill, { ok: true }>;

function served(skill: DecisionSkill, params: Rec): skill is LoadedSkill {
  return skill.ok && params.uri === DECISION_SKILL_URI;
}

function unknownUri(params: Rec): McpSkillsAnswer {
  const uri = typeof params.uri === 'string' ? params.uri : '';
  return { ok: false, code: INVALID_PARAMS, message: uri ? `Unknown skill or resource URI: ${uri}` : 'uri is required' };
}

function skillEntry(skill: LoadedSkill): Rec {
  return {
    uri: DECISION_SKILL_URI,
    frontmatter: readFrontmatter(skill.text),
    resources: [{ uri: DECISION_SKILL_URI, digest: `sha256:${skill.sha256}`, size: skill.size }],
  };
}

function resourceEntry(skill: LoadedSkill): Rec {
  const frontmatter = readFrontmatter(skill.text);
  return { uri: DECISION_SKILL_URI, name: frontmatter.name, description: frontmatter.description, mimeType: 'text/markdown' };
}

/**
 * The front matter keys as written, one `key: value` per line. Scalar values only: there is no YAML parser among the
 * server dependencies, and FR-DEC-002 AC-1 keeps the SKILL.md front matter to name and description.
 */
function readFrontmatter(text: string): Record<string, string> {
  const block = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text);
  const frontmatter: Record<string, string> = {};
  for (const line of block ? block[1].split(/\r?\n/) : []) {
    const field = /^([A-Za-z0-9_-]+):[ \t]*(.*?)[ \t]*$/.exec(line);
    if (field) frontmatter[field[1]] = field[2];
  }
  return frontmatter;
}
