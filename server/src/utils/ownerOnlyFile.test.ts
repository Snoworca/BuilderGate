import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { removeAbandonedTempFilesSync, restrictToOwnerSync, warnIfOthersCanRead, writeOwnerOnlyFileSync } from './ownerOnlyFile.js';

const POSIX = process.platform !== 'win32';

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-owner-only-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('SEC-BGSTAB-012 AC-1: the file and the temp file before it are created with mode 0600', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'secret.txt');
  const modes: unknown[] = [];
  const original = fs.openSync;
  t.mock.method(fs, 'openSync', ((target: fs.PathLike, flags: string, mode?: fs.Mode) => {
    modes.push(mode);
    return original(target, flags, mode);
  }) as typeof fs.openSync);

  writeOwnerOnlyFileSync(file, 'value');

  assert.deepEqual(modes, [0o600]);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'value');
  if (POSIX) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('SEC-BGSTAB-012 AC-1: a wider file is replaced by an owner-only one and no temp file stays', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'secret.bin');
  fs.writeFileSync(file, 'old', { mode: 0o644 });

  writeOwnerOnlyFileSync(file, Buffer.from([1, 2, 3]));

  assert.deepEqual([...fs.readFileSync(file)], [1, 2, 3]);
  assert.deepEqual(fs.readdirSync(dir), ['secret.bin']);
  if (POSIX) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('SEC-BGSTAB-013 AC-3: a failed write keeps the previous file and removes its temp file', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json5');
  fs.writeFileSync(file, 'previous');
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('no space'), { code: 'ENOSPC' }); });

  assert.throws(() => writeOwnerOnlyFileSync(file, 'next'), /no space/);

  assert.equal(fs.readFileSync(file, 'utf-8'), 'previous');
  assert.deepEqual(fs.readdirSync(dir), ['config.json5']);
});

test('SEC-BGSTAB-012 AC-1: a rename refused for a moment is tried again', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json5');
  const original = fs.renameSync;
  let calls = 0;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error('held open'), { code: 'EPERM' });
    original(from, to);
  });

  writeOwnerOnlyFileSync(file, 'next');

  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(file, 'utf-8'), 'next');
});

function refuseRename(t: TestContext, code: string): void {
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error(`refused: ${code}`), { code }); });
}

test('SEC-BGSTAB-012 AC-4: on POSIX a file that is a mount point of its own is written in place', (t) => {
  refuseRename(t, 'EBUSY');
  for (const [previous, next] of [['short', 'a longer text'], ['a much longer text than the next', 'next']]) {
    const dir = tempDir(t);
    const file = path.join(dir, 'config.json5');
    fs.writeFileSync(file, previous);
    const { ino } = fs.statSync(file, { bigint: true });

    writeOwnerOnlyFileSync(file, next, 'linux');

    assert.equal(fs.readFileSync(file, 'utf-8'), next, 'nothing of the previous text is left behind it');
    assert.equal(fs.statSync(file, { bigint: true }).ino, ino, 'the same file, which is the mounted one');
    assert.deepEqual(fs.readdirSync(dir), ['config.json5']);
  }
});

test('SEC-BGSTAB-012 AC-4: a file held open on Windows, and any other refusal, still leaves the previous file', (t) => {
  for (const [code, platform] of [['EBUSY', 'win32'], ['EPERM', 'win32'], ['EPERM', 'linux'], ['EACCES', 'linux'], ['ENOSPC', 'linux']] as const) {
    const dir = tempDir(t);
    const file = path.join(dir, 'config.json5');
    fs.writeFileSync(file, 'previous');
    refuseRename(t, code);
    assert.throws(() => writeOwnerOnlyFileSync(file, 'next', platform), { code }, `${code} on ${platform}`);
    t.mock.restoreAll();
    assert.equal(fs.readFileSync(file, 'utf-8'), 'previous', `${code} on ${platform}`);
    assert.deepEqual(fs.readdirSync(dir), ['config.json5']);
  }
});

test('SEC-BGSTAB-012 AC-1: a symbolic link stays a link and its target is replaced', { skip: !POSIX }, (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'real.json5');
  const link = path.join(dir, 'config.json5');
  fs.writeFileSync(target, 'old');
  fs.symlinkSync(target, link);

  writeOwnerOnlyFileSync(link, 'new');

  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf-8'), 'new');
});

test('SEC-BGSTAB-012 AC-2: a file others can read becomes 0600', (t) => {
  const file = path.join(tempDir(t), 'config.json5');
  fs.writeFileSync(file, 'x', { mode: 0o644 });
  const changed: Array<[string, number]> = [];
  restrictToOwnerSync(file, {
    platform: 'linux',
    statSync: () => ({ mode: 0o100644 }),
    chmodSync: (target, mode) => { changed.push([target, mode]); },
  });
  assert.deepEqual(changed, [[file, 0o600]]);
  if (POSIX) {
    restrictToOwnerSync(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

test('SEC-BGSTAB-012 AC-2: an owner-only file, a missing file and Windows are left alone', (t) => {
  const file = path.join(tempDir(t), 'config.json5');
  const chmodSync = (): void => { assert.fail('chmod is not expected'); };
  restrictToOwnerSync(file, { platform: 'linux', statSync: () => ({ mode: 0o100600 }), chmodSync });
  restrictToOwnerSync(file, { platform: 'win32', statSync: () => ({ mode: 0o100666 }), chmodSync });
  restrictToOwnerSync(file, {
    platform: 'linux',
    statSync: () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }); },
    chmodSync,
  });
});

test('SEC-BGSTAB-012 AC-3: a refused chmod is a warning that names the file, not an error', (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warnings.push(line); });
  restrictToOwnerSync('/srv/config.json5', {
    platform: 'linux',
    statSync: () => ({ mode: 0o100644 }),
    chmodSync: () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); },
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /\/srv\/config\.json5/);
  assert.match(warnings[0], /EPERM/);
});

test('SEC-BGSTAB-013 AC-1: temp files of writes that were cut short are removed, those of a running process are not', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'config.json5');
  const uuid = '01234567-89ab-cdef-0123-456789abcdef';
  const gone = [`config.json5.4001.${uuid}.tmp`, `config.json5.${process.pid}.${uuid}.tmp`];
  const kept = ['config.json5', `config.json5.4002.${uuid}.tmp`, `config.json5.bak.4001.${uuid}.tmp`, `other.json5.4001.${uuid}.tmp`, 'config.json5.1.cut.tmp', `config.json5.4001.${uuid}.tmp.txt`];
  for (const name of [...gone, ...kept]) fs.writeFileSync(path.join(dir, name), 'x');
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warnings.push(line); });

  removeAbandonedTempFilesSync(file, (pid) => pid === 4002 || pid === process.pid);

  assert.deepEqual(fs.readdirSync(dir).sort(), [...kept].sort());
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(`config.json5.4002.${uuid}.tmp`), 'the one that stays is named');
});

test('SEC-BGSTAB-013 AC-1: a temp file that cannot be removed is a warning, and a missing folder is nothing', (t) => {
  const dir = tempDir(t);
  const stuck = `config.json5.4001.01234567-89ab-cdef-0123-456789abcdef.tmp`;
  fs.mkdirSync(path.join(dir, stuck, 'inside'), { recursive: true });
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warnings.push(line); });
  removeAbandonedTempFilesSync(path.join(dir, 'config.json5'), () => false);
  assert.equal(warnings.length, 1);
  assert.ok(warnings[0].includes(stuck));
  removeAbandonedTempFilesSync(path.join(dir, 'not here', 'config.json5'), () => false);
  assert.equal(warnings.length, 1);
});

test('SEC-BGSTAB-012 AC-2: a key others can read is named and its mode stays', (t) => {
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (line: string) => { warnings.push(line); });
  const look = (mode: number, platform: NodeJS.Platform = 'linux') => {
    warnings.length = 0;
    warnIfOthersCanRead('/etc/ssl/private/key.pem', { platform, statSync: () => ({ mode }) });
    return warnings.join('\n');
  };
  assert.match(look(0o100644), /\/etc\/ssl\/private\/key\.pem.*every account.*0644/);
  assert.match(look(0o100640), /\/etc\/ssl\/private\/key\.pem.*its group.*0640/);
  for (const quiet of [look(0o100600), look(0o100400), look(0o100611), look(0o100666, 'win32')]) assert.equal(quiet, '');
});
