// SEC-BGSTAB-007, SEC-BGSTAB-012, SEC-BGSTAB-013 (#506, #518, #519): what an existing installation
// holds is moved to the master key, and no password stays readable in the config or its backup.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import JSON5 from 'json5';
import { AuthService } from './AuthService.js';
import { CryptoService } from './CryptoService.js';
import { createMcpFixedAccessKeyVault } from './McpFixedAccessKeyVault.js';
import { createMcpFixedAccessKey } from './McpSecurityContract.js';
import { TOTPService } from './TOTPService.js';
import { legacyMasterKeySource, masterKeyPathFor, openInstallationCrypto } from './masterKey.js';
import { createPeerLinkFileStore } from './peer/peerLinkStore.js';
import { protectConfigFiles, protectStoredSecrets } from './storedSecrets.js';
import { loadConfigFromPath } from '../utils/config.js';

const legacy = new CryptoService(legacyMasterKeySource());
const TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const ANY_SEALED = /enc\([A-Za-z0-9+/=]+\)/g;

interface Install { dir: string; configPath: string; backupPath: string; dataDir: string; totpPath: string }

function emptyInstall(t: { after(fn: () => void): void }): Install {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-stored-secrets-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json5');
  const dataDir = path.join(dir, 'data');
  fs.mkdirSync(dataDir);
  fs.mkdirSync(path.join(dir, 'runtime'));
  return { dir, configPath, backupPath: `${configPath}.bak`, dataDir, totpPath: path.join(dir, 'runtime', 'totp.secret') };
}

const configText = (password: string, jwtSecret: string): string => `{
  // 관리자 설정: password: "not this one"
  server: { port: 2002 },
  session: { idleDelayMs: 200 },
  pty: {},
  auth: {
    password: "${password}", // the login password
    jwtSecret: "${jwtSecret}",
  },
}
`;

/** An installation of an older version: every place that keeps a sealed value, sealed with the old key. */
function legacyInstall(t: { after(fn: () => void): void }): Install & { accessKey: string; files: string[] } {
  const install = emptyInstall(t);
  const fixed = createMcpFixedAccessKey();
  const accessKey = String(fixed.accessKey);
  const seal = (value: string) => legacy.encrypt(value);
  const data: Record<string, unknown> = {
    'mcp-control-config.json': { fixedAccessKeyHash: fixed.keyHash, fixedAccessKeyEncrypted: seal(accessKey) },
    'mcp-control-config.json.bak': { fixedAccessKeyHash: fixed.keyHash, fixedAccessKeyEncrypted: seal(accessKey) },
    'mcp-peer-links.json': { version: 1, nodeName: 'corp', links: [{ name: 'azure', url: 'wss://20.1.2.3:3333/mcp/peer', enabled: true, accessKeyEncrypted: seal('peer-key') }] },
    'decision-telegram.json': { version: 1, botToken: seal('decision-bot') },
    'usage-limits.json': { alerts: { googleChat: { webhookUrl: seal('https://chat.example/hook') }, telegram: { botToken: seal('usage-bot') } } },
    'remote-access.json': { serverKey: { privateKeyEncrypted: seal('server-private-key') } },
    'remote-access.json.corrupt-1700000000000': { serverKey: { privateKeyEncrypted: seal('older-private-key') } },
  };
  fs.writeFileSync(install.configPath, configText(seal('login password'), seal('jwt secret of this install')));
  fs.writeFileSync(install.backupPath, configText(seal('login password'), seal('jwt secret of this install')));
  fs.writeFileSync(install.totpPath, seal(TOTP_SECRET));
  for (const [name, value] of Object.entries(data)) fs.writeFileSync(path.join(install.dataDir, name), JSON.stringify(value, null, 2));
  const files = [install.configPath, install.backupPath, install.totpPath, ...Object.keys(data).map((name) => path.join(install.dataDir, name))];
  return { ...install, accessKey, files };
}

/** What a start does, in its order. */
function start(install: Install): CryptoService {
  loadConfigFromPath(install.configPath);
  const crypto = openInstallationCrypto(install.configPath);
  protectStoredSecrets({ configPath: install.configPath, dataDir: install.dataDir, totpSecretPath: install.totpPath }, crypto);
  return crypto;
}

/** Opens with the key in the file and nothing else, as a check that owes nothing to the old key. */
const keyOf = (install: Install): CryptoService => new CryptoService(fs.readFileSync(masterKeyPathFor(install.configPath), 'utf8').trim());

const sealedIn = (file: string): string[] => fs.readFileSync(file, 'utf8').match(ANY_SEALED) ?? [];
const opened = (crypto: CryptoService, file: string): string[] => sealedIn(file).map((value) => crypto.decrypt(value));

function assertMoved(install: ReturnType<typeof legacyInstall>, before: Map<string, string[]>): void {
  const key = keyOf(install);
  for (const file of install.files) {
    assert.deepEqual(opened(key, file), before.get(file), `${file} keeps its values`);
    for (const value of sealedIn(file)) assert.throws(() => legacy.decrypt(value), /Decryption failed/, `${file} still opens with the old key`);
  }
}

test('SEC-BGSTAB-007 AC-2 AC-4: an installation of an older version keeps every stored secret, now under the new key', async (t) => {
  const install = legacyInstall(t);
  const before = new Map(install.files.map((file) => [file, opened(legacy, file)]));
  assert.ok([...before.values()].every((values) => values.length > 0), 'every file of the fixture holds a sealed value');
  const crypto = start(install);
  assertMoved(install, before);

  const config = JSON5.parse(fs.readFileSync(install.configPath, 'utf8')) as { auth: { password: string; jwtSecret: string } };
  const auth = new AuthService({ ...config.auth, durationMs: 60_000 }, crypto);
  assert.equal(auth.validatePassword('login password'), true);
  assert.equal(auth.validatePassword('another password'), false);
  assert.equal(crypto.decrypt(config.auth.jwtSecret), 'jwt secret of this install');

  const totpBefore = fs.readFileSync(install.totpPath);
  const totp = new TOTPService({ enabled: true, issuer: 'x', accountName: 'y' }, crypto, install.totpPath);
  totp.initialize();
  assert.equal(totp.isRegistered(), true);
  assert.deepEqual(fs.readFileSync(install.totpPath), totpBefore, 'the registered secret is not replaced');
  totp.destroy();

  const mcp = JSON.parse(fs.readFileSync(path.join(install.dataDir, 'mcp-control-config.json'), 'utf8'));
  const vault = createMcpFixedAccessKeyVault({ cipher: crypto, initial: mcp, persist: async () => ({ ok: true }) });
  assert.deepEqual(vault.reveal(), { ok: true, accessKey: install.accessKey });
  const peers = await createPeerLinkFileStore({ dataPath: path.join(install.dataDir, 'mcp-peer-links.json'), crypto, hostName: 'corp' }).load();
  assert.equal(peers.links[0]!.accessKey, 'peer-key');
});

test('SEC-BGSTAB-007 AC-2: only the sealed values change; comments, layout and other bytes stay', (t) => {
  const install = legacyInstall(t);
  const blank = (file: string) => fs.readFileSync(file, 'latin1').replace(ANY_SEALED, 'enc()');
  const before = install.files.map(blank);
  start(install);
  assert.deepEqual(install.files.map(blank), before);
});

test('SEC-BGSTAB-007 AC-3: a move cut short at any file is finished by the next start', (t) => {
  const install = legacyInstall(t);
  const before = new Map(install.files.map((file) => [file, opened(legacy, file)]));
  const old = new Map(install.files.map((file) => [file, fs.readFileSync(file)]));
  start(install);
  const moved = new Map(install.files.map((file) => [file, fs.readFileSync(file)]));
  // Each file is replaced whole, so a cut leaves some files moved and the rest as they were.
  for (let done = 0; done <= install.files.length; done += 1) {
    install.files.forEach((file, index) => fs.writeFileSync(file, (index < done ? moved : old).get(file)!));
    fs.writeFileSync(`${install.configPath}.1.cut.tmp`, 'half a fi');
    start(install);
    assertMoved(install, before);
  }
});

test('SEC-BGSTAB-007 AC-3: a second start changes nothing', (t) => {
  const install = legacyInstall(t);
  start(install);
  const once = install.files.map((file) => fs.readFileSync(file));
  start(install);
  assert.deepEqual(install.files.map((file) => fs.readFileSync(file)), once);
});

test('SEC-BGSTAB-007 AC-3: a file that cannot be moved is named and the rest are moved', (t) => {
  const install = legacyInstall(t);
  const blocked = path.join(install.dataDir, 'usage-limits.json');
  fs.rmSync(blocked);
  fs.mkdirSync(blocked);
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
  start(install);
  assert.ok(warnings.some((line) => line.includes(blocked)), warnings.join('\n'));
  assert.equal(opened(keyOf(install), path.join(install.dataDir, 'remote-access.json'))[0], 'server-private-key');
});

test('SEC-BGSTAB-007 AC-5: a value no key opens stays as it is and the reason is logged', (t) => {
  const install = legacyInstall(t);
  const foreign = new CryptoService('another machine').encrypt('unknown');
  const file = path.join(install.dataDir, 'decision-telegram.json');
  fs.writeFileSync(file, JSON.stringify({ botToken: foreign }));
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
  start(install);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).botToken, foreign);
  assert.ok(warnings.some((line) => line.includes(file) && line.includes(masterKeyPathFor(install.configPath))), warnings.join('\n'));
  assert.equal(warnings.some((line) => line.includes(foreign)), false, 'the stored value is not printed');
});

test('SEC-BGSTAB-007 AC-5: loading a config whose key is gone keeps the file and does not fall back to an empty password', (t) => {
  const install = legacyInstall(t);
  start(install);
  fs.rmSync(masterKeyPathFor(install.configPath));
  const before = [install.configPath, install.backupPath].map((file) => fs.readFileSync(file));
  const config = loadConfigFromPath(install.configPath);
  assert.match(config.auth!.password, /^enc\(/);
  assert.deepEqual([install.configPath, install.backupPath].map((file) => fs.readFileSync(file)), before);
  assert.equal(fs.existsSync(masterKeyPathFor(install.configPath)), false);
  assert.throws(() => openInstallationCrypto(install.configPath), /master key/i, 'the start itself stops');
});

test('SEC-BGSTAB-007 AC-2: config files of two platforms in one folder share the key', (t) => {
  const install = emptyInstall(t);
  const other = path.join(install.dir, 'config.other.json5');
  fs.writeFileSync(install.configPath, configText(legacy.encrypt('one'), legacy.encrypt('jwt one')));
  start(install);
  const key = fs.readFileSync(masterKeyPathFor(install.configPath));
  fs.writeFileSync(other, configText(legacy.encrypt('two'), legacy.encrypt('jwt two')));
  start({ ...install, configPath: other });
  assert.deepEqual(fs.readFileSync(masterKeyPathFor(other)), key);
  assert.deepEqual(opened(keyOf(install), install.configPath), ['one', 'jwt one']);
  assert.deepEqual(opened(keyOf(install), other), ['two', 'jwt two']);
});

test('SEC-BGSTAB-013 AC-1: a first start with a plaintext password leaves it neither in the config nor in the backup', (t) => {
  const install = emptyInstall(t);
  fs.writeFileSync(install.configPath, configText('plain-Pass-word', ''));
  const config = loadConfigFromPath(install.configPath);
  assert.equal(keyOf(install).decrypt(config.auth!.password), 'plain-Pass-word');
  for (const file of [install.configPath, install.backupPath]) {
    const text = fs.readFileSync(file, 'utf8');
    assert.equal(text.includes('plain-Pass-word'), false, file);
    assert.equal(text.replace(ANY_SEALED, 'plain-Pass-word'), configText('plain-Pass-word', ''), 'the rest stays as it was');
  }
});

test('SEC-BGSTAB-013 AC-1: the password is found however the file is written', (t) => {
  const install = emptyInstall(t);
  const plain = 'it\'s "4" {braces}';
  const layouts = [
    `{server:{port:2002},session:{idleDelayMs:200},pty:{},auth:{password:${JSON.stringify(plain)}}}`,
    `{ "server": { "port": 2002 }, "session": { "idleDelayMs": 200 }, "pty": {}, "auth": { "durationMs": 1800000, "password": ${JSON.stringify(plain)} } }`,
    `{\n  // password: "decoy"\n  server: { port: 2002 }, session: { idleDelayMs: 200 }, pty: {},\n  auth:\n  {\n    password\n    : 'it\\'s "4" {braces}',\n  },\n}`,
  ];
  for (const layout of layouts) {
    fs.rmSync(install.backupPath, { force: true });
    fs.writeFileSync(install.configPath, layout);
    const config = loadConfigFromPath(install.configPath);
    assert.match(config.auth!.password, /^enc\(/, layout);
    assert.equal(keyOf(install).decrypt(config.auth!.password), plain);
    assert.equal(fs.readFileSync(install.configPath, 'utf8').includes('braces'), false, layout);
    assert.equal(fs.readFileSync(install.backupPath, 'utf8').includes('braces'), false, layout);
  }
});

test('SEC-BGSTAB-013 AC-2: a plaintext password an older version left in the backup is encrypted at the next start', (t) => {
  const install = legacyInstall(t);
  fs.writeFileSync(install.backupPath, configText('left in the backup', ''));
  start(install);
  assert.equal(fs.readFileSync(install.backupPath, 'utf8').includes('left in the backup'), false);
  assert.deepEqual(opened(keyOf(install), install.backupPath), ['left in the backup']);
});

/** The start's warnings about a password left readable, and everything it printed. */
function startWarnings(t: TestContext, install: Install): { left: string[]; printed: string } {
  const lines: string[] = [];
  const mocks = (['log', 'warn', 'error'] as const).map((level) => t.mock.method(console, level, (...args: unknown[]) => { lines.push(args.join(' ')); }));
  try {
    start(install);
  } finally {
    for (const { mock } of mocks) mock.restore();
  }
  return { left: lines.filter((line) => /still holds the password as readable text/.test(line)), printed: lines.join('\n') };
}

const withAuth = (auth: string, before = ''): string => `{\n  server: { port: 2002 }, session: { idleDelayMs: 200 }, pty: {},\n  ${before}\n  auth: {\n    ${auth}\n  },\n}\n`;

test('SEC-BGSTAB-013 AC-4: a password left in a comment or a second password entry is reported by file, never changed or printed', (t) => {
  const cases: Array<[string, string, string]> = [
    ['a comment with the same value', 'plain-Pass-word1', withAuth('password: "plain-Pass-word1", // it is plain-Pass-word1')],
    ['a comment that keeps the old line', '1234', withAuth('// password: "1234",\n    password: "1234",')],
    ['a comment in Korean', '1234', withAuth('password: "1234", // 비밀번호는 1234')],
    ['a block comment', 'plain-Pass-word1', withAuth('password: "plain-Pass-word1",', '/* note\n   plain-Pass-word1\n */')],
    ['a repeated key', "it's 4", withAuth(`password: 'it\\'s 4', "password": "it's 4",`)],
  ];
  for (const [what, plain, text] of cases) {
    const install = emptyInstall(t);
    fs.writeFileSync(install.configPath, text);
    const { left, printed } = startWarnings(t, install);
    assert.equal(left.length, 2, `${what}: the config and its backup, once each\n${printed}`);
    assert.ok(left[0].includes(`${install.configPath} `) && left[1].includes(`${install.backupPath} `), what);
    if (plain !== '1234') assert.equal(printed.includes(plain), false, `${what}: the value is not printed`);
    assert.equal(keyOf(install).decrypt(loadConfigFromPath(install.configPath).auth!.password), plain, what);
    const kept = fs.readFileSync(install.configPath, 'utf8');
    assert.equal(startWarnings(t, install).left.length, 2, `${what}: said again until it is removed`);
    assert.equal(fs.readFileSync(install.configPath, 'utf8'), kept, `${what}: the file is the user's`);
  }
});

test('SEC-BGSTAB-013 AC-4: a backup that cannot be read does not stop the start or hide the config', (t) => {
  const install = emptyInstall(t);
  fs.mkdirSync(install.backupPath);
  fs.writeFileSync(install.configPath, withAuth('password: "plain-Pass-word1", // plain-Pass-word1'));
  const { left, printed } = startWarnings(t, install);
  assert.equal(left.length, 1, printed);
  assert.ok(left[0].includes(`${install.configPath} `));
});

test('SEC-BGSTAB-013 AC-4: a value that only happens to look like the password is not reported', (t) => {
  const cases: Array<[string, string]> = [
    ['1234', withAuth('durationMs: 1800000, // not 1234 ms\n    password: "1234",', '// port 1234, see 12345')],
    ['auto', withAuth('password: "auto",', 'pty: { shell: "auto" }, // shell: auto picks one')],
    ['localhost', withAuth('password: "localhost",', '// localhost only')],
    ['password', withAuth('password: "password", // the login password')],
    ['login-Pass1', withAuth('password: "login-Pass1", // password: login-Pass12 or my-login-Pass1x')],
  ];
  for (const [plain, text] of cases) {
    const install = emptyInstall(t);
    fs.writeFileSync(install.configPath, text);
    const { left, printed } = startWarnings(t, install);
    assert.match(loadConfigFromPath(install.configPath).auth!.password, /^enc\(/, plain);
    assert.deepEqual(left, [], `${plain}\n${printed}`);
  }
});

test('SEC-BGSTAB-013 AC-3: a failure while encrypting leaves the config as it was', (t) => {
  const install = emptyInstall(t);
  fs.writeFileSync(install.configPath, configText('plain-Pass-word', ''));
  const crypto = openInstallationCrypto(install.configPath);
  const before = fs.readFileSync(install.configPath);
  t.mock.method(crypto, 'encrypt', () => { throw new Error('no entropy'); });
  assert.throws(() => protectConfigFiles(install.configPath, crypto), /no entropy/);
  assert.deepEqual(fs.readFileSync(install.configPath), before);
  assert.equal(fs.existsSync(install.backupPath), false, 'no backup with the plaintext either');
});

test('SEC-BGSTAB-013 AC-2: a backup that does not parse is named and the config is still protected', (t) => {
  const install = legacyInstall(t);
  fs.writeFileSync(install.backupPath, '{ auth: ');
  const warnings: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => { warnings.push(args.join(' ')); });
  start(install);
  assert.ok(warnings.some((line) => line.includes(install.backupPath) && line.includes('not valid JSON5')), warnings.join('\n'));
  assert.deepEqual(opened(keyOf(install), install.configPath), ['login password', 'jwt secret of this install']);
});

test('SEC-BGSTAB-007 AC-3: loading the config alone moves nothing, and state files of another folder are never moved', (t) => {
  const install = legacyInstall(t);
  const elsewhere = legacyInstall(t);
  const before = [...install.files, ...elsewhere.files].map((file) => fs.readFileSync(file));
  loadConfigFromPath(install.configPath);
  assert.equal(fs.existsSync(masterKeyPathFor(install.configPath)), false);
  assert.deepEqual([...install.files, ...elsewhere.files].map((file) => fs.readFileSync(file)), before);

  t.mock.method(console, 'warn', () => {});
  const crypto = openInstallationCrypto(install.configPath);
  protectStoredSecrets({ configPath: install.configPath, dataDir: elsewhere.dataDir, totpSecretPath: elsewhere.totpPath }, crypto);
  assert.deepEqual(elsewhere.files.map((file) => fs.readFileSync(file)), before.slice(install.files.length));
  assert.equal(opened(crypto, elsewhere.totpPath)[0], TOTP_SECRET, 'they still open');
});

test('SEC-BGSTAB-012 AC-1 AC-2: config, backup, TOTP secret and state files are 0600 after a start', { skip: process.platform === 'win32' }, (t) => {
  const install = legacyInstall(t);
  const plainState = path.join(install.dataDir, 'passkeys.json');
  fs.writeFileSync(plainState, '{}');
  const all = [...install.files, plainState, masterKeyPathFor(install.configPath)];
  for (const file of [...install.files, plainState]) fs.chmodSync(file, 0o644);
  start(install);
  for (const file of all) assert.equal(fs.statSync(file).mode & 0o777, 0o600, file);
  for (const file of [...install.files, plainState]) fs.chmodSync(file, 0o644);
  start(install);
  for (const file of all) assert.equal(fs.statSync(file).mode & 0o777, 0o600, `${file}, with nothing left to move`);
});

test('SEC-BGSTAB-013 AC-2: a broken backup is said to be broken, with the place and not the text, and does not stop the start', (t) => {
  const install = legacyInstall(t);
  const old = legacy.encrypt('jwt of the backup');
  fs.writeFileSync(install.backupPath, `{\n  auth: {\n    jwtSecret: "${old}",\n    password: "plain-Pass\n-word1", oops\n  }\n`);
  const { left, printed } = startWarnings(t, install);
  const about = printed.split('\n').filter((line) => line.includes(install.backupPath) && !line.includes('Moved the stored secrets'));
  assert.equal(about.length, 1, printed);
  assert.match(about[0], /is not valid JSON5 \(line \d+, column \d+\).*could not be encrypted/);
  assert.equal(printed.includes('plain-Pass'), false, 'the text of the file is not printed');
  assert.equal(left.some((line) => line.includes(install.backupPath)), false, 'nothing is claimed about a text that cannot be read');
  assert.deepEqual(opened(keyOf(install), install.backupPath), ['jwt of the backup'], 'the values that are encrypted are still moved');
});

test('SEC-BGSTAB-013 AC-1: no plaintext password is written to any file while a config is protected', (t) => {
  const install = emptyInstall(t);
  // A config of an older version whose password was typed in again: one value to move, one to encrypt.
  fs.writeFileSync(install.configPath, configText('plain-Pass-word', legacy.encrypt('jwt')));
  fs.writeFileSync(install.backupPath, configText('older-Pass-word', legacy.encrypt('jwt')));
  const written: string[] = [];
  const original = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', ((file: fs.PathOrFileDescriptor, data: string | Buffer, options?: fs.WriteFileOptions) => {
    written.push(data.toString());
    original(file, data, options);
  }) as typeof fs.writeFileSync);
  start(install);
  t.mock.restoreAll();
  assert.equal(written.filter((text) => /auth:/.test(text)).length, 2, 'the config and the backup, once each');
  assert.equal(written.some((text) => /(plain|older)-Pass-word/.test(text)), false);
  assert.deepEqual(opened(keyOf(install), install.configPath), ['plain-Pass-word', 'jwt']);
  assert.deepEqual(opened(keyOf(install), install.backupPath), ['older-Pass-word', 'jwt']);
});

test('SEC-BGSTAB-013 AC-1: a start removes the temp files that a killed one left beside the config and its backup', (t) => {
  const install = legacyInstall(t);
  const temp = (file: string, pid: number) => `${file}.${pid}.01234567-89ab-cdef-0123-456789abcdef.tmp`;
  const own = [install.configPath, install.backupPath].map((file) => temp(file, process.pid));
  const running = temp(install.configPath, process.ppid);
  for (const file of [...own, running]) fs.writeFileSync(file, configText('plain-Pass-word', ''));
  const { printed } = startWarnings(t, install);
  assert.deepEqual(own.map((file) => fs.existsSync(file)), [false, false]);
  assert.equal(fs.existsSync(running), true, 'the process of that number runs: it may be writing');
  assert.ok(printed.includes(running));
  // Written in place (SEC-BGSTAB-012 AC-4) and cut short: the temp file is the only whole copy.
  fs.writeFileSync(own[1], configText('plain-Pass-word', ''));
  fs.writeFileSync(install.backupPath, '{ auth: ');
  startWarnings(t, install);
  assert.equal(fs.existsSync(own[1]), true);
});

/** What an older version made of a config with `auth: { password: "…", jwtSecret: "" }` on one line. */
const twoBlocks = (first: string, added: string): string => `{\r\n  // mine\r\n  server: { port: 2002 }, session: { idleDelayMs: 200 },\r\n  auth: { ${first} }, // the login\r\n  pty: {},\r\n  auth: {\r\n    ${added},\r\n  },\r\n}\r\n`;

test('SEC-BGSTAB-013 AC-5: a block an older version added is put back into the one it hid, and the login works at that start', (t) => {
  for (const [password, jwtBefore] of [['plain-Pass-word1', ', jwtSecret: ""'], [legacy.encrypt('plain-Pass-word1'), '']]) {
    const install = emptyInstall(t);
    const text = twoBlocks(`password: "${password}"${jwtBefore}`, `jwtSecret: "${legacy.encrypt('jwt')}"`);
    fs.writeFileSync(install.configPath, text);
    fs.writeFileSync(install.backupPath, text);
    assert.equal(loadConfigFromPath(install.configPath).auth!.password, '', 'the password is hidden');
    const crypto = openInstallationCrypto(install.configPath);
    const files = { configPath: install.configPath, dataDir: install.dataDir };
    assert.equal(protectStoredSecrets(files, crypto), true, 'the caller has to read auth again');
    for (const file of [install.configPath, install.backupPath]) {
      const kept = fs.readFileSync(file, 'utf8');
      assert.deepEqual(opened(keyOf(install), file), ['plain-Pass-word1', 'jwt'], file);
      assert.equal(kept.replace(ANY_SEALED, 'x'), '{\r\n  // mine\r\n  server: { port: 2002 }, session: { idleDelayMs: 200 },\r\n  auth: { password: "x", jwtSecret: "x" }, // the login\r\n  pty: {},\r\n}\r\n');
    }
    assert.equal(crypto.decrypt(loadConfigFromPath(install.configPath).auth!.password), 'plain-Pass-word1');
    assert.equal(protectStoredSecrets(files, crypto), false, 'once');
  }
});

test('SEC-BGSTAB-013 AC-5: a hidden block is only sealed when the block in use has a password or the user may have written both', (t) => {
  const jwt = `jwtSecret: "${legacy.encrypt('jwt')}"`;
  const cases: Array<[string, string, string[]]> = [
    ['a password set since', twoBlocks('password: "plain-Pass-word1", jwtSecret: ""', `${jwt}, password: "${legacy.encrypt('new')}"`), ['plain-Pass-word1', 'jwt', 'new']],
    ['a hidden block with a secret of its own', twoBlocks(`password: "plain-Pass-word1", ${jwt}`, jwt), ['plain-Pass-word1', 'jwt', 'jwt']],
    ['no password in the hidden block', twoBlocks('password: ""', jwt), ['jwt']],
  ];
  for (const [what, text, values] of cases) {
    const install = emptyInstall(t);
    fs.writeFileSync(install.configPath, text);
    const before = loadConfigFromPath(install.configPath);
    const crypto = openInstallationCrypto(install.configPath);
    assert.equal(protectStoredSecrets({ configPath: install.configPath, dataDir: install.dataDir }, crypto), false, what);
    const after = fs.readFileSync(install.configPath, 'utf8');
    assert.equal(after.includes('plain-Pass-word1'), false, what);
    assert.deepEqual(opened(keyOf(install), install.configPath), values, what);
    assert.equal(after.replace(ANY_SEALED, 'x'), text.replace(ANY_SEALED, 'x').replace('plain-Pass-word1', 'x'), `${what}: the rest stays`);
    const { password, ...rest } = loadConfigFromPath(install.configPath).auth!;
    const { password: passwordBefore, ...restBefore } = before.auth!;
    assert.equal(password === '', passwordBefore === '', what);
    assert.deepEqual(Object.keys(rest), Object.keys(restBefore), what);
  }
});
