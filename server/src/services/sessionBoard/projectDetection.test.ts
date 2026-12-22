// FR-SBOARD-017, FR-SBOARD-018 and IR-SBOARD-002 AC-4: sessions find their project from the repository they stand in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { OpenTab } from './agentDesk.js';
import { createProjectDetection } from './projectDetection.js';
import type { FoundRepository } from './projectRepository.js';
import { startSessionBoardFeature, type SessionBoardFeature } from './sessionBoardFeature.js';
import { QUIET_PORTS, withTestDesk } from './testDesk.js';
import type { MetaWriter } from './sessionMetaStore.js';

const USER: MetaWriter = { source: 'user', sessionKey: null };
const LEAD: MetaWriter = { source: 'supervisor', sessionKey: 'LEAD' };
const repo = (name: string, over: Partial<FoundRepository> = {}): FoundRepository => ({ key: `/${name}/.git`, name, rootPath: `/${name}`, remoteUrl: null, ...over });

interface Bench {
  dir: string;
  tabs: OpenTab[];
  feature: Extract<SessionBoardFeature, { ok: true }>;
  move(key: string, folder: string): void;
  sent: any[];
  /** "project name:source" of a session once it reads like that. */
  becomes(key: string, expected: string): Promise<void>;
}

const projectOf = (feature: Bench['feature'], key: string) => {
  const meta = feature.desk.browserGet(key);
  return `${meta?.project?.name ?? '-'}:${meta?.sources.project ?? '-'}`;
};

/** A server start over app (with the worktree tree), other and plain, with the tabs A in app and B in tree. */
async function withFeature(run: (bench: Bench) => Promise<void>) {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-detection-')));
  const put = (file: string, text: string) => {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), text);
  };
  for (const name of ['app', 'other']) put(`${name}/.git/HEAD`, 'ref: refs/heads/main\n');
  put('app/.git/config', '[remote "origin"]\n\turl = https://user:made-up-secret@host.test/app.git\n');
  put('app/.git/worktrees/tree/commondir', '../..\n');
  put('tree/.git', `gitdir: ${path.join(dir, 'app/.git/worktrees/tree')}\n`);
  mkdirSync(path.join(dir, 'plain'));
  const tabs: OpenTab[] = [['A', 'app'], ['B', 'tree']].map(([key, folder]) => ({ id: `t-${key}`, sessionKey: key, workspaceId: 'w1', lastCwd: path.join(dir, folder) }));
  const listeners: Array<(change: { sessionKey: string; cwd: string }) => void> = [];
  const sent: any[] = [];
  const feature = await startSessionBoardFeature({
    cwd: dir, sessions: () => [], tabs: () => tabs, onTabCwdChanged: (listener) => { listeners.push(listener); }, agents: QUIET_PORTS, decisions: () => new Map(),
    screen: async () => null,
    broadcast: (type, data) => { sent.push({ type, ...data }); },
  });
  assert.equal(feature.ok, true);
  const running = feature as Bench['feature'];
  try {
    await run({
      dir, tabs, sent, feature: running,
      move: (key, folder) => {
        const cwd = path.join(dir, folder);
        tabs.find((tab) => tab.sessionKey === key)!.lastCwd = cwd;
        for (const listener of listeners) listener({ sessionKey: key, cwd });
      },
      becomes: async (key, expected) => {
        for (let i = 0; i < 100 && projectOf(running, key) !== expected; i += 1) await new Promise((resolve) => setTimeout(resolve, 10));
        assert.equal(projectOf(running, key), expected, key);
      },
    });
  } finally {
    await running.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

test('FR-SBOARD-017 AC-1 AC-2 AC-6 at the start a checkout and its worktree go to one project the system named', async () => {
  await withFeature(async ({ dir, feature, becomes, sent }) => {
    await becomes('A', 'app:system');
    await becomes('B', 'app:system');
    const projects = feature.desk.projects();
    assert.equal(projects.map((project) => [project.name, project.nameSource, project.rootPath, project.remoteUrl, project.openSessions].join('|')).join(), `app|system|${path.join(dir, 'app')}|https://host.test/app.git|2`);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const event = sent.find((one) => one.type === 'session-meta:changed');
    assert.equal(`${event.sessions.map((row: any) => row.sessionKey).sort().join()} ${event.projects.map((row: any) => row.name + row.openSessions).join()}`, 'A,B app2');
    assert.equal(JSON.stringify(sent).includes('made-up-secret'), false);
    const bytes = ['sessions.db', 'sessions.db-wal'].map((name) => readFileSync(path.join(dir, 'data', name)));
    assert.equal(bytes.some((stored) => stored.includes('host.test/app.git')), true);
    assert.equal(bytes.some((stored) => stored.includes('made-up-secret')), false);
  });
});

test('FR-SBOARD-017 AC-1 AC-4 a session that moves goes to the next repository, and keeps its project outside of one', async () => {
  await withFeature(async ({ tabs, feature, move, becomes }) => {
    await becomes('A', 'app:system');
    move('A', 'other');
    await becomes('A', 'other:system');
    move('A', 'plain');
    await settle();
    await becomes('A', 'other:system');
    tabs.push({ id: 't-C', sessionKey: 'C', workspaceId: 'w1' });
    move('C', 'plain');
    await settle();
    assert.equal(projectOf(feature, 'C'), '-:-');
    move('C', 'tree');
    await becomes('C', 'app:system');
    const page = feature.desk.history('A', undefined);
    assert.equal(page.ok && page.entries.map((entry) => `${entry.oldValue}>${entry.newValue} ${entry.source}`).join(), 'app>other system,null>app system');
  });
});

test('FR-SBOARD-017 AC-3 IR-SBOARD-002 AC-4 a project somebody set stays, and one the user emptied is found again', async () => {
  await withFeature(async ({ tabs, feature, move, becomes }) => {
    await becomes('A', 'app:system');
    tabs.push(...['C', 'D'].map((key) => ({ id: `t-${key}`, sessionKey: key, workspaceId: 'w1' })));
    feature.desk.write('A', USER, { project: 'Mine' });
    feature.desk.write('C', LEAD, { project: 'Theirs' });
    feature.desk.write('D', { source: 'self', sessionKey: 'D' }, { project: 'Own' });
    for (const key of ['A', 'C', 'D']) move(key, 'other');
    await settle();
    assert.equal(['A', 'C', 'D'].map((key) => projectOf(feature, key)).join(), 'Mine:user,Theirs:supervisor,Own:self');
    feature.desk.write('A', USER, { project: null });
    move('A', 'other');
    await becomes('A', 'other:system');
  });
});

test('FR-SBOARD-018 AC-2 AC-3 after a merge and a rename the repository keeps leading to that project and name', async () => {
  await withFeature(async ({ tabs, feature, move, becomes }) => {
    await becomes('A', 'app:system');
    move('B', 'other');
    await becomes('B', 'other:system');
    const idOf = (name: string) => feature.desk.projects().find((project) => project.name === name)!.id;
    assert.equal(feature.desk.mergeProjects(idOf('app'), idOf('other')).ok, true);
    await becomes('A', 'other:system');
    const renamed = feature.desk.updateProject(idOf('other'), { name: 'Both' });
    assert.equal(renamed.ok && renamed.project.nameSource, 'user');
    tabs.push({ id: 't-C', sessionKey: 'C', workspaceId: 'w1' }, { id: 't-D', sessionKey: 'D', workspaceId: 'w1' });
    move('C', 'tree');
    move('D', 'other');
    await becomes('C', 'Both:system');
    await becomes('D', 'Both:system');
    assert.equal(feature.desk.projects().map((project) => `${project.name}:${project.nameSource}`).join(), 'Both:user');
  });
});

test('FR-SBOARD-017 AC-2 a name in use gets a number, a user project without a repository is taken over', async () => {
  await withTestDesk(({ desk, tabs, row }) => {
    const nameOf = (key: string) => desk.browserGet(key)?.project?.name;
    desk.createProject({ name: 'APP' });
    desk.assignRepository('W', repo('app', { remoteUrl: 'host.test:app' }));
    assert.equal(desk.projects().map((project) => [project.name, project.nameSource, project.rootPath, project.remoteUrl].join('|')).join(), 'APP|user|/app|host.test:app');
    desk.assignRepository('V', repo('app', { key: '/second/app/.git' }));
    desk.assignRepository('C1', repo('app', { key: '/third/app/.git' }));
    assert.equal(`${nameOf('W')},${nameOf('V')},${nameOf('C1')}`, 'APP,app (2),app (3)');
    const long = 'x'.repeat(90);
    desk.assignRepository('C2', repo(long));
    desk.assignRepository('X', repo(long, { key: '/other/.git' }));
    assert.equal(`${nameOf('C2') === 'x'.repeat(80)} ${nameOf('X') === `${'x'.repeat(76)} (2)`}`, 'true true');
    tabs.length = 0;
    desk.assignRepository('LEAD', repo('late'));
    assert.equal(row("SELECT count(*) AS n FROM projects WHERE name = 'late'")?.n, 0, 'a tab closed in the meantime');
  });
});

test('FR-SBOARD-017 AC-1 AC-3 a restored session keeps the project somebody set, though its new tab was looked at first', async () => {
  await withTestDesk(({ desk, tabs }) => {
    desk.write('W', USER, { project: 'Mine' });
    desk.assignRepository('V', repo('app'));
    for (const [old, fresh] of [['W', 'W2'], ['V', 'V2']]) {
      tabs.splice(tabs.findIndex((tab) => tab.sessionKey === old), 1);
      tabs.push({ id: `t-${fresh}`, sessionKey: fresh, workspaceId: 'w1' });
      desk.assignRepository(fresh, repo('fresh'));
      desk.inheritTab(`t-${old}`, `t-${fresh}`);
    }
    const shown = ['W2', 'V2'].map((key) => `${desk.browserGet(key)?.project?.name}:${desk.browserGet(key)?.sources.project}`);
    assert.equal(shown.join(), 'Mine:user,fresh:system');
  });
});

function detectionOver(read: (cwd: string) => Promise<FoundRepository | null>) {
  const assigned: string[] = [];
  const detection = createProjectDetection({ assign: (key, found) => { assigned.push(`${key}=${found.name}`); }, toHostPath: async (cwd) => cwd, read });
  return { detection, assigned };
}

test('FR-SBOARD-017 AC-4 a read that fails or takes longer than a second assigns nothing', async () => {
  const { detection, assigned } = detectionOver((cwd) => (cwd === '/hang' ? new Promise(() => {}) : Promise.reject(new Error('gone'))));
  await detection.look('B', '/gone');
  const startedAt = Date.now();
  await Promise.race([detection.look('A', '/hang'), new Promise((resolve) => { setTimeout(resolve, 3_000).unref(); })]);
  assert.equal(Date.now() - startedAt < 2_500, true, 'the look ended by itself');
  assert.equal(assigned.join(), '');
});

test('FR-SBOARD-017 AC-1 the last folder of a session counts, also when an earlier one is read later', async () => {
  const { detection, assigned } = detectionOver(async (cwd) => {
    if (cwd === '/slow') await new Promise((resolve) => setTimeout(resolve, 10));
    return repo(cwd.slice(1));
  });
  await Promise.all([detection.look('A', '/slow'), detection.look('A', '/fast'), detection.look('B', '/slow')]);
  assert.equal(assigned.join(), 'A=fast,B=slow');
  const last = detection.look('A', '/slow');
  detection.stop();
  await last;
  assert.equal(assigned.length, 2, 'nothing is written after the stop');
});

test('FR-SBOARD-017 AC-7 index.ts connects the detection to the WorkspaceService listener', () => {
  const index = readFileSync(new URL('../../index.ts', import.meta.url), 'utf8');
  assert.equal(index.includes('onTabCwdChanged: (listener) => workspaceService.onTabCwdChanged(listener),'), true);
  assert.equal(index.includes('.onCwdChange('), false);
});
