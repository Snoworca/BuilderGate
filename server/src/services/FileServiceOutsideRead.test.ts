/**
 * SEC-FOP-003 (#320): with fileManager.allowOutsideSessionFiles on, a file outside the session
 * folder (and outside every worktree of its repository) is readable read-only; with it off, the
 * read paths answer OUTSIDE_SESSION_FOLDER. Writes and every other operation keep the session
 * folder boundary either way.
 *
 * server/src/test-runner.ts does not discover *.test.ts; run per-file with
 * `npx tsx --test src/services/FileServiceOutsideRead.test.ts` from server/.
 */

import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import fs from 'fs/promises';
import os from 'os';
import { FileService } from './FileService.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import type { FileManagerConfig } from '../types/file.types.js';

const SESSION_ID = 'session-outside-1';

const CONFIG: FileManagerConfig = {
  maxFileSize: 1024,
  maxDirectoryEntries: 10000,
  blockedExtensions: ['.exe'],
  blockedPaths: ['.ssh'],
  cwdCacheTtlMs: 60_000,
};

// A 1x1 PNG.
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a4c40000000049454e44ae426082', 'hex');

interface Fixture {
  root: string;
  session: string;
  elsewhere: string;
  service: (allowOutsideSessionFiles?: boolean) => FileService;
}

async function makeFixture(t: TestContext): Promise<Fixture> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'bg-outside-read-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const session = path.join(root, 'session');
  const elsewhere = path.join(root, 'elsewhere');
  await fs.mkdir(session);
  await fs.writeFile(path.join(session, 'README.md'), '# session\n');
  await fs.mkdir(path.join(elsewhere, '.ssh'), { recursive: true });
  await fs.writeFile(path.join(elsewhere, 'notes.md'), '# notes\n');
  await fs.writeFile(path.join(elsewhere, 'pixel.png'), PNG);
  await fs.writeFile(path.join(elsewhere, 'page.html'), '<p>page</p>');
  await fs.writeFile(path.join(elsewhere, 'tool.exe'), 'MZ');
  await fs.writeFile(path.join(elsewhere, 'big.md'), 'x'.repeat(2048));
  await fs.writeFile(path.join(elsewhere, '.ssh', 'key.md'), 'secret');
  const service = (allowOutsideSessionFiles?: boolean): FileService => new FileService({
    getSession: (id: string): unknown => (id === SESSION_ID ? { id } : null),
    getPtyPid: (): number | null => null,
    getInitialCwd: (): string | null => session,
    getCwdFilePath: (): string | null => null,
  }, allowOutsideSessionFiles === undefined ? CONFIG : { ...CONFIG, allowOutsideSessionFiles });
  return { root, session, elsewhere, service };
}

async function rejectsWith(promise: Promise<unknown>, code: ErrorCode): Promise<void> {
  await assert.rejects(promise, (err: unknown) => err instanceof AppError && err.code === code);
}

async function symlinkOrSkip(t: TestContext, target: string, link: string): Promise<boolean> {
  try {
    await fs.symlink(target, link, 'junction');
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('symlink needs privilege on this host (EPERM)');
      return false;
    }
    throw err;
  }
}

test('SEC-FOP-003 AC-2: with the setting on, stat, read, read-image, the MCP open check and the HTML view source reach a file outside the session folder and say so', async (t) => {
  const f = await makeFixture(t);
  const service = f.service(true);
  const notes = path.join(f.elsewhere, 'notes.md');
  const stat = await service.statPath(SESSION_ID, notes);
  assert.equal(stat.kind, 'file');
  assert.equal(stat.outside, true);
  assert.equal(stat.worktree, undefined);
  const read = await service.readFile(SESSION_ID, notes);
  assert.equal(read.content, '# notes\n');
  assert.equal(read.outside, true);
  const image = await service.readImageFile(SESSION_ID, path.join(f.elsewhere, 'pixel.png'));
  assert.equal(image.mimeType, 'image/png');
  assert.equal(image.outside, true);
  const opened = await service.inspectReadablePath(SESSION_ID, notes);
  assert.deepEqual([opened.isFile, opened.outside], [true, true]);
  assert.equal((await service.inspectReadablePath(SESSION_ID, path.join(f.elsewhere, 'missing.md'))).exists, false);
  const html = await service.resolveHtmlViewSource(SESSION_ID, path.join(f.elsewhere, 'page.html'));
  assert.equal(html.outside, true);
  // The relative spelling a terminal prints reaches it too.
  assert.equal((await service.readFile(SESSION_ID, '../elsewhere/notes.md')).outside, true);
});

test('SEC-FOP-003 AC-2: a file in the session folder carries no outside field, with the setting on or off', async (t) => {
  const f = await makeFixture(t);
  for (const allow of [true, false]) {
    const service = f.service(allow);
    assert.equal((await service.readFile(SESSION_ID, 'README.md')).outside, undefined);
    assert.equal((await service.statPath(SESSION_ID, 'README.md')).outside, undefined);
    assert.equal((await service.inspectReadablePath(SESSION_ID, 'README.md')).outside, undefined);
  }
});

test('SEC-FOP-003 AC-2: a ~ path outside the session folder is read against the home folder', async (t) => {
  const f = await makeFixture(t);
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = f.root;
  process.env.USERPROFILE = f.root;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal((await f.service(true).readFile(SESSION_ID, '~/elsewhere/notes.md')).content, '# notes\n');
  await rejectsWith(f.service(false).readFile(SESSION_ID, '~/elsewhere/notes.md'), ErrorCode.OUTSIDE_SESSION_FOLDER);
});

test('SEC-FOP-003 AC-2: with the setting on, a link in the session folder that leads outside reads as outside', async (t) => {
  const f = await makeFixture(t);
  if (!(await symlinkOrSkip(t, f.elsewhere, path.join(f.session, 'escape')))) return;
  const read = await f.service(true).readFile(SESSION_ID, 'escape/notes.md');
  assert.deepEqual([read.content, read.outside], ['# notes\n', true]);
});

test('SEC-FOP-003 AC-1: switching the setting with updateConfig applies to the next read', async (t) => {
  const f = await makeFixture(t);
  const service = f.service();
  const notes = path.join(f.elsewhere, 'notes.md');
  await rejectsWith(service.readFile(SESSION_ID, notes), ErrorCode.OUTSIDE_SESSION_FOLDER);
  service.updateConfig({ ...CONFIG, allowOutsideSessionFiles: true });
  assert.equal((await service.readFile(SESSION_ID, notes)).outside, true);
  service.updateConfig({ ...CONFIG, allowOutsideSessionFiles: false });
  await rejectsWith(service.readFile(SESSION_ID, notes), ErrorCode.OUTSIDE_SESSION_FOLDER);
});

test('SEC-FOP-003 AC-3: blocked paths, blocked extensions and the size limit still apply outside the session folder', async (t) => {
  const f = await makeFixture(t);
  const service = f.service(true);
  await rejectsWith(service.readFile(SESSION_ID, path.join(f.elsewhere, '.ssh', 'key.md')), ErrorCode.PATH_BLOCKED);
  await rejectsWith(service.statPath(SESSION_ID, path.join(f.elsewhere, '.ssh', 'key.md')), ErrorCode.PATH_BLOCKED);
  await rejectsWith(service.inspectReadablePath(SESSION_ID, path.join(f.elsewhere, '.ssh', 'key.md')), ErrorCode.PATH_BLOCKED);
  await rejectsWith(service.readFile(SESSION_ID, path.join(f.elsewhere, 'tool.exe')), ErrorCode.PATH_BLOCKED);
  await rejectsWith(service.readFile(SESSION_ID, path.join(f.elsewhere, 'big.md')), ErrorCode.FILE_TOO_LARGE);
});

test('SEC-FOP-003 AC-3: a link outside the session folder whose real place is a blocked folder is refused', async (t) => {
  const f = await makeFixture(t);
  if (!(await symlinkOrSkip(t, path.join(f.elsewhere, '.ssh'), path.join(f.elsewhere, 'keys')))) return;
  await rejectsWith(f.service(true).readFile(SESSION_ID, path.join(f.elsewhere, 'keys', 'key.md')), ErrorCode.PATH_BLOCKED);
});

test('SEC-FOP-003 AC-4: with the setting off, every read path answers 403 OUTSIDE_SESSION_FOLDER and names the setting', async (t) => {
  const f = await makeFixture(t);
  const service = f.service(false);
  const notes = path.join(f.elsewhere, 'notes.md');
  const attempts: Array<Promise<unknown>> = [
    service.statPath(SESSION_ID, notes),
    service.readFile(SESSION_ID, notes),
    service.readFile(SESSION_ID, '../elsewhere/notes.md'),
    service.readImageFile(SESSION_ID, path.join(f.elsewhere, 'pixel.png')),
    service.inspectReadablePath(SESSION_ID, notes),
    service.resolveHtmlViewSource(SESSION_ID, path.join(f.elsewhere, 'page.html')),
  ];
  for (const attempt of attempts) {
    await assert.rejects(attempt, (err: unknown) => {
      assert.ok(err instanceof AppError);
      assert.equal(err.code, ErrorCode.OUTSIDE_SESSION_FOLDER);
      assert.equal(err.statusCode, 403);
      assert.match(err.message, /Open files outside the session folder/);
      return true;
    });
  }
  // The default (no key in the configuration) is off.
  await rejectsWith(f.service().readFile(SESSION_ID, notes), ErrorCode.OUTSIDE_SESSION_FOLDER);
});

test('SEC-FOP-003 AC-4: with the setting off, a name in the session folder that a link takes outside stays PATH_TRAVERSAL', async (t) => {
  const f = await makeFixture(t);
  if (!(await symlinkOrSkip(t, f.elsewhere, path.join(f.session, 'escape')))) return;
  await rejectsWith(f.service(false).readFile(SESSION_ID, 'escape/notes.md'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(f.service(false).statPath(SESSION_ID, 'escape/notes.md'), ErrorCode.PATH_TRAVERSAL);
});

test('SEC-FOP-003 AC-5: with the setting on, writes, listing, search, download and file operations outside keep the session folder boundary', async (t) => {
  const f = await makeFixture(t);
  const service = f.service(true);
  const notes = path.join(f.elsewhere, 'notes.md');
  await rejectsWith(service.writeFile(SESSION_ID, notes, 'overwritten'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.writeFileCreatingDirectories(SESSION_ID, path.join(f.elsewhere, 'new', 'a.md'), 'x'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.inspectPath(SESSION_ID, notes), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.listDirectory(SESSION_ID, f.elsewhere), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.resolveSearchRoot(SESSION_ID, f.elsewhere), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.resolveDownload(SESSION_ID, notes), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.copyFile(SESSION_ID, notes, 'copy.md'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.moveFile(SESSION_ID, notes, 'moved.md'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.deleteFile(SESSION_ID, notes), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.createDirectory(SESSION_ID, f.elsewhere, 'made'), ErrorCode.PATH_TRAVERSAL);
  await rejectsWith(service.createFile(SESSION_ID, f.elsewhere, 'made.md'), ErrorCode.PATH_TRAVERSAL);
  assert.equal(await fs.readFile(notes, 'utf8'), '# notes\n');
  assert.deepEqual((await fs.readdir(f.elsewhere)).sort(), ['.ssh', 'big.md', 'notes.md', 'page.html', 'pixel.png', 'tool.exe']);
  assert.deepEqual(await fs.readdir(f.session), ['README.md']);
});

test('SEC-FOP-003 AC-6: an HTML view of a file outside the session folder is scoped to that file\'s folder', async (t) => {
  const f = await makeFixture(t);
  const service = f.service(true);
  const html = await service.resolveHtmlViewSource(SESSION_ID, path.join(f.elsewhere, 'page.html'));
  assert.equal(html.root, f.elsewhere);
  assert.equal(html.path, path.join(f.elsewhere, 'page.html'));
});
