// FR-DEC-002: the decision request authoring guide, one SKILL.md that buildergate.decision.guide returns and the Skills
// over MCP extension (#348) serves. The server build copies src/mcp-skills to dist/mcp-skills and the packaged executable
// carries that copy as an asset (OPS-DEC-001); a server whose copy is missing reports the guide as unavailable.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Where the guide sits under an mcp-skills folder. */
const DECISION_SKILL_FILE = join('decision-request', 'SKILL.md');

export type DecisionSkill =
  | { ok: true; path: string; text: string; sha256: string; size: number }
  | { ok: false; reason: string };

/** Reads one file whole; undefined when there is no file at that path. */
export type DecisionSkillReader = (file: string) => Uint8Array | undefined;

// @req FR-DEC-002 AC-2
/**
 * Candidate mcp-skills folders for a module directory. From services/decision, ../../mcp-skills is src/mcp-skills under
 * tsx and dist/mcp-skills when compiled; the packaged executable's dist-pkg bundle finds dist/mcp-skills beside it.
 */
export function decisionSkillCandidates(here: string): string[] {
  return [resolve(here, '../../mcp-skills'), resolve(here, '../dist/mcp-skills')];
}

const readIfPresent: DecisionSkillReader = (file) => (existsSync(file) ? readFileSync(file) : undefined);

function moduleDirectory(): string {
  // A packaged single executable is CJS, where import.meta.url is undefined (OPS-BGSTAB-017 AC-4).
  return typeof __dirname === 'string' ? __dirname : dirname(fileURLToPath(import.meta.url));
}

// @req FR-DEC-002 AC-2
/** The first SKILL.md among the candidates, with its sha256 and byte size; a missing or unreadable file is reported, never thrown. */
export function loadDecisionSkill({ here = moduleDirectory(), read = readIfPresent }: { here?: string; read?: DecisionSkillReader } = {}): DecisionSkill {
  const paths = decisionSkillCandidates(here).map((folder) => join(folder, DECISION_SKILL_FILE));
  for (const path of paths) {
    let bytes: Uint8Array | undefined;
    try {
      bytes = read(path);
    } catch (error) {
      return { ok: false, reason: `SKILL.md could not be read at ${path}: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (bytes === undefined) continue;
    const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { ok: true, path, text: buffer.toString('utf8'), sha256: createHash('sha256').update(buffer).digest('hex'), size: buffer.byteLength };
  }
  return { ok: false, reason: `SKILL.md was not found in ${paths.join(', ')}` };
}

let loaded: DecisionSkill | undefined;

// @req FR-DEC-002 AC-2
/** The guide as read the first time it was asked for, at server start; every later call returns that same reading. */
export function decisionSkill(): DecisionSkill {
  loaded ??= loadDecisionSkill();
  return loaded;
}
