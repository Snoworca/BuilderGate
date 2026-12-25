// @req FR-MSG-037 AC-2 AC-3 FR-MSG-038 AC-1 AC-4 AC-5 AC-6 AC-7
// Agent files on the memory file system: the files an agent sends from its session folder and the folder it saves room
// files into. No disk, no session, no clock: the session folder comes from a fake host, the bytes from a memory BlobFs.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createMemoryBlobFs, type MemoryBlobFs } from './blobFsMemory.js';
import type { BlobFs } from './blobFs.js';
import { agentReadableFile, downloadDirectory, downloadName, saveAgentFile, type AgentFileHost } from './agentFiles.js';
import { isPathBlocked } from '../../utils/pathValidator.js';

const FOLDER = path.resolve('/work/a1');
const OTHER = path.resolve('/work/a2');

async function disk(): Promise<MemoryBlobFs> {
  const fs = createMemoryBlobFs({ now: () => 0 });
  await fs.mkdir(FOLDER);
  await fs.mkdir(OTHER);
  await fs.writeFile(path.join(FOLDER, 'plan.txt'), 'the plan');
  await fs.writeFile(path.join(OTHER, 'secret.txt'), 'not yours');
  return fs;
}

/** FileService's default blockedPaths (configTemplate). */
const BLOCKED_PATHS = ['.ssh', '.gnupg', '.aws'];

/** Like FileService.resolveDownload, minus its folder rule, so the rule of agentFiles is what a test sees. */
function hostOn(fs: MemoryBlobFs): AgentFileHost {
  return {
    folderOf: async (sessionKey) => (sessionKey === 'a1' ? FOLDER : null),
    isBlockedFolder: (folder) => isPathBlocked(folder, BLOCKED_PATHS),
    inWsl: () => false,
    resolveFile: async (_sessionKey, filePath) => {
      const real = await fs.realpath(path.resolve(FOLDER, filePath));
      return real === null ? { ok: false, code: 'PATH_NOT_FOUND' } : { ok: true, path: real };
    },
  };
}

/** The code of a refusal, or 'ok'. */
const codeOf = (result: { ok: true } | { ok: false; code: string }) => (result.ok ? 'ok' : result.code);

async function* bytesOf(text: string): AsyncGenerator<Uint8Array> { yield Buffer.from(text); }

test('FR-MSG-037 AC-2 AC-3: a file in the session folder is read by its real path and named by its base name', async () => {
  const fs = await disk();
  const found = await agentReadableFile({ fs, host: hostOn(fs) }, 'a1', 'plan.txt');
  assert.deepEqual(found, { ok: true, path: path.join(FOLDER, 'plan.txt'), name: 'plan.txt', size: 8 });
});

test('FR-MSG-037 AC-2: a path outside the session folder is refused, by .. and through a link', async () => {
  const fs = await disk();
  const deps = { fs, host: hostOn(fs) };
  assert.equal(codeOf(await agentReadableFile(deps, 'a1', '../a2/secret.txt')), 'OUTSIDE_SESSION_FOLDER');
  fs.symlink(path.join(FOLDER, 'link.txt'), path.join(OTHER, 'secret.txt'));
  assert.equal(codeOf(await agentReadableFile(deps, 'a1', 'link.txt')), 'OUTSIDE_SESSION_FOLDER');
  assert.equal(codeOf(await agentReadableFile(deps, 'a1', 'missing.txt')), 'PATH_NOT_FOUND');
  assert.equal(codeOf(await agentReadableFile(deps, 'zz', 'plan.txt')), 'SESSION_NOT_FOUND');
});

test('FR-MSG-037 AC-3: only a regular file is taken', async () => {
  const fs = await disk();
  await fs.mkdir(path.join(FOLDER, 'sub'));
  assert.equal(codeOf(await agentReadableFile({ fs, host: hostOn(fs) }, 'a1', 'sub')), 'NOT_A_FILE');
});

test('FR-MSG-038 AC-4: with no folder named, files go to downloads under the session folder, made when missing', async () => {
  const fs = await disk();
  const made = await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER });
  assert.deepEqual(made, { ok: true, dir: path.join(FOLDER, 'downloads') });
  assert.equal((await fs.lstat(path.join(FOLDER, 'downloads')))?.kind, 'directory');
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER }), made, 'an existing downloads folder is used as it is');
});

test('FR-MSG-038 AC-5: dir is a relative folder inside the session folder; one that escapes it is refused', async () => {
  const fs = await disk();
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, dir: 'in/box' }), { ok: true, dir: path.join(FOLDER, 'in', 'box') });
  for (const dir of ['..', '../a2', 'in/../../a2', '/etc', 'C:/Windows']) {
    assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, dir })), 'OUTSIDE_SESSION_FOLDER', dir);
  }
  fs.symlink(path.join(FOLDER, 'out'), OTHER);
  assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, dir: 'out/x' })), 'OUTSIDE_SESSION_FOLDER', 'a link out of the folder');
  assert.equal((await fs.lstat(path.join(OTHER, 'x'))), null, 'nothing was made through the link');
  assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, dir: 'con' })), 'VALIDATION_ERROR', 'a reserved device name');
  assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, dir: 5 })), 'VALIDATION_ERROR');
});

test('FR-MSG-038 AC-5: dir spelled with ./, a trailing slash or . segments is the same relative folder; . is the base folder', async () => {
  const fs = await disk();
  const deps = { fs, host: hostOn(fs) };
  const inbox = path.join(FOLDER, 'inbox');
  const inBox = path.join(FOLDER, 'in', 'box');
  for (const [dir, want] of [['./inbox', inbox], ['inbox/', inbox], ['.\\inbox', inbox], ['in/./box', inBox], ['./in/box/', inBox], ['in//box', inBox]]) {
    assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir }), { ok: true, dir: want }, dir);
  }
  for (const dir of ['.', './', './.']) {
    assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir }), { ok: true, dir: FOLDER }, dir);
  }
  const shared = path.resolve('/shared/agents');
  assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, agentDownloadDir: shared, dir: '.' }), { ok: true, dir: shared });
  assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, agentDownloadDir: shared, dir: './x/' }), { ok: true, dir: path.join(shared, 'x') });
  for (const dir of ['./..', './../a2', 'in/./../../a2', '/./etc']) {
    assert.equal(codeOf(await downloadDirectory(deps, { folder: FOLDER, dir })), 'OUTSIDE_SESSION_FOLDER', dir);
  }
  for (const dir of ['./con', 'in/./con/']) {
    assert.equal(codeOf(await downloadDirectory(deps, { folder: FOLDER, dir })), 'VALIDATION_ERROR', dir);
  }
  assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir: './.ssh' }), { ok: false, code: 'PATH_BLOCKED', dir: './.ssh' });
});

test('FR-MSG-038 AC-5: a dir on the FileService blocked list is refused PATH_BLOCKED and nothing is made', async () => {
  const fs = await disk();
  const deps = { fs, host: hostOn(fs) };
  for (const dir of ['.ssh', 'keys/.ssh', '.aws/x', '.gnupg']) {
    assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir }), { ok: false, code: 'PATH_BLOCKED', dir }, dir);
  }
  assert.equal(await fs.lstat(path.join(FOLDER, '.ssh')), null, 'no blocked folder was made');
  assert.equal(await fs.lstat(path.join(FOLDER, 'keys')), null, 'no folder on the way to a blocked one was made');
  await fs.mkdir(path.join(FOLDER, '.ssh'));
  fs.symlink(path.join(FOLDER, 'keys'), path.join(FOLDER, '.ssh'));
  assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir: 'keys' }), { ok: false, code: 'PATH_BLOCKED', dir: 'keys' },
    'a link whose real folder is blocked');
  assert.deepEqual(await downloadDirectory(deps, { folder: FOLDER, dir: 'inbox' }), { ok: true, dir: path.join(FOLDER, 'inbox') });
});

test('FR-MSG-038 AC-6: agentDownloadDir, when set, is the folder for every session, made when missing', async () => {
  const fs = await disk();
  const shared = path.resolve('/shared/agents');
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, agentDownloadDir: shared }), { ok: true, dir: shared });
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: OTHER, agentDownloadDir: shared }), { ok: true, dir: shared });
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, agentDownloadDir: shared, dir: 'x' }), { ok: true, dir: path.join(shared, 'x') });
  assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, agentDownloadDir: shared, dir: '../a' })), 'OUTSIDE_SESSION_FOLDER');
});

test('FR-MSG-038 AC-7: a received name is cleaned and the reserved-name rule of uploadTemp.ts applies', () => {
  assert.equal(downloadName('report.pdf'), 'report.pdf');
  assert.equal(downloadName('a\u202eb/c\\d.txt'), 'abcd.txt', 'bidi controls and both separators go');
  assert.equal(downloadName('notes.txt. '), 'notes.txt', 'a trailing dot or space goes');
  assert.equal(downloadName('a:b.txt'), 'a_b.txt', 'no drive or stream name');
  assert.equal(downloadName('CON.txt'), '_CON.txt', 'a Windows device name gets a leading underscore');
  assert.equal(downloadName('.bgupload-0123456789abcdef.part'), '_.bgupload-0123456789abcdef.part', 'never an upload temp name');
  assert.equal(downloadName('..'), 'file');
  assert.equal(downloadName('\u0000'), 'file');
});

test('FR-MSG-038 AC-1 AC-7: a received name keeps no character Windows refuses in a file name', () => {
  assert.equal(downloadName('what?.txt'), 'what_.txt');
  assert.equal(downloadName('say "hi".md'), 'say _hi_.md');
  assert.equal(downloadName('a*b.log'), 'a_b.log');
  assert.equal(downloadName('x<y>.txt'), 'x_y_.txt');
  assert.equal(downloadName('a|b.txt'), 'a_b.txt');
});

test('FR-MSG-038 AC-7: an existing file is kept; the copy takes name (2).ext, then name (3).ext', async () => {
  const fs = await disk();
  const dir = path.join(FOLDER, 'downloads');
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, 'plan.txt'), 'mine');
  const second = await saveAgentFile({ fs }, { dir, name: 'plan.txt', read: () => bytesOf('first copy') });
  assert.deepEqual(second, { ok: true, path: path.join(dir, 'plan (2).txt'), size: 10 });
  const third = await saveAgentFile({ fs }, { dir, name: 'plan.txt', read: () => bytesOf('second copy') });
  assert.deepEqual(third, { ok: true, path: path.join(dir, 'plan (3).txt'), size: 11 });
  assert.equal(await fs.readFile(path.join(dir, 'plan.txt')), 'mine', 'the existing file is untouched');
  assert.equal(await fs.readFile(path.join(dir, 'plan (2).txt')), 'first copy');
  const bare = await saveAgentFile({ fs }, { dir, name: 'Makefile', read: () => bytesOf('x') });
  assert.equal(bare.ok && path.basename(bare.path), 'Makefile');
  const again = await saveAgentFile({ fs }, { dir, name: 'Makefile', read: () => bytesOf('y') });
  assert.equal(again.ok && path.basename(again.path), 'Makefile (2)');
});

test('FR-MSG-038 AC-7: a link at the name is neither followed nor replaced', async () => {
  const fs = await disk();
  const dir = path.join(FOLDER, 'downloads');
  await fs.mkdir(dir);
  fs.symlink(path.join(dir, 'secret.txt'), path.join(OTHER, 'secret.txt'));
  const saved = await saveAgentFile({ fs }, { dir, name: 'secret.txt', read: () => bytesOf('room file') });
  assert.equal(saved.ok && path.basename(saved.path), 'secret (2).txt');
  assert.equal(await fs.readFile(path.join(OTHER, 'secret.txt')), 'not yours', 'the link target is untouched');
});

test('FR-MSG-038 AC-7: a copy that breaks leaves no half file', async () => {
  const fs = await disk();
  const dir = path.join(FOLDER, 'downloads');
  await fs.mkdir(dir);
  async function* broken(): AsyncGenerator<Uint8Array> { yield Buffer.from('half'); throw new Error('source broke'); }
  const saved = await saveAgentFile({ fs }, { dir, name: 'half.bin', read: broken });
  assert.equal(saved.ok, false);
  assert.equal(saved.ok === false && saved.code, 'SAVE_FAILED');
  assert.deepEqual(await fs.readdir(dir), []);
});

test('FR-MSG-038 AC-7: a long name is cut to fit a file name, on a character boundary, keeping its extension', () => {
  const korean = downloadName('가'.repeat(100) + '.txt');
  assert.equal(Buffer.byteLength(korean) <= 240, true, `${Buffer.byteLength(korean)} bytes`);
  assert.match(korean, /^가+\.txt$/u, 'whole characters and the extension');
  const ascii = downloadName('a'.repeat(251) + '.txt');
  assert.equal(Buffer.byteLength(ascii) <= 240, true, `${Buffer.byteLength(ascii)} bytes`);
  assert.match(ascii, /^a+\.txt$/u);
  const absurd = downloadName('a.' + 'b'.repeat(300));
  assert.equal(Buffer.byteLength(absurd) <= 240, true, 'an absurd extension is cut too');
  assert.equal(downloadName('report.pdf'), 'report.pdf', 'a short name is kept as it is');
});

test('FR-MSG-038 AC-7: the numbered copy of a long name still fits in a 255-byte file name', async () => {
  const fs = await disk();
  const dir = path.join(FOLDER, 'downloads');
  await fs.mkdir(dir);
  const name = downloadName('a'.repeat(251) + '.txt');
  const first = await saveAgentFile({ fs }, { dir, name, read: () => bytesOf('x') });
  const second = await saveAgentFile({ fs }, { dir, name, read: () => bytesOf('y') });
  assert.equal(first.ok && second.ok, true);
  const copy = second.ok ? path.basename(second.path) : '';
  assert.equal(copy.endsWith(' (2).txt'), true, copy);
  assert.equal(Buffer.byteLength(copy) <= 255, true, `${Buffer.byteLength(copy)} bytes`);
});

test('FR-MSG-038 AC-1 AC-7: a disk that refuses the new file is answered SAVE_FAILED, not thrown', async () => {
  for (const code of ['ENAMETOOLONG', 'EACCES']) {
    const refusing: Pick<BlobFs, 'createExclusive' | 'unlink'> = {
      createExclusive: async () => { throw Object.assign(new Error(code), { code }); },
      unlink: async () => {},
    };
    const saved = await saveAgentFile({ fs: refusing }, { dir: FOLDER, name: 'plan.txt', read: () => bytesOf('x') });
    assert.deepEqual(saved, { ok: false, code: 'SAVE_FAILED' }, code);
  }
});

test('FR-MSG-038 AC-7: an error without a disk error code is not answered SAVE_FAILED; it propagates', async () => {
  const broken: Pick<BlobFs, 'createExclusive' | 'unlink'> = {
    createExclusive: async () => { throw new TypeError('a bug, not a disk refusal'); },
    unlink: async () => {},
  };
  await assert.rejects(saveAgentFile({ fs: broken }, { dir: FOLDER, name: 'plan.txt', read: () => bytesOf('x') }), /a bug, not a disk refusal/u);
});

test('FR-MSG-038 AC-4 AC-6: a folder the disk will not make is answered, not thrown', async () => {
  const fs = await disk();
  const shared = path.resolve('/shared/agents');
  const restore = fs.failOn('mkdir', () => true);
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER }), { ok: false, code: 'SAVE_FAILED', dir: path.join(FOLDER, 'downloads') });
  assert.deepEqual(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, agentDownloadDir: shared }), { ok: false, code: 'SAVE_FAILED', dir: shared });
  restore();
  await fs.writeFile(path.resolve('/shared'), 'a file in the way');
  assert.equal(codeOf(await downloadDirectory({ fs, host: hostOn(fs) }, { folder: FOLDER, agentDownloadDir: shared })), 'NOT_A_DIRECTORY');
});
