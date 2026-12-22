// FR-SBOARD-002: which piece of work a session is on. The issue number comes from the tab name or the git branch, and
// the repository is its common git folder, so every worktree of one repository counts as the same.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createWslPathConverter } from '../../utils/wslPathConverter.js';

export interface RepoHead {
  repo: string;
  /** Null on a detached head. */
  branch: string | null;
}

const NOT_AN_ISSUE = /\d{4}-\d{1,2}-\d{1,2}|v?\d+(?:\.\d+)+/gi;
const TAB_HASH = /#([1-9]\d{0,6})(?!\d)/;
// fix/89-focus, fix/issue-89, redesign-1499: a number inside the branch's own words (utf-16) is none.
const BRANCH_NUMBERS = [/(?:^|\/)([1-9]\d{0,6})(?=$|[/_-])/, /issue[_-]?([1-9]\d{0,6})(?!\d)/i, /[_-]([1-9]\d{2,6})$/];
const BRANCH_DAY = /(^|\/)\d{1,2}-\d{1,2}(?=$|[/_-])/g;
const MONTH_DAY = /^1[0-2](?:0[1-9]|[12]\d|3[01])$/;
const TAB_NUMBER = /(?<![\p{L}\d])([1-9]\d{2,6})(?![\p{L}\d])/u;

// @req FR-SBOARD-002 AC-1 AC-2
export function issueNumberOf(tabName: string, branch: string | null): number | null {
  const name = tabName.replace(NOT_AN_ISSUE, ' ');
  const hash = TAB_HASH.exec(name);
  if (hash) return Number(hash[1]);
  const ref = (branch ?? '').replace(NOT_AN_ISSUE, '').replace(BRANCH_DAY, '$1');
  for (const pattern of BRANCH_NUMBERS) {
    const found = pattern.exec(ref);
    if (found) return Number(found[1]);
  }
  const bare = TAB_NUMBER.exec(name);
  return bare && !MONTH_DAY.test(bare[1]) ? Number(bare[1]) : null;
}

const readText = async (file: string): Promise<string | null> => {
  try {
    return (await fs.readFile(file, 'utf8')).trim();
  } catch {
    return null;
  }
};

async function gitDirOf(folder: string): Promise<string | null> {
  const entry = path.join(folder, '.git');
  try {
    if ((await fs.stat(entry)).isDirectory()) return entry;
  } catch {
    return null;
  }
  const link = /^gitdir:\s*(.+)$/m.exec(await readText(entry) ?? '');
  return link ? path.resolve(folder, link[1].trim()) : null;
}

// @req FR-SBOARD-002 AC-3 AC-4
/** Reads the git files themselves: a git process per session every few seconds would cost far more. */
export async function readRepoHead(cwd: string): Promise<RepoHead | null> {
  for (let folder = path.resolve(cwd); ; folder = path.dirname(folder)) {
    const gitDir = await gitDirOf(folder);
    if (gitDir !== null) {
      const head = await readText(path.join(gitDir, 'HEAD'));
      if (head === null) return null;
      const common = path.resolve(gitDir, await readText(path.join(gitDir, 'commondir')) ?? '.');
      const repo = path.basename(common) === '.git' ? path.dirname(common) : common;
      return {
        // The spelling on the disk: on Windows a folder typed in another case is the same one.
        repo: await fs.realpath(repo).catch(() => repo),
        branch: /^ref: refs\/heads\/(.+)$/.exec(head)?.[1] ?? null,
      };
    }
    if (path.dirname(folder) === folder) return null;
  }
}

export type WorkLookup = (cwd: string | undefined) => Promise<RepoHead | null>;

const KEEP_MS = 60_000;

// @req FR-SBOARD-002 AC-4
/** readRepoHead with a time limit, its answers (also the empty ones) reused for a minute. */
export function createWorkLookup(options: { now?: () => number; timeoutMs?: number; read?: WorkReader; toHostPath?: (cwd: string) => Promise<string> } = {}): WorkLookup {
  const { now = Date.now, timeoutMs = 1_000, read = readRepoHead, toHostPath = createWslPathConverter() } = options;
  const known = new Map<string, { until: number; answer: Promise<RepoHead | null> }>();
  return (cwd) => {
    if (!cwd) return Promise.resolve(null);
    const kept = known.get(cwd);
    if (kept && kept.until > now()) return kept.answer;
    for (const [key, entry] of known) if (entry.until <= now()) known.delete(key);
    let timer: ReturnType<typeof setTimeout>;
    const limit = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), timeoutMs); });
    const answer = Promise.race([toHostPath(cwd).then(read).catch(() => null), limit]).finally(() => clearTimeout(timer));
    known.set(cwd, { until: now() + KEEP_MS, answer });
    return answer;
  };
}

type WorkReader = (cwd: string) => Promise<RepoHead | null>;
