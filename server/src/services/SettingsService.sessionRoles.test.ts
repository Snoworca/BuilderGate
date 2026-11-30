import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import JSON5 from 'json5';
import type { Config } from '../types/config.types.js';
import { configSchema, memorySchema, sessionRolesSchema } from '../schemas/config.schema.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { SettingsService, leadReplacementSettingsOf, memorySettingsOf, type MemorySettings } from './SettingsService.js';
import { CryptoService } from './CryptoService.js';
import { AuthService } from './AuthService.js';
import { SessionManager } from './SessionManager.js';
import { AppError } from '../utils/errors.js';

// FR-MEM-011 — the lead replacement approval timeout and what happens to a replaced lead.
// FR-MEM-023 — the memory.enabled switch.

interface Harness {
  service: SettingsService;
  configPath: string;
  store: RuntimeConfigStore;
  memorySettings: MemorySettings[];
  dispose: () => Promise<void>;
}

async function harness(): Promise<Harness> {
  const fixture = createConfigFixture();
  const memorySettings: MemorySettings[] = [];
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
  }, 'linux');
  return { service, configPath, store, memorySettings, dispose: () => fs.rm(tempDir, { recursive: true, force: true }) };
}

test('FR-MEM-011 AC-4: without the keys the values are 60 seconds and a regular session', async () => {
  assert.deepEqual(sessionRolesSchema.parse({}), { approvalTimeoutSeconds: 60, replacedLead: 'regular' });
  assert.deepEqual(sessionRolesSchema.parse(undefined), { approvalTimeoutSeconds: 60, replacedLead: 'regular' });
  for (const bad of [{ approvalTimeoutSeconds: 14 }, { approvalTimeoutSeconds: 601 }, { replacedLead: 'lead' }]) {
    assert.equal(sessionRolesSchema.safeParse(bad).success, false, JSON.stringify(bad));
  }
  const h = await harness();
  try {
    assert.deepEqual(h.service.getSettingsSnapshot().values.sessionRoles, { approvalTimeoutSeconds: 60, replacedLead: 'regular' });
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-011 AC-2: the server refuses out-of-range values with 400 VALIDATION_ERROR and keeps the old ones', async () => {
  const h = await harness();
  try {
    const before = await fs.readFile(h.configPath, 'utf-8');
    for (const bad of [
      { approvalTimeoutSeconds: 14 }, { approvalTimeoutSeconds: 601 }, { approvalTimeoutSeconds: 30.5 },
      { approvalTimeoutSeconds: 'abc' }, { replacedLead: 'lead' },
    ]) {
      assert.throws(
        () => h.service.savePatch({ sessionRoles: bad } as never),
        (error: unknown) => error instanceof AppError && error.statusCode === 400 && error.code === 'VALIDATION_ERROR',
        JSON.stringify(bad),
      );
    }
    assert.equal(await fs.readFile(h.configPath, 'utf-8'), before);
    assert.deepEqual(h.store.getEditableValues().sessionRoles, { approvalTimeoutSeconds: 60, replacedLead: 'regular' });
    for (const seconds of [15, 600]) {
      h.service.savePatch({ sessionRoles: { approvalTimeoutSeconds: seconds } } as never);
      assert.equal(h.store.getEditableValues().sessionRoles.approvalTimeoutSeconds, seconds);
    }
  } finally {
    await h.dispose();
  }
});

test('FR-MEM-011 AC-4/AC-5: a saved value is live at once and written to the config file, so a restart keeps it', async () => {
  const h = await harness();
  try {
    const response = h.service.savePatch({ sessionRoles: { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' } } as never);
    assert.deepEqual(response.values.sessionRoles, { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' });
    assert.ok(response.applySummary.immediate.includes('sessionRoles.approvalTimeoutSeconds'));
    assert.ok(response.applySummary.immediate.includes('sessionRoles.replacedLead'));
    assert.deepEqual(h.store.getEditableValues().sessionRoles, { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' });
    // FR-MEM-011 AC-5: what the role registry reads for the next request.
    assert.deepEqual(leadReplacementSettingsOf(h.store.getEditableValues()), { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' });

    const saved = JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config;
    assert.deepEqual(saved.sessionRoles, { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' });
    assert.equal(saved.session.idleDelayMs, 200, 'the other keys stay');
    const restarted = new RuntimeConfigStore(configSchema.parse(saved) as Config, 'linux');
    assert.deepEqual(restarted.getEditableValues().sessionRoles, { approvalTimeoutSeconds: 120, replacedLead: 'coordinator' });

    // One key again: the other stays and the existing block is rewritten in place.
    h.service.savePatch({ sessionRoles: { approvalTimeoutSeconds: 45 } } as never);
    const again = JSON5.parse(await fs.readFile(h.configPath, 'utf-8')) as Config;
    assert.deepEqual(again.sessionRoles, { approvalTimeoutSeconds: 45, replacedLead: 'coordinator' });
  } finally {
    await h.dispose();
  }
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
    h.service.savePatch({ sessionRoles: { approvalTimeoutSeconds: 90 } } as never);
    assert.equal(h.memorySettings.length, 2, 'a save that does not touch memory does not call the listener');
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
