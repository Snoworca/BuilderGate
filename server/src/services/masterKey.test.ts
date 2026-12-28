// SEC-BGSTAB-007 (#506): the master key is a random file beside the config, read in one place.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { CryptoService } from './CryptoService.js';
import { MasterKeyError, legacyMasterKeySource, masterKeyPathFor, openInstallationCrypto } from './masterKey.js';

function tempInstall(t: { after(fn: () => void): void }): { dir: string; configPath: string; keyPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-master-key-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json5');
  return { dir, configPath, keyPath: masterKeyPathFor(configPath) };
}

const legacy = new CryptoService(legacyMasterKeySource());

function writeConfig(configPath: string, password: string, jwtSecret = ''): void {
  fs.writeFileSync(configPath, `{\n  // kept\n  auth: {\n    password: "${password}",\n    jwtSecret: "${jwtSecret}",\n  },\n}\n`);
}

test('SEC-BGSTAB-007 AC-1: a new installation gets a random key beside its config that the host facts do not open', (t) => {
  const first = tempInstall(t);
  const second = tempInstall(t);
  assert.equal(path.dirname(first.keyPath), first.dir);
  const sealed = openInstallationCrypto(first.configPath).encrypt('a stored secret');
  assert.throws(() => legacy.decrypt(sealed), /Decryption failed/);
  assert.equal(openInstallationCrypto(first.configPath).decrypt(sealed), 'a stored secret', 'the next start reads the same key');
  assert.throws(() => openInstallationCrypto(second.configPath).decrypt(sealed), /Decryption failed/, 'another installation has another key');
  assert.deepEqual(fs.readdirSync(first.dir), [path.basename(first.keyPath)], 'no temporary file stays');
});

test('SEC-BGSTAB-012 AC-1: the master key file is created 0600', { skip: process.platform === 'win32' }, (t) => {
  const { configPath, keyPath } = tempInstall(t);
  openInstallationCrypto(configPath);
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
});

test('SEC-BGSTAB-012 AC-2: a widened master key file is narrowed at the next start', { skip: process.platform === 'win32' }, (t) => {
  const { configPath, keyPath } = tempInstall(t);
  openInstallationCrypto(configPath);
  fs.chmodSync(keyPath, 0o644);
  openInstallationCrypto(configPath);
  assert.equal(fs.statSync(keyPath).mode & 0o777, 0o600);
});

test('SEC-BGSTAB-007 AC-2: a value sealed with the old key still opens, and new values use the new key', (t) => {
  const { configPath } = tempInstall(t);
  writeConfig(configPath, legacy.encrypt('old password'));
  const crypto = openInstallationCrypto(configPath);
  assert.equal(crypto.decrypt(legacy.encrypt('old value')), 'old value');
  assert.throws(() => legacy.decrypt(crypto.encrypt('new value')), /Decryption failed/);
});

test('SEC-BGSTAB-007 AC-1: processes that start together end up with one key', async (t) => {
  const { dir, configPath } = tempInstall(t);
  const script = `
    const { openInstallationCrypto } = await import(${JSON.stringify(new URL('./masterKey.ts', import.meta.url).href)});
    process.stdout.write(openInstallationCrypto(${JSON.stringify(configPath)}).encrypt('from a peer'));
  `;
  const sealed = await Promise.all(Array.from({ length: 6 }, () => new Promise<string>((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(err))));
  })));
  const crypto = openInstallationCrypto(configPath);
  for (const value of sealed) assert.equal(crypto.decrypt(value), 'from a peer');
  assert.equal(fs.readdirSync(dir).length, 1, pathToFileURL(dir).href);
});

test('SEC-BGSTAB-007 AC-5: a missing key is named and no other key takes its place', (t) => {
  const { configPath, keyPath } = tempInstall(t);
  writeConfig(configPath, openInstallationCrypto(configPath).encrypt('pw'));
  const before = fs.readFileSync(configPath);
  fs.rmSync(keyPath);
  assert.throws(() => openInstallationCrypto(configPath), (error: unknown) => error instanceof MasterKeyError
    && error.message.includes(keyPath) && /missing/i.test(error.message));
  assert.equal(fs.existsSync(keyPath), false);
  assert.deepEqual(fs.readFileSync(configPath), before);
});

test('SEC-BGSTAB-007 AC-5: a key of another installation is named as the cause and nothing is written', (t) => {
  const { configPath, keyPath } = tempInstall(t);
  const other = tempInstall(t);
  writeConfig(configPath, openInstallationCrypto(configPath).encrypt('pw'));
  openInstallationCrypto(other.configPath);
  fs.copyFileSync(other.keyPath, keyPath);
  const before = [fs.readFileSync(configPath), fs.readFileSync(keyPath)];
  assert.throws(() => openInstallationCrypto(configPath), (error: unknown) => error instanceof MasterKeyError
    && error.message.includes(keyPath) && /does not open/i.test(error.message));
  assert.deepEqual([fs.readFileSync(configPath), fs.readFileSync(keyPath)], before);
});

test('SEC-BGSTAB-007 AC-5: a damaged key file is reported, not replaced', (t) => {
  const { configPath, keyPath } = tempInstall(t);
  for (const damaged of ['', 'short', 'z'.repeat(64)]) {
    fs.writeFileSync(keyPath, damaged);
    assert.throws(() => openInstallationCrypto(configPath), (error: unknown) => error instanceof MasterKeyError && error.message.includes(keyPath));
    assert.equal(fs.readFileSync(keyPath, 'utf8'), damaged);
  }
});

test('SEC-BGSTAB-007 AC-5: a new password with an empty session secret starts over after the key is lost', (t) => {
  const { configPath, keyPath } = tempInstall(t);
  writeConfig(configPath, openInstallationCrypto(configPath).encrypt('pw'));
  fs.rmSync(keyPath);
  writeConfig(configPath, 'a new password');
  const crypto = openInstallationCrypto(configPath);
  assert.equal(crypto.decrypt(crypto.encrypt('x')), 'x');
});
