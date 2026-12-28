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

const EDITS = { auth: { durationMs: 3_600_000, localhostNoAuth: true, refreshGraceSeconds: 60 }, pty: { defaultCols: 100 }, session: { idleDelayMs: 200, autoSave: { enabled: false, intervalMinutes: 7 } } } as unknown as EditableSettingsValues;
const EDITED_KEYS = ['auth.password', 'auth.localhostNoAuth', 'pty.defaultCols', 'session.autoSave.enabled'] as const;
const EDITABLE_LAYOUTS: Array<[what: string, text: string]> = [
  ['several keys on one line', '{\n  server: { port: 2002 },\n  auth: {\n    password: "sealed", durationMs: 1800000, jwtSecret: "j",\n  },\n  pty: {\n    defaultCols: 80, defaultRows: 24,\n  },\n  session: { idleDelayMs: 200 },\n}\n'],
  ['a comment with a line that starts with a brace', '{\n  server: { port: 2002 },\n  auth: {\n    /* before:\n    }\n    */\n    password: "sealed",\n    jwtSecret: "j",\n  },\n  pty: {},\n  session: { idleDelayMs: 200 },\n}\n'],
  ['an old block in a comment', '{\n  server: { port: 2002 },\n  /*\n  auth: {\n    password: "old",\n  },\n  session: {\n    autoSave: {\n    },\n  },\n  */\n  auth: {\n    password: "sealed",\n    jwtSecret: "j",\n  },\n  pty: {},\n  session: {\n    idleDelayMs: 200,\n  },\n}\n'],
  ['the same block twice', '{\n  server: { port: 2002 },\n  auth: {\n    password: "old",\n  },\n  auth: {\n    password: "sealed",\n    jwtSecret: "j",\n  },\n  pty: {},\n  session: {\n    idleDelayMs: 200,\n  },\n}\n'],
  ['no comma after the last item', '{\n  server: { port: 2002 },\n  auth: {\n    password: "sealed",\n    jwtSecret: "j"\n  },\n  pty: {},\n  session: {\n    idleDelayMs: 200\n  }\n}\n'],
];
for (const [what, text] of EDITABLE_LAYOUTS) {
  test(`SEC-BGSTAB-013 AC-6: saving settings changes what was asked for and nothing else: ${what}`, (t) => {
    const { repository, read } = repositoryOf(t, text);
    const before = JSON5.parse(text) as Record<string, Record<string, unknown>>;
    repository.persistEditableValues(EDITS, { authPassword: 'new' }, { changedKeys: [...EDITED_KEYS] });
    assert.deepEqual(JSON5.parse(read()), {
      ...before,
      auth: { ...before.auth, password: 'new', localhostNoAuth: true },
      pty: { ...before.pty, defaultCols: 100 },
      session: { ...before.session, autoSave: { enabled: false } },
    });
  });
}

// The scrollback of pty counts only while the limits name none, so naming its default would replace the user's.
for (const limits of ['', ', resourceLimits: { headless: { writeLagWarnMs: 100 } }']) {
  test(`SEC-BGSTAB-013 AC-6: saving a limit does not replace the scrollback of pty: ${limits || 'no limits in the file'}`, (t) => {
    const { repository, read } = repositoryOf(t, `{ server: { port: 2002 }, session: { idleDelayMs: 200 }, pty: { scrollbackLines: 3000 }${limits} }\n`);
    const save = (terminal: object, key: string) => {
      repository.persistEditableValues({ ...EDITS, resourceLimits: { terminal } } as unknown as EditableSettingsValues, {}, { changedKeys: [`resourceLimits.terminal.${key}` as 'resourceLimits.terminal.inputQueueMaxCount'] });
      return (JSON5.parse(read()) as { resourceLimits: { terminal: Record<string, unknown> } }).resourceLimits.terminal;
    };
    const saved = save({ inputQueueMaxCount: 77 }, 'inputQueueMaxCount');
    assert.equal(saved.inputQueueMaxCount, 77);
    assert.equal('scrollbackLines' in saved, false);
    assert.equal(save({ inputQueueMaxCount: 77, scrollbackLines: 4000 }, 'scrollbackLines').scrollbackLines, 4000, 'one the user sets is written');
  });
}
