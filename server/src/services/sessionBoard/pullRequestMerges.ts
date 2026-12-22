// FR-SBOARD-022: when the pull requests of a repository were merged, asked of GitHub through the gh the server's user is
// logged in with. Only while someone looks at the timeline, and never waited for.
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PullRequestMerge } from './workTimeline.js';

const ASK_EVERY_MS = 5 * 60_000;
const GH_TIMEOUT_MS = 30_000;
const LOOK_BACK_MS = 8 * 86_400_000;
const MOST_PULL_REQUESTS = '500';
const GITHUB_URL = /^(?:git@github\.com:|(?:https?|ssh|git):\/\/(?:[^@/\s]+@)?github\.com(?::\d+)?\/)([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i;

export interface PullRequestMerges {
  known: (repo: string) => readonly PullRequestMerge[];
  ask: (repos: readonly string[]) => void;
  /** Resolves when nothing is being asked. */
  settled: () => Promise<void>;
  stop: () => void;
}

export interface PullRequestMergesDeps {
  /** Told when an answer differs from the one before. */
  onNews: () => void;
  now?: () => number;
  readConfig?: (repo: string) => Promise<string | null>;
  run?: (args: readonly string[]) => Promise<string>;
}

// @req FR-SBOARD-022 AC-1
/** The repository its pull requests go to: the one gh was told, else upstream, else origin, else any on GitHub. */
export function githubRepoOf(gitConfig: string): string | null {
  const found = new Map<string, string>();
  let told: string | null = null;
  let remote: string | null = null;
  for (const line of gitConfig.split(/\r?\n/)) {
    const section = /^\s*\[(.*)\]\s*$/.exec(line);
    if (section) {
      remote = /^remote "(.+)"$/.exec(section[1])?.[1] ?? null;
      continue;
    }
    const value = remote === null ? null : /^\s*(url|gh-resolved)\s*=\s*(.*?)\s*$/.exec(line);
    if (remote === null || !value) continue;
    if (value[1] === 'gh-resolved') {
      if (value[2] === 'base') told = remote;
      continue;
    }
    const url = GITHUB_URL.exec(value[2]);
    if (url && !found.has(remote)) found.set(remote, `${url[1]}/${url[2]}`);
  }
  return (told !== null ? found.get(told) : undefined) ?? found.get('upstream') ?? found.get('origin') ?? [...found.values()][0] ?? null;
}

// @req FR-SBOARD-022 AC-2
export function readMergedPullRequests(text: string, githubRepo: string): PullRequestMerge[] {
  const rows = JSON.parse(text) as Array<{
    number: number; headRefName: string | null; mergedAt: string | null;
    closingIssuesReferences?: Array<{ number: number; repository?: { name?: string; owner?: { login?: string } } }>;
  }>;
  if (!Array.isArray(rows)) throw new Error('gh did not answer with a list');
  return rows.flatMap((row) => (row.mergedAt ? [{
    pr: row.number, at: new Date(row.mergedAt).toISOString(), branch: row.headRefName ?? '',
    issues: (row.closingIssuesReferences ?? []).filter((issue) => `${issue.repository?.owner?.login}/${issue.repository?.name}`.toLowerCase() === githubRepo.toLowerCase()).map((issue) => issue.number),
  }] : []));
}

async function readGitConfig(repo: string): Promise<string | null> {
  // A bare repository keeps it at its top.
  for (const file of [path.join(repo, '.git', 'config'), path.join(repo, 'config')]) {
    const text = await fs.readFile(file, 'utf8').catch(() => null);
    if (text !== null) return text;
  }
  return null;
}

const execFileAsync = promisify(execFile);
const runGh = async (args: readonly string[]): Promise<string> => (await execFileAsync('gh', [...args], {
  timeout: GH_TIMEOUT_MS, windowsHide: true, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1' },
})).stdout;

// @req FR-SBOARD-022 AC-1 AC-3 AC-4
export function createPullRequestMerges(deps: PullRequestMergesDeps): PullRequestMerges {
  const { onNews, now = Date.now, readConfig = readGitConfig, run = runGh } = deps;
  const known = new Map<string, readonly PullRequestMerge[]>();
  const askedAt = new Map<string, number>();
  let warned = false;
  let stopped = false;
  // One gh at a time, whatever the number of repositories.
  let line: Promise<void> = Promise.resolve();

  const askOne = async (repo: string) => {
    // @req FR-SBOARD-024 AC-2
    if (stopped) return;
    try {
      const config = await readConfig(repo);
      const githubRepo = config === null ? null : githubRepoOf(config);
      if (githubRepo === null) return;
      const since = new Date(now() - LOOK_BACK_MS).toISOString().slice(0, 10);
      const answer = await run(['pr', 'list', '--repo', githubRepo, '--state', 'merged', '--search', `merged:>=${since} sort:updated-desc`, '--limit', MOST_PULL_REQUESTS, '--json', 'number,headRefName,mergedAt,closingIssuesReferences']);
      const merges = readMergedPullRequests(answer, githubRepo);
      const changed = JSON.stringify(merges) !== JSON.stringify(known.get(repo) ?? []);
      known.set(repo, merges);
      if (changed) onNews();
    } catch (error) {
      if (!warned) console.warn('[SessionBoard] could not read merged pull requests; the timeline goes on without them:', error instanceof Error ? error.message : error);
      warned = true;
    }
  };
  return {
    known: (repo) => known.get(repo) ?? [],
    ask: (repos) => {
      for (const repo of new Set(repos)) {
        const last = askedAt.get(repo);
        if (last !== undefined && now() - last < ASK_EVERY_MS) continue;
        askedAt.set(repo, now());
        line = line.then(() => askOne(repo));
      }
    },
    settled: () => line,
    stop: () => { stopped = true; },
  };
}
