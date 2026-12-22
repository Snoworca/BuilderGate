import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import JSON5 from 'json5';
import type { Config } from '../types/config.types.js';
import { configSchema, memorySchema, sessionBoardSchema } from '../schemas/config.schema.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { SettingsService, memorySettingsOf, sessionBoardSettingsOf, type MemorySettings, type SessionBoardSettings } from './SettingsService.js';
import { CryptoService } from './CryptoService.js';
import { AuthService } from './AuthService.js';
import { SessionManager } from './SessionManager.js';
import { AppError } from '../utils/errors.js';

// FR-MEM-023 — the memory.enabled switch.
// FR-SBOARD-024 AC-1 — the sessionBoard.enabled switch.
// FR-MEM-026 AC-4/AC-5 — the lead replacement settings (sessionRoles) are gone; an old file that still has them starts.

interface Harness {
  service: SettingsService;
  configPath: string;
  store: RuntimeConfigStore;
  memorySettings: MemorySettings[];
  boardSettings: SessionBoardSettings[];
  dispose: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const fixture = createConfigFixture();
  const memorySettings: MemorySettings[] = [];
  const boardSettings: SessionBoardSettings[] = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buildergate-roles-settings-'));
  const configPath = path.join(tempDir, 'config.json5');
  await fs.writeFile(configPath, createConfigContent(), 'utf-8');
  const cryptoService = new CryptoService('roles-settings');
  const store = new RuntimeConfigStore(fixture, 'linux');
  const service = new SettingsService({
    runtimeConfigStore: store,
    configRepository: new ConfigFileRepository(configPath, 'linux'),
    cryptoService,
    authService: new AuthService(fixture.auth!, cryptoService),
    getFileService: () => ({ updateConfig: () => undefined } as any),
    sessionManager: new SessionManager({ pty: fixture.pty, session: fixture.session }, { platform: 'linux' }),
    onMemorySettings: (settings) => memorySettings.push(settings),
    onSessionBoardSettings: (settings) => boardSettings.push(settings),
  }, 'linux');
  return { service, configPath, store, memorySettings, boardSettings, dispose: () => fs.rm(tempDir, { recursive: true, force: true }) };
}

test('FR-MEM-026 AC-4: the settings API and the config schema have no sessionRoles', async () => {
  const h = await harness();
  try {
    const snapshot = h.service.getSettingsSnapshot();
    assert.equal('sessionRoles' in snapshot.values, false);
    assert.deepEqual(Object.keys(snapshot.capabilities).filter((key) => key.startsWith('sessionRoles.')), []);
    const before = await fs.readFile(h.configPath, 'utf-8');
    assert.throws(
      () => h.service.savePatch({ sessionRoles: { approvalTimeoutSeconds: 120 } } as never),
      (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'UNSUPPORTED_SETTING',
    );
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-026 AC-5: a config file from an older version with sessionRoles loads, and the value is not used or written back', async () => {
  const old = { ...createConfigFixture(), sessionRoles: { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' } };
  const parsed = configSchema.parse(old) as Config & Record<string, unknown>;
  assert.equal('sessionRoles' in parsed, false);
  const store = new RuntimeConfigStore(parsed as Config, 'linux');
  assert.equal('sessionRoles' in store.getEditableValues(), false);
  const h = await harness();
  try {
    const content = (await fs.readFile(h.configPath, 'utf-8')).replace(/\n}$/, '\n  sessionRoles: {\n    approvalTimeoutSeconds: 120,\n    replacedLead: "coordinator",\n  },\n}');
    await fs.writeFile(h.configPath, content, 'utf-8');
    h.service.savePatch({ memory: { enabled: false } } as never);
    const saved = await fs.readFile(h.configPath, 'utf-8');
    assert.equal((JSON5.parse(saved) as Config).memory?.enabled, false);
    assert.equal(saved.match(/sessionRoles/g)?.length, 1, 'the old block is left as it was; nothing is added');
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-026 AC-5: the shipped config example has no sessionRoles', async () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../..');
  const example = await fs.readFile(path.join(root, 'server', 'config.json5.example'), 'utf-8');
  assert.doesNotMatch(example, /sessionRoles|approvalTimeoutSeconds|replacedLead/);
});

test('FR-MEM-023 AC-1: memory.enabled is a boolean that defaults to true', async () => {
  assert.deepEqual(memorySchema.parse({}), { enabled: true });
  assert.deepEqual(memorySchema.parse(undefined), { enabled: true });
  for (const bad of [{ enabled: 'false' }, { enabled: 0 }, { enabled: null }]) {
    assert.equal(memorySchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const h = await harness();
  try {
    const snapshot = h.service.getSettingsSnapshot();
    assert.deepEqual(snapshot.values.memory, { enabled: true });
    assert.equal(snapshot.capabilities['memory.enabled'].applyScope, 'immediate');
    assert.deepEqual(memorySettingsOf(h.store.getEditableValues()), { enabled: true });
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-023 AC-1: a value that is not a boolean is 400 VALIDATION_ERROR and nothing changes', async () => {
  const h = await harness();
  try {
    const before = await fs.readFile(h.configPath, 'utf-8');
    for (const bad of [{ enabled: 'no' }, { enabled: 1 }, { enabled: null }]) {
      assert.throws(
        () => h.service.savePatch({ memory: bad } as never),
        (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
        JSON.stringify(bad),
      );
    }
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
    assert.deepEqual(h.memorySettings, []);
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-023 AC-1: switching memory off applies at once, is written to config.json5 and survives a restart', async () => {
  const h = await harness();
  try {
    const response = h.service.savePatch({ memory: { enabled: false } } as never);
    assert.deepEqual(response.values.memory, { enabled: false });
    assert.ok(response.applySummary.immediate.includes('memory.enabled'));
    assert.deepEqual(h.memorySettings, [{ enabled: false }], 'the running server is told once');
    const saved = JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config;
    assert.deepEqual(saved.memory, { enabled: false });
    assert.equal(saved.session.idleDelayMs, 200, 'the other keys stay');
    const restarted = new RuntimeConfigStore(configSchema.parse(saved) as Config, 'linux');
    assert.deepEqual(restarted.getEditableValues().memory, { enabled: false });

    h.service.savePatch({ memory: { enabled: true } } as never);
    assert.deepEqual((JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config).memory, { enabled: true });
    assert.deepEqual(h.memorySettings, [{ enabled: false }, { enabled: true }]);
    h.service.savePatch({ session: { idleDelayMs: 300 } } as never);
    assert.equal(h.memorySettings.length, 2, 'a save that does not touch memory does not call the listener');
  } finally {
    await h.dispose();
  }
});

test('FR-SBOARD-024 AC-1: sessionBoard.enabled is a boolean that defaults to true; any other value is 400 VALIDATION_ERROR and nothing changes', async () => {
  assert.equal(sessionBoardSchema.parse(undefined).enabled, true);
  assert.equal(sessionBoardSchema.parse({}).enabled, true);
  const h = await harness();
  try {
    const snapshot = h.service.getSettingsSnapshot();
    assert.equal(snapshot.values.sessionBoard.enabled, true);
    assert.equal(snapshot.capabilities['sessionBoard.enabled'].applyScope, 'immediate');
    const before = await fs.readFile(h.configPath, 'utf-8');
    for (const enabled of ['false', 0, null]) {
      assert.equal(sessionBoardSchema.safeParse({ enabled }).success, false, JSON.stringify(enabled));
      assert.throws(
        () => h.service.savePatch({ sessionBoard: { enabled } } as never),
        (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
        JSON.stringify(enabled),
      );
    }
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
    assert.equal(h.boardSettings.length, 0);
  } finally {
    await h.dispose();
  }
});

test('FR-SBOARD-024 AC-1: a saved sessionBoard.enabled is written to config.json5, told to the running server once and survives a restart', async () => {
  const h = await harness();
  const savedValue = async () => (JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config).sessionBoard?.enabled;
  try {
    const response = h.service.savePatch({ sessionBoard: { enabled: false } });
    assert.equal(response.values.sessionBoard.enabled, false);
    assert.equal(response.applySummary.immediate.join(), 'sessionBoard.enabled');
    assert.equal(sessionBoardSettingsOf(h.store.getEditableValues()).enabled, false);
    assert.equal(await savedValue(), false);
    const saved = JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config;
    assert.equal(new RuntimeConfigStore(configSchema.parse(saved) as Config, 'linux').getEditableValues().sessionBoard.enabled, false);

    h.service.savePatch({ sessionBoard: { enabled: true } });
    assert.equal(await savedValue(), true, 'the block that is there is changed');
    h.service.savePatch({ session: { idleDelayMs: 300 } } as never);
    assert.equal(h.boardSettings.map((settings) => settings.enabled).join(), 'false,true', 'a save that does not touch the switch does not call the listener');
  } finally {
    await h.dispose();
  }
});

function createConfigFixture(): Config {
  return {
    server: { port: 4242 },
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: false,
      windowsPowerShellBackend: 'inherit',
      scrollbackLines: 1000,
      maxSnapshotBytes: 2097152,
      shell: 'auto',
    },
    session: { idleDelayMs: 200 },
    security: { osc52: { allowWrite: true }, cors: { allowedOrigins: [], credentials: true, maxAge: 86400 } },
    auth: { password: '', durationMs: 1800000, jwtSecret: 'jwt-secret' },
    fileManager: {
      maxFileSize: 1048576,
      maxDirectoryEntries: 10000,
      blockedExtensions: ['.exe', '.dll'],
      blockedPaths: ['.ssh', '.aws'],
      cwdCacheTtlMs: 1000,
    },
    twoFactor: { enabled: false, externalOnly: false, issuer: 'BuilderGate', accountName: 'admin' },
  };
}

function createConfigContent(): string {
  return `{
  server: {
    port: 4242,
  },
  pty: {
    termName: "xterm-256color",
    defaultCols: 80,
    defaultRows: 24,
    useConpty: false,
    windowsPowerShellBackend: "inherit",
    scrollbackLines: 1000,
    maxSnapshotBytes: 2097152,
    shell: "auto",
  },
  session: {
    idleDelayMs: 200,
  },
  security: {
    cors: {
      allowedOrigins: [],
      credentials: true,
      maxAge: 86400,
    },
  },
  auth: {
    password: "",
    durationMs: 1800000,
    jwtSecret: "jwt-secret",
  },
  fileManager: {
    maxFileSize: 1048576,
    maxDirectoryEntries: 10000,
    blockedExtensions: [".exe", ".dll"],
    blockedPaths: [".ssh", ".aws"],
    cwdCacheTtlMs: 1000,
  },
}`;
}
