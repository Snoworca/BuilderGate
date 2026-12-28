// SEC-BGSTAB-012 (#518), SEC-BGSTAB-007 (#506): the services that write a secret file, one by one.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { CryptoService } from './CryptoService.js';
import { runDaemonTotpPreflight } from './daemonTotpPreflight.js';
import { legacyMasterKeySource, masterKeyPathFor, openInstallationCrypto } from './masterKey.js';
import { SSLService } from './SSLService.js';
import { TOTPService } from './TOTPService.js';

const POSIX_ONLY = { skip: process.platform === 'win32' };
const modeOf = (file: string): number => fs.statSync(file).mode & 0o777;
const legacy = new CryptoService(legacyMasterKeySource());

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-secret-files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sslServiceAt(serverRoot: string, files: { certPath: string; keyPath: string } = { certPath: '', keyPath: '' }): SSLService {
  const previous = process.env.BUILDERGATE_SERVER_ROOT;
  process.env.BUILDERGATE_SERVER_ROOT = serverRoot;
  try {
    return new SSLService({ ...files, caPath: '' });
  } finally {
    if (previous === undefined) delete process.env.BUILDERGATE_SERVER_ROOT;
    else process.env.BUILDERGATE_SERVER_ROOT = previous;
  }
}

const configText = (extra = ''): string => `{
  server: { port: 2002 },
  session: { idleDelayMs: 200 },
  pty: {},
  auth: { password: "", jwtSecret: "" },${extra}
}
`;

test('SEC-BGSTAB-012 AC-1 AC-2: the self-signed private key is 0600 when made and narrowed when found wider', POSIX_ONLY, async (t) => {
  const root = tempDir(t);
  const made = await sslServiceAt(root).loadCertificates();
  const keyPath = path.join(root, 'certs', fs.readdirSync(path.join(root, 'certs')).find((name) => fs.readFileSync(path.join(root, 'certs', name), 'utf8').includes('PRIVATE KEY'))!);
  assert.equal(modeOf(keyPath), 0o600);
  fs.chmodSync(keyPath, 0o644);
  const again = await sslServiceAt(root).loadCertificates();
  assert.equal(again.key, made.key, 'the same key is used');
  assert.equal(modeOf(keyPath), 0o600);
});

test('SEC-BGSTAB-012 AC-2: a private key outside the server folder keeps its mode, also behind a link, and the log names it', POSIX_ONLY, async (t) => {
  const own = tempDir(t);
  await sslServiceAt(own).loadCertificates();
  const elsewhere = tempDir(t);
  for (const name of fs.readdirSync(path.join(own, 'certs'))) fs.copyFileSync(path.join(own, 'certs', name), path.join(elsewhere, name));
  const [keyName, certName] = ['PRIVATE KEY', 'BEGIN CERTIFICATE'].map((mark) => fs.readdirSync(elsewhere).find((name) => fs.readFileSync(path.join(elsewhere, name), 'utf8').includes(mark))!);
  const keyPath = path.join(elsewhere, keyName);
  const root = tempDir(t);
  const link = path.join(root, 'key.pem');
  fs.symlinkSync(keyPath, link);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
  for (const configured of [keyPath, link]) {
    warnings.length = 0;
    fs.chmodSync(keyPath, 0o644);
    await sslServiceAt(root, { certPath: path.join(elsewhere, certName), keyPath: configured }).loadCertificates();
    assert.equal(modeOf(keyPath), 0o644, configured);
    assert.equal(warnings.filter((line) => line.includes(configured) && /every account/.test(line)).length, 1, warnings.join('\n'));
  }
});

test('SEC-BGSTAB-012 AC-1: a saved setting leaves the config and its backup 0600', POSIX_ONLY, (t) => {
  const configPath = path.join(tempDir(t), 'config.json5');
  fs.writeFileSync(configPath, configText(), { mode: 0o644 });
  new ConfigFileRepository(configPath, 'linux').persistAuthSecrets({ authJwtSecret: 'x' });
  assert.equal(modeOf(configPath), 0o600);
  assert.equal(modeOf(`${configPath}.bak`), 0o600);
});

test('SEC-BGSTAB-013 AC-3: a setting that cannot be saved leaves the config as it was', (t) => {
  const configPath = path.join(tempDir(t), 'config.json5');
  fs.writeFileSync(configPath, configText());
  fs.mkdirSync(`${configPath}.bak`);
  assert.throws(() => new ConfigFileRepository(configPath, 'linux').persistAuthSecrets({ authJwtSecret: 'x' }));
  assert.equal(fs.readFileSync(configPath, 'utf8'), configText());
  assert.deepEqual(fs.readdirSync(path.dirname(configPath)).sort(), ['config.json5', 'config.json5.bak'], 'no temporary file stays');
});

test('SEC-BGSTAB-012 AC-1: a new TOTP secret file is 0600', POSIX_ONLY, (t) => {
  const file = path.join(tempDir(t), 'runtime', 'totp.secret');
  const service = new TOTPService({ enabled: true, issuer: 'x', accountName: 'y' }, new CryptoService('any'), file);
  service.initialize();
  service.destroy();
  assert.equal(modeOf(file), 0o600);
});

test('SEC-BGSTAB-007 AC-1: the daemon preflight and the server use the one key beside the config', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json5');
  const secretFilePath = path.join(dir, 'runtime', 'totp.secret');
  fs.writeFileSync(configPath, configText('\n  twoFactor: { enabled: true },'));
  const result = await runDaemonTotpPreflight({ configPath, secretFilePath, printConsoleQr: false });
  assert.equal(result.registered, true);
  const key = fs.readFileSync(masterKeyPathFor(configPath));
  const sealed = fs.readFileSync(secretFilePath, 'utf8');
  assert.match(openInstallationCrypto(configPath).decrypt(sealed), /^[A-Z2-7]+$/);
  assert.throws(() => legacy.decrypt(sealed), /Decryption failed/);
  assert.deepEqual(fs.readFileSync(masterKeyPathFor(configPath)), key);
});

test('SEC-BGSTAB-007 AC-2 AC-5: the preflight reads a TOTP secret of an older version, and never replaces one it cannot read', async (t) => {
  const dir = tempDir(t);
  const configPath = path.join(dir, 'config.json5');
  const secretFilePath = path.join(dir, 'totp.secret');
  fs.writeFileSync(configPath, configText('\n  twoFactor: { enabled: true },'));
  const old = legacy.encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
  fs.writeFileSync(secretFilePath, old);
  assert.equal((await runDaemonTotpPreflight({ configPath, secretFilePath, printConsoleQr: false })).registered, true);
  assert.equal(fs.readFileSync(secretFilePath, 'utf8'), old);

  const foreign = new CryptoService('another machine').encrypt('JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP');
  fs.writeFileSync(secretFilePath, foreign);
  const errors: string[] = [];
  t.mock.method(console, 'error', (...args: unknown[]) => { errors.push(args.join(' ')); });
  await assert.rejects(runDaemonTotpPreflight({ configPath, secretFilePath, printConsoleQr: false }), (error: Error) => error.message.includes(masterKeyPathFor(configPath)));
  assert.equal(fs.readFileSync(secretFilePath, 'utf8'), foreign);
  assert.ok(errors.some((line) => line.includes(secretFilePath)), errors.join('\n'));
});
