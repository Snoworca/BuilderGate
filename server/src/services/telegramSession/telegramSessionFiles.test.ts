// FR-TGS-007 AC-3, SEC-TGS-001: which files of a session folder may go to Telegram, with a real FileService and a temporary folder.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FileService } from '../FileService.js';
import { fileServiceAgentHost } from '../messenger/agentFiles.js';
import { createNodeBlobFs } from '../messenger/blobFs.js';
import { createTelegramSessionFiles } from './telegramSessionFiles.js';

function bound(t: TestContext) {
  const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'bg-telegram-files-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = path.join(root, 'work');
  mkdirSync(folder);
  const service = new FileService({
    getSession: (id: string): unknown => (id === 's' ? { id } : null), getPtyPid: () => null, getInitialCwd: () => folder, getCwdFilePath: () => null,
  } as never, { maxFileSize: 1024, maxDirectoryEntries: 100, blockedExtensions: ['.exe'], blockedPaths: ['.ssh'], cwdCacheTtlMs: 1000 });
  const files = createTelegramSessionFiles({
    fs: createNodeBlobFs(),
    host: fileServiceAgentHost({
      sessionIdOf: (key) => (key === 'a' ? 's' : undefined), realCwd: (id) => service.realCwd(id),
      resolveDownload: (id, given) => service.resolveDownload(id, given), blockedPaths: () => service.blockRules.blockedPaths, inWsl: () => false,
    }),
  });
  const put = (name: string, content: string | Uint8Array = 'x') => { mkdirSync(path.dirname(path.join(folder, name)), { recursive: true }); writeFileSync(path.join(folder, name), content); };
  const reason = async (given: string, key = 'a') => {
    const opened = await files.open(key, given);
    if (opened.ok) await opened.file.close();
    return opened.ok ? 'ok' : opened.reason;
  };
  return { root, folder, files, put, reason };
}

test('FR-TGS-007 AC-3: only the chosen types go, whatever a link to the file is called', async (t) => {
  const { folder, put, reason } = bound(t);
  for (const type of ['html', 'htm', 'pdf', 'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'md', 'txt', 'csv', 'docx', 'xlsx', 'pptx', 'PDF']) {
    put('a.' + type);
    assert.equal(await reason('a.' + type), 'ok', type);
  }
  for (const name of ['a.ts', 'a.zip', '.env', 'noending', 'a.pdf.js']) {
    put(name);
    assert.equal(await reason(name), 'TYPE', name);
  }
  symlinkSync(path.join(folder, '.env'), path.join(folder, 'report.pdf'));
  assert.equal(await reason('report.pdf'), 'TYPE');
});

test('FR-TGS-007 AC-3: a path or a link out of the folder and a blocked path are refused', async (t) => {
  const { root, folder, put, reason } = bound(t);
  writeFileSync(path.join(root, 'out.pdf'), 'x');
  symlinkSync(path.join(root, 'out.pdf'), path.join(folder, 'link.pdf'));
  put('.ssh/key.txt');
  for (const given of ['../out.pdf', path.join(root, 'out.pdf'), 'link.pdf', '.ssh/key.txt']) assert.equal(await reason(given), 'OUTSIDE', given);
  assert.equal(await reason('missing.pdf'), 'NOT_FOUND');
  mkdirSync(path.join(folder, 'dir.pdf'));
  assert.equal(await reason('dir.pdf'), 'NOT_FOUND');
  put('a.pdf');
  assert.equal(await reason('a.pdf', 'another session'), 'UNREADABLE');
  assert.equal(await reason('a\u0000.pdf'), 'UNREADABLE');
});

test('FR-TGS-007 AC-3: a file over 50 MB, an empty one and a text with a private key are refused', async (t) => {
  const { folder, put, reason } = bound(t);
  put('big.pdf');
  truncateSync(path.join(folder, 'big.pdf'), 50 * 1024 * 1024);
  assert.equal(await reason('big.pdf'), 'ok');
  truncateSync(path.join(folder, 'big.pdf'), 50 * 1024 * 1024 + 1);
  assert.equal(await reason('big.pdf'), 'TOO_LARGE');
  put('empty.txt', '');
  assert.equal(await reason('empty.txt'), 'EMPTY');
  const header = (kind: string) => ['-----BEGIN', `${kind}PRIVATE`, 'KEY-----'].join(' ');
  for (const [name, content] of [['a.md', header('')], ['a.html', '<pre>' + header('OPENSSH ')], ['a.csv', 'x'.repeat(100_000) + header('RSA ')], ['wide.txt', Buffer.from(header('EC '), 'utf16le')], ['putty.txt', ['PuTTY-User', 'Key', 'File-3: ssh-ed25519'].join('-')]] as const) {
    put(name, content);
    assert.equal(await reason(name), 'PRIVATE_KEY', name);
  }
  put('public.txt', '-----BEGIN PUBLIC KEY-----');
  assert.equal(await reason('public.txt'), 'ok');
});

test('FR-TGS-007 AC-3: what was checked is what is read, though the file is replaced or written over afterwards', async (t) => {
  const { root, folder, files, put } = bound(t);
  put('a.txt', 'checked');
  put('b.pdf', 'checked');
  const [text, document] = [await files.open('a', 'a.txt'), await files.open('a', 'b.pdf')];
  assert.ok(text.ok && document.ok);
  writeFileSync(path.join(folder, 'a.txt'), 'written over');
  writeFileSync(path.join(root, 'secret'), 'SECRET');
  renameSync(path.join(folder, 'b.pdf'), path.join(folder, 'old.pdf'));
  linkSync(path.join(root, 'secret'), path.join(folder, 'b.pdf'));
  assert.deepEqual([Buffer.from(await text.file.read()).toString(), Buffer.from(await document.file.read()).toString()], ['checked', 'checked']);
  assert.deepEqual([document.file.name, document.file.type, document.file.size, document.file.photo], ['b.pdf', 'application/pdf', 7, false]);
  await text.file.close();
  await document.file.close();
});
