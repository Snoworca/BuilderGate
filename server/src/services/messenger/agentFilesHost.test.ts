// @req FR-MSG-037 AC-2 FR-MSG-038 AC-4
// The host port bound to a real FileService, as index.ts binds it: the session folder by realCwd and a path by resolveDownload,
// on a temporary directory. A FileService refusal is an answer ({ok: false, code}); an unexpected error still propagates.
// Run per-file: cwd=server/, npx tsx --test src/services/messenger/agentFilesHost.test.ts
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { FileService } from '../FileService.js';
import { createNodeBlobFs } from './blobFs.js';
import { agentReadableFile, downloadDirectory, fileServiceAgentHost } from './agentFiles.js';

const SESSION_ID = 'session-agent-host';
const GONE_ID = 'session-gone';

async function bound(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'buildergate-agent-host-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, 'session');
  await fs.mkdir(folder);
  await fs.writeFile(path.join(folder, 'plan.txt'), 'the plan');
  await fs.writeFile(path.join(root, 'x'), 'outside');
  await fs.symlink(path.join(root, 'x'), path.join(folder, 'link.txt'));
  const sessionManager = {
    getSession: (id: string): unknown => (id === SESSION_ID ? { id } : null),
    getPtyPid: (): number | null => null,
    getInitialCwd: (): string | null => folder,
    getCwdFilePath: (): string | null => null,
  };
  const service = new FileService(sessionManager as never, {
    maxFileSize: 1024,
    maxDirectoryEntries: 100,
    blockedExtensions: ['.exe'],
    blockedPaths: ['.ssh'],
    cwdCacheTtlMs: 1000,
  });
  const host = fileServiceAgentHost({
    sessionIdOf: (sessionKey) => ({ a1: SESSION_ID, gone: GONE_ID } as Record<string, string>)[sessionKey],
    realCwd: (sessionId) => service.realCwd(sessionId),
    resolveDownload: (sessionId, filePath) => service.resolveDownload(sessionId, filePath),
    blockedPaths: () => service.blockRules.blockedPaths,
    inWsl: (sessionId) => sessionId === GONE_ID,
  });
  return { root, folder, host };
}

test('FR-MSG-037 AC-2 FR-MSG-038 AC-4: the session folder is FileService.realCwd; no tab or no session is null', async (t) => {
  const { folder, host } = await bound(t);
  assert.equal(await host.folderOf('a1'), folder);
  assert.equal(await host.folderOf('zz'), null, 'no tab has this key');
  assert.equal(await host.folderOf('gone'), null, 'FileService refuses a session that is not live');
});

test('FR-MSG-037 AC-2: a file inside the session folder resolves to its path by FileService.resolveDownload', async (t) => {
  const { folder, host } = await bound(t);
  assert.deepEqual(await host.resolveFile('a1', 'plan.txt'), { ok: true, path: path.join(folder, 'plan.txt') });
});

test('FR-MSG-037 AC-2: a path that escapes the session folder is refused with a code, never thrown', async (t) => {
  const { host } = await bound(t);
  const escaped = await host.resolveFile('a1', '../x');
  assert.equal(escaped.ok, false, JSON.stringify(escaped));
  assert.equal((escaped as { code?: unknown }).code, 'OUTSIDE_SESSION_FOLDER', 'contract §8: the code room.send answers');
  assert.equal((await host.resolveFile('a1', 'missing.txt') as { code?: unknown }).code, 'PATH_NOT_FOUND');
  assert.equal((await host.resolveFile('zz', 'plan.txt') as { code?: unknown }).code, 'SESSION_NOT_FOUND');
  assert.equal((await host.resolveFile('gone', 'plan.txt') as { code?: unknown }).code, 'SESSION_NOT_FOUND');
  const read = await agentReadableFile({ fs: createNodeBlobFs(), host }, 'a1', '../x');
  assert.equal(read.ok, false, 'room.send refuses it as well');
  assert.equal((read as { code?: unknown }).code, 'OUTSIDE_SESSION_FOLDER');
});

test('FR-MSG-037 AC-2: a link to a file outside and an absolute path outside are OUTSIDE_SESSION_FOLDER; a blocked path stays PATH_BLOCKED', async (t) => {
  const { root, host } = await bound(t);
  const code = async (filePath: string) => (await host.resolveFile('a1', filePath) as { code?: unknown }).code;
  assert.equal(await code('link.txt'), 'OUTSIDE_SESSION_FOLDER', 'a link in the folder to a file outside');
  assert.equal(await code(path.join(root, 'x')), 'OUTSIDE_SESSION_FOLDER', 'an absolute path outside the folder');
  assert.equal(await code('.ssh/id'), 'PATH_BLOCKED', 'a path on the FileService blocked list');
  const read = await agentReadableFile({ fs: createNodeBlobFs(), host }, 'a1', 'link.txt');
  assert.deepEqual(read, { ok: false, code: 'OUTSIDE_SESSION_FOLDER', path: 'link.txt' });
});

test('FR-MSG-038 AC-5: a save folder on the FileService blocked list is PATH_BLOCKED and is not made', async (t) => {
  const { folder, host } = await bound(t);
  assert.equal(host.isBlockedFolder(path.join(folder, '.ssh')), true);
  assert.equal(host.isBlockedFolder(path.join(folder, 'inbox')), false);
  assert.deepEqual(['a1', 'gone', 'no tab'].map((key) => host.inWsl(key)), [false, true, false]);
  const saved = await downloadDirectory({ fs: createNodeBlobFs(), host }, { folder, dir: '.ssh' });
  assert.deepEqual(saved, { ok: false, code: 'PATH_BLOCKED', dir: '.ssh' });
  await assert.rejects(fs.lstat(path.join(folder, '.ssh')), { code: 'ENOENT' });
});

test('FR-MSG-037 AC-2: an error that is not a FileService refusal is not hidden', async () => {
  const host = fileServiceAgentHost({
    sessionIdOf: () => SESSION_ID,
    realCwd: async () => { throw new Error('disk gone'); },
    resolveDownload: async () => { throw new Error('disk gone'); },
    blockedPaths: () => [],
    inWsl: () => false,
  });
  await assert.rejects(host.folderOf('a1'), /disk gone/u);
  await assert.rejects(host.resolveFile('a1', 'plan.txt'), /disk gone/u);
});
