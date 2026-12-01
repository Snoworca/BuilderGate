import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import JSON5 from 'json5';
import type { Config } from '../types/config.types.js';
import { configSchema, diagnosticsSchema } from '../schemas/config.schema.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { SettingsService, diagnosticsSettingsOf, type DiagnosticsSettings } from './SettingsService.js';
import { CryptoService } from './CryptoService.js';
import { AuthService } from './AuthService.js';
import { SessionManager } from './SessionManager.js';
import { AppError } from '../utils/errors.js';

// OBS-BGSTAB-012 AC-8 (#330) — the diagnostics.inputLatencyLog switch: off by default, editable in
// Settings, applied without a restart.

interface Harness {
  service: SettingsService;
  configPath: string;
  store: RuntimeConfigStore;
  diagnosticsSettings: DiagnosticsSettings[];
  dispose: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const fixture = createConfigFixture();
  const diagnosticsSettings: DiagnosticsSettings[] = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buildergate-diagnostics-settings-'));
  const configPath = path.join(tempDir, 'config.json5');
  await fs.writeFile(configPath, createConfigContent(), 'utf-8');
  const cryptoService = new CryptoService('diagnostics-settings');
  const store = new RuntimeConfigStore(fixture, 'linux');
  const service = new SettingsService({
    runtimeConfigStore: store,
    configRepository: new ConfigFileRepository(configPath, 'linux'),
    cryptoService,
    authService: new AuthService(fixture.auth!, cryptoService),
    getFileService: () => ({ updateConfig: () => undefined } as any),
    sessionManager: new SessionManager({ pty: fixture.pty, session: fixture.session }, { platform: 'linux' }),
    onDiagnosticsSettings: (settings) => diagnosticsSettings.push(settings),
  }, 'linux');
  return { service, configPath, store, diagnosticsSettings, dispose: () => fs.rm(tempDir, { recursive: true, force: true }) };
}

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: diagnostics.inputLatencyLog is a boolean that defaults to false and is editable at once', async () => {
  assert.deepEqual(diagnosticsSchema.parse({}), { inputLatencyLog: false });
  assert.deepEqual(diagnosticsSchema.parse(undefined), { inputLatencyLog: false });
  assert.deepEqual(configSchema.parse(createConfigFixture()).diagnostics, { inputLatencyLog: false });
  for (const bad of [{ inputLatencyLog: 'true' }, { inputLatencyLog: 1 }, { inputLatencyLog: null }]) {
    assert.equal(diagnosticsSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const h = await harness();
  try {
    const snapshot = h.service.getSettingsSnapshot();
    assert.deepEqual(snapshot.values.diagnostics, { inputLatencyLog: false });
    assert.equal(snapshot.capabilities['diagnostics.inputLatencyLog'].available, true);
    assert.equal(snapshot.capabilities['diagnostics.inputLatencyLog'].applyScope, 'immediate');
    assert.deepEqual(diagnosticsSettingsOf(h.store.getEditableValues()), { inputLatencyLog: false });
  } finally {
    await h.dispose();
  }
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: a value that is not a boolean is 400 VALIDATION_ERROR and nothing changes', async () => {
  const h = await harness();
  try {
    const before = await fs.readFile(h.configPath, 'utf-8');
    for (const bad of [{ inputLatencyLog: 'yes' }, { inputLatencyLog: 1 }, { inputLatencyLog: null }]) {
      assert.throws(
        () => h.service.savePatch({ diagnostics: bad } as never),
        (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
        JSON.stringify(bad),
      );
    }
    assert.throws(
      () => h.service.savePatch({ diagnostics: { other: true } } as never),
      (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'UNSUPPORTED_SETTING',
      'an unknown diagnostics key',
    );
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
    assert.deepEqual(h.diagnosticsSettings, []);
  } finally {
    await h.dispose();
  }
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: turning the log on applies at once, is written to config.json5 and survives a restart', async () => {
  const h = await harness();
  try {
    const response = h.service.savePatch({ diagnostics: { inputLatencyLog: true } } as never);
    assert.deepEqual(response.values.diagnostics, { inputLatencyLog: true });
    assert.ok(response.applySummary.immediate.includes('diagnostics.inputLatencyLog'));
    assert.deepEqual(h.diagnosticsSettings, [{ inputLatencyLog: true }], 'the running server is told once');
    const saved = JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config;
    assert.deepEqual(saved.diagnostics, { inputLatencyLog: true });
    assert.equal(saved.session.idleDelayMs, 200, 'the other keys stay');
    const restarted = new RuntimeConfigStore(configSchema.parse(saved) as Config, 'linux');
    assert.deepEqual(restarted.getEditableValues().diagnostics, { inputLatencyLog: true });

    h.service.savePatch({ diagnostics: { inputLatencyLog: false } } as never);
    assert.deepEqual((JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config).diagnostics, { inputLatencyLog: false });
    assert.deepEqual(h.diagnosticsSettings, [{ inputLatencyLog: true }, { inputLatencyLog: false }]);
    h.service.savePatch({ session: { idleDelayMs: 300 } } as never);
    assert.equal(h.diagnosticsSettings.length, 2, 'a save that does not touch the switch does not call the listener');
  } finally {
    await h.dispose();
  }
});

// @req OBS-BGSTAB-012 AC-8
test('OBS-BGSTAB-012 AC-8: the switch is applied even when another setting\'s listener throws in the same save', async () => {
  const fixture = createConfigFixture();
  const applied: DiagnosticsSettings[] = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buildergate-diagnostics-settings-'));
  try {
    const configPath = path.join(tempDir, 'config.json5');
    await fs.writeFile(configPath, createConfigContent(), 'utf-8');
    const cryptoService = new CryptoService('diagnostics-settings');
    const service = new SettingsService({
      runtimeConfigStore: new RuntimeConfigStore(fixture, 'linux'),
      configRepository: new ConfigFileRepository(configPath, 'linux'),
      cryptoService,
      authService: new AuthService(fixture.auth!, cryptoService),
      getFileService: () => ({ updateConfig: () => undefined } as any),
      sessionManager: new SessionManager({ pty: fixture.pty, session: fixture.session }, { platform: 'linux' }),
      onMemorySettings: () => { throw new Error('memory listener failed'); },
      onDiagnosticsSettings: (settings) => applied.push(settings),
    }, 'linux');
    assert.throws(() => service.savePatch({ memory: { enabled: false }, diagnostics: { inputLatencyLog: true } } as never), /memory listener failed/);
    assert.deepEqual(applied, [{ inputLatencyLog: true }]);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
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
