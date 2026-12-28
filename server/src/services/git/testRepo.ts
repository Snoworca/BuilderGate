// Test helper: real git repositories in a temporary folder. Test-only; uses sync calls.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const IDENTITY = ['-c', 'user.name=Tester', '-c', 'user.email=tester@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false'];

export interface TestRepo {
  dir: string;
  git: (...args: string[]) => string;
  gitMayFail: (...args: string[]) => string;
  write: (rel: string, content: string | Buffer) => void;
  commit: (message: string, files?: Record<string, string>) => string;
}

export function tempRoot(): { root: string; cleanup: () => Promise<void> } {
  const root = mkdtempSync(path.join(os.tmpdir(), 'bg-git-test-'));
  // Retries: a background index refresh (PERF-GIT-001 AC-5) or Windows' own file locks can
  // still hold the folder for a moment when a test ends (EPERM/EBUSY). rmSync fails with
  // EPERM on Windows at once, whatever its maxRetries (node 24).
  return { root, cleanup: () => rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }) };
}

export function repoAt(dir: string): TestRepo {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', [...IDENTITY, ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const gitMayFail = (...args: string[]) => {
    try { return git(...args); } catch (e) { return String((e as { stdout?: string }).stdout ?? ''); }
  };
  const write = (rel: string, content: string | Buffer) => {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  const commit = (message: string, files: Record<string, string> = {}) => {
    for (const [rel, content] of Object.entries(files)) write(rel, content);
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD').trim();
  };
  return { dir, git, gitMayFail, write, commit };
}

/** A bare repository to push to and fetch from: a local "remote". */
export function initBare(dir: string): string {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', [...IDENTITY, 'init', '-q', '--bare'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  return dir;
}

/** A submodule of parent at rel, cloned from url (a local repository); the file protocol is allowed for this command only. */
export function addSubmodule(parent: TestRepo, url: string, rel: string): TestRepo {
  parent.git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', url, rel);
  return repoAt(path.join(parent.dir, rel));
}

export function initRepo(dir: string): TestRepo {
  const r = repoAt(dir);
  r.git('init', '-q');
  // The service runs git without the helper's -c options; pin what the tests rely on.
  r.git('config', 'core.autocrlf', 'false');
  r.git('config', 'core.safecrlf', 'false');
  return r;
}
