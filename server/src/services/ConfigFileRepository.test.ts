// SEC-BGSTAB-013 (#519): a saved secret goes into the auth block the file has, however it is written.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import JSON5 from 'json5';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import type { EditableSettingsValues } from '../types/settings.types.js';

const REST = 'server: { port: 2002 }, session: { idleDelayMs: 200 }, pty: {},';
const LAYOUTS: Array<[what: string, auth: string]> = [
  ['a block on one line', 'auth: { password: "sealed", jwtSecret: "" },'],
  ['a block on one line without the key', 'auth: { password: "sealed" }'],
  ['a block that ends without a comma', 'auth: {\n    password: "sealed" // the login\n  }'],
  ['two values on one line', 'auth: {\n    password: "sealed", jwtSecret: "", durationMs: 1800000,\n  },'],
  ['quoted keys', '"auth": {\n    "password": "sealed",\n    "jwtSecret": ""\n  }'],
  ['a block opened on the next line', 'auth:\n  {\n    password: "sealed",\n  },'],
];

function repositoryOf(t: { after(fn: () => void): void }, text: string): { repository: ConfigFileRepository; read(): string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bg-config-repository-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configPath = path.join(dir, 'config.json5');
  fs.writeFileSync(configPath, text);
  return { repository: new ConfigFileRepository(configPath, 'linux'), read: () => fs.readFileSync(configPath, 'utf8') };
}
const authBlocks = (text: string): number => text.match(/\bauth"?\s*:/g)?.length ?? 0;

for (const [what, auth] of LAYOUTS) {
  test(`SEC-BGSTAB-013 AC-1: the session secret is saved beside the password: ${what}`, (t) => {
    const text = `{\n  ${REST}\n  ${auth}\n}\n`;
    const { repository, read } = repositoryOf(t, text);
    const before = JSON5.parse(text) as { auth: Record<string, unknown> };
    repository.persistAuthSecrets({ authJwtSecret: 'made' });
    assert.deepEqual(JSON5.parse(read()), { ...before, auth: { ...before.auth, jwtSecret: 'made' } });
    assert.equal(authBlocks(read()), 1);
    repository.persistAuthSecrets({ authPassword: 'new', authJwtSecret: 'made again' });
    assert.deepEqual(JSON5.parse(read()), { ...before, auth: { ...before.auth, password: 'new', jwtSecret: 'made again' } });
    assert.equal(read().includes('sealed'), false, 'the old password is not left behind');
  });
}

test('SEC-BGSTAB-013 AC-1: saving settings adds no second block beside one written on one line', (t) => {
  const { repository, read } = repositoryOf(t, `{\n  ${REST}\n  auth: { password: "sealed", jwtSecret: "s" },\n  fileManager: { maxFileSize: 1024 },\n}\n`);
  const values = { auth: { durationMs: 3_600_000, localhostNoAuth: false, refreshGraceSeconds: 60 }, pty: { termName: 'xterm' }, fileManager: { gitTimeoutMs: 45_000 } } as unknown as EditableSettingsValues;
  repository.persistEditableValues(values, { authPassword: 'new' }, { changedKeys: ['auth.password', 'auth.durationMs', 'auth.refreshGraceSeconds', 'pty.termName', 'fileManager.gitTimeoutMs'] });
  const saved = JSON5.parse(read()) as Record<string, Record<string, unknown>>;
  assert.deepEqual(saved.auth, { password: 'new', jwtSecret: 's', durationMs: 3_600_000, refreshGraceSeconds: 60 });
  assert.deepEqual(saved.pty, { termName: 'xterm' });
  assert.deepEqual(saved.fileManager, { maxFileSize: 1024, gitTimeoutMs: 45_000 });
  for (const section of ['auth', 'pty', 'fileManager']) assert.equal(read().match(new RegExp(`\\b${section}:`, 'g'))?.length, 1, section);
});
