import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import JSON5 from 'json5';
import type { Config } from '../types/config.types.js';
import type { FileManagerConfig } from '../types/file.types.js';
import { configSchema, fileManagerSchema } from '../schemas/config.schema.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { SettingsService } from './SettingsService.js';
import { CryptoService } from './CryptoService.js';
import { AuthService } from './AuthService.js';
import { SessionManager } from './SessionManager.js';
import { AppError } from '../utils/errors.js';

// SEC-FOP-003 AC-1 (#320) - the fileManager.allowOutsideSessionFiles setting.
// Run: cwd=server/, npx tsx --test src/services/SettingsService.outsideFiles.test.ts

interface Harness {
  service: SettingsService;
  configPath: string;
  fileConfigs: FileManagerConfig[];
  dispose: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const fixture = createConfigFixture();
  const fileConfigs: FileManagerConfig[] = [];
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'buildergate-outside-files-settings-'));
  const configPath = path.join(tempDir, 'config.json5');
  await fs.writeFile(configPath, createConfigContent(), 'utf-8');
  const cryptoService = new CryptoService('outside-files-settings');
  const service = new SettingsService({
    runtimeConfigStore: new RuntimeConfigStore(fixture, 'linux'),
    configRepository: new ConfigFileRepository(configPath, 'linux'),
    cryptoService,
    authService: new AuthService(fixture.auth!, cryptoService),
    getFileService: () => ({ updateConfig: (next: FileManagerConfig) => fileConfigs.push(next) } as any),
    sessionManager: new SessionManager({ pty: fixture.pty, session: fixture.session }, { platform: 'linux' }),
  }, 'linux');
  return { service, configPath, fileConfigs, dispose: () => fs.rm(tempDir, { recursive: true, force: true }) };
}

test('SEC-FOP-003 AC-1: allowOutsideSessionFiles is a boolean that defaults to false and applies immediately', async () => {
  assert.equal(fileManagerSchema.parse({}).allowOutsideSessionFiles, false);
  for (const bad of ['true', 1, null]) {
    assert.equal(fileManagerSchema.safeParse({ allowOutsideSessionFiles: bad }).success, false, JSON.stringify(bad));
  }
  const h = await harness();
  try {
    const snapshot = h.service.getSettingsSnapshot();
    assert.equal(snapshot.values.fileManager.allowOutsideSessionFiles, false);
    const capability = snapshot.capabilities['fileManager.allowOutsideSessionFiles'];
    assert.equal(capability.applyScope, 'immediate');
    assert.equal(capability.writeOnly, false);
    assert.equal(capability.available, true);
  } finally {
    await h.dispose();
  }
});

test('SEC-FOP-003 AC-1: a value that is not a boolean is 400 VALIDATION_ERROR and nothing changes', async () => {
  const h = await harness();
  try {
    const before = await fs.readFile(h.configPath, 'utf-8');
    for (const bad of ['yes', 1, null]) {
      assert.throws(
        () => h.service.savePatch({ fileManager: { allowOutsideSessionFiles: bad } } as never),
        (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
        JSON.stringify(bad),
      );
    }
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
    assert.deepEqual(h.fileConfigs, []);
  } finally {
    await h.dispose();
  }
});

test('SEC-FOP-003 AC-1: turning it on reaches the file service at once, is written to config.json5 and survives a restart', async () => {
  const h = await harness();
  try {
    const response = h.service.savePatch({ fileManager: { allowOutsideSessionFiles: true } } as never);
    assert.equal(response.values.fileManager.allowOutsideSessionFiles, true);
    assert.ok(response.applySummary.immediate.includes('fileManager.allowOutsideSessionFiles'));
    assert.equal(h.fileConfigs.at(-1)?.allowOutsideSessionFiles, true, 'the running file service gets the new value');
    const content = await fs.readFile(h.configPath, 'utf-8');
    assert.equal(content.match(/^\s*fileManager:\s*\{/gm)?.length, 1, 'one fileManager block');
    const saved = JSON5.parse(content) as Config;
    assert.equal(saved.fileManager?.allowOutsideSessionFiles, true);
    assert.equal(saved.fileManager?.cwdCacheTtlMs, 1000, 'the other file settings stay');
    const restarted = new RuntimeConfigStore(configSchema.parse(saved) as Config, 'linux');
    assert.equal(restarted.getEditableValues().fileManager.allowOutsideSessionFiles, true);

    h.service.savePatch({ fileManager: { allowOutsideSessionFiles: false } } as never);
    assert.equal((JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config).fileManager?.allowOutsideSessionFiles, false);
    assert.equal(h.fileConfigs.at(-1)?.allowOutsideSessionFiles, false);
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
