import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { EditableSettingsKey, FieldCapability, SettingsSnapshot } from '../../src/types/settings.ts';
import {
  getClientWsResourceLimits,
  getFrontendRuntimeResidencyMode,
  getRuntimeConfigVersion,
  getSnapshotResourceLimits,
  getOsc52AllowWrite,
  getTerminalResourceLimits,
  getWsTransportMode,
  getWorkspaceRuntimeResourceLimits,
  initializeInputReliabilityMode,
  reloadRuntimeConfig,
  subscribeRuntimeConfigChanges,
} from '../../src/utils/inputReliabilityMode.ts';
import { evaluateOsc52Request } from '../../src/utils/terminalOsc52.ts';
import * as terminalViewAttributesModule from '../../src/utils/terminalViewAttributes.ts';
import {
  createHiddenOutputState,
  resolveHiddenOutput,
} from '../../src/utils/terminalHiddenOutput.ts';
import {
  getCachedTerminalOutputResourceLimits,
  getOutputUtf8ByteLength,
  getTerminalOutputTextEncoderForTest,
  resetTerminalOutputHotPathCacheForTest,
} from '../../src/utils/terminalOutputHotPath.ts';
import { getTerminalSnapshotRemovalKey } from '../../src/utils/terminalSnapshot.ts';

const defaultCapability = {
  applyScope: 'immediate',
  available: true,
  writeOnly: false,
} satisfies FieldCapability;

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return Array.from(this.values.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

const settingsSnapshotCapabilities = {
  'auth.password': defaultCapability,
  'auth.durationMs': defaultCapability,
  'auth.localhostNoAuth': defaultCapability,
  'auth.refreshGraceSeconds': defaultCapability,
  'twoFactor.externalOnly': defaultCapability,
  'twoFactor.enabled': defaultCapability,
  'twoFactor.issuer': defaultCapability,
  'twoFactor.accountName': defaultCapability,
  'security.cors.allowedOrigins': defaultCapability,
  'security.cors.credentials': defaultCapability,
  'security.cors.maxAge': defaultCapability,
  'pty.termName': defaultCapability,
  'pty.defaultCols': defaultCapability,
  'pty.defaultRows': defaultCapability,
  'pty.useConpty': defaultCapability,
  'pty.windowsPowerShellBackend': defaultCapability,
  'pty.shell': defaultCapability,
  'session.idleDelayMs': defaultCapability,
  'session.autoSave.enabled': defaultCapability,
  'session.autoSave.intervalMinutes': defaultCapability,
  'session.snapshotRetention': defaultCapability,
  'fileManager.maxFileSize': defaultCapability,
  'fileManager.maxDirectoryEntries': defaultCapability,
  'fileManager.blockedExtensions': defaultCapability,
  'fileManager.blockedPaths': defaultCapability,
  'fileManager.cwdCacheTtlMs': defaultCapability,
  'fileManager.gitQuickTimeoutMs': defaultCapability,
  'fileManager.gitTimeoutMs': defaultCapability,
  'fileManager.allowOutsideSessionFiles': defaultCapability,
  'resourceLimits.headless.pendingOutputMaxBytes': defaultCapability,
  'resourceLimits.headless.pendingOutputMaxChunks': defaultCapability,
  'resourceLimits.headless.writeLagWarnMs': defaultCapability,
  'resourceLimits.headless.writeBatchMaxBytes': defaultCapability,
  'resourceLimits.headless.overflowPolicy': defaultCapability,
  'resourceLimits.ws.serverBufferedHighWaterBytes': defaultCapability,
  'resourceLimits.ws.serverBufferedHardLimitBytes': defaultCapability,
  'resourceLimits.ws.perClientOutputQueueMaxBytes': defaultCapability,
  'resourceLimits.ws.perClientControlQueueMaxBytes': defaultCapability,
  'resourceLimits.ws.outputCoalesceWindowMs': defaultCapability,
  'resourceLimits.clientWs.inputBackpressureBytes': defaultCapability,
  'resourceLimits.clientWs.hardReconnectBytes': defaultCapability,
  'resourceLimits.terminal.visibleOutputQueueMaxBytes': defaultCapability,
  'resourceLimits.terminal.visibleOutputMaxChunks': defaultCapability,
  'resourceLimits.terminal.visibleFlushBudgetBytes': defaultCapability,
  'resourceLimits.terminal.visibleFlushFrameBudgetMs': defaultCapability,
  'resourceLimits.terminal.checkpointMaxBytes': defaultCapability,
  'resourceLimits.terminal.checkpointChunkBytes': defaultCapability,
  'resourceLimits.terminal.checkpointMaxChunks': defaultCapability,
  'resourceLimits.terminal.inputQueueMaxCount': defaultCapability,
  'resourceLimits.terminal.hiddenOutputPolicy': defaultCapability,
  'resourceLimits.terminal.hiddenOutputTailBytes': defaultCapability,
  'resourceLimits.terminal.inputQueueMaxBytes': defaultCapability,
  'resourceLimits.terminal.inputQueueTtlMs': defaultCapability,
  'resourceLimits.terminal.transportOutboxMaxBytes': defaultCapability,
  'resourceLimits.terminal.transportOutboxTtlMs': defaultCapability,
  'resourceLimits.terminal.scrollbackLines': defaultCapability,
  'resourceLimits.snapshots.perSnapshotMaxChars': defaultCapability,
  'resourceLimits.snapshots.totalStorageBudgetChars': defaultCapability,
  'resourceLimits.snapshots.maxEntries': defaultCapability,
  'resourceLimits.snapshots.tombstoneTtlMs': defaultCapability,
  'resourceLimits.workspaceRuntime.maxLiveWorkspaces': defaultCapability,
  'resourceLimits.workspaceRuntime.maxLiveTerminals': defaultCapability,
  'resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs': defaultCapability,
  'resourceLimits.telemetry.recentEventLimit': defaultCapability,
  'stabilityModes.headlessQueueMode': defaultCapability,
  'stabilityModes.wsSendMode': defaultCapability,
  'stabilityModes.frontendRuntimeResidency': defaultCapability,
  'memory.enabled': defaultCapability,
  'sessionBoard.enabled': defaultCapability,
  'diagnostics.inputLatencyLog': defaultCapability,
} satisfies Record<EditableSettingsKey, FieldCapability>;

const settingsSnapshotWithWriteHiddenPolicy = {
  values: {
    auth: { durationMs: 86_400_000, localhostNoAuth: false, refreshGraceSeconds: 180 },
    twoFactor: {
      enabled: false,
      externalOnly: false,
      issuer: 'BuilderGate',
      accountName: 'admin',
    },
    security: {
      cors: {
        allowedOrigins: [],
        credentials: true,
        maxAge: 86_400,
      },
    },
    pty: {
      termName: 'xterm-256color',
      defaultCols: 80,
      defaultRows: 24,
      useConpty: true,
      windowsPowerShellBackend: 'inherit',
      shell: 'auto',
    },
    session: {
      idleDelayMs: 2_000,
      autoSave: { enabled: true, intervalMinutes: 5 },
      snapshotRetention: 10,
    },
    fileManager: {
      maxFileSize: 10_485_760,
      maxDirectoryEntries: 1_000,
      blockedExtensions: [],
      blockedPaths: [],
      cwdCacheTtlMs: 30_000,
      gitQuickTimeoutMs: 10_000,
      gitTimeoutMs: 20_000,
    },
    resourceLimits: {
      headless: {
        pendingOutputMaxBytes: 1_048_576,
        pendingOutputMaxChunks: 1024,
        writeLagWarnMs: 250,
        writeBatchMaxBytes: 65_536,
        overflowPolicy: 'degrade-headless',
      },
      ws: {
        serverBufferedHighWaterBytes: 1_048_576,
        serverBufferedHardLimitBytes: 8_388_608,
        perClientOutputQueueMaxBytes: 4_194_304,
        perClientControlQueueMaxBytes: 262_144,
        outputCoalesceWindowMs: 16,
      },
      clientWs: {
        inputBackpressureBytes: 524_288,
        hardReconnectBytes: 4_194_304,
      },
      terminal: {
        visibleOutputQueueMaxBytes: 1_048_576,
        visibleOutputMaxChunks: 1024,
        visibleFlushBudgetBytes: 65_536,
        visibleFlushFrameBudgetMs: 7,
        checkpointMaxBytes: 4_194_304,
        checkpointMaxChunks: 512,
        checkpointChunkBytes: 65_536,
        hiddenOutputPolicy: 'write-hidden',
        hiddenOutputTailBytes: 262_144,
        inputQueueMaxBytes: 65_536,
        inputQueueMaxCount: 512,
        inputQueueTtlMs: 5_000,
        transportOutboxMaxBytes: 65_536,
        transportOutboxTtlMs: 5_000,
        scrollbackLines: 10_000,
      },
      snapshots: {
        perSnapshotMaxChars: 1_000_000,
        totalStorageBudgetChars: 20_000_000,
        maxEntries: 50,
        tombstoneTtlMs: 300_000,
      },
      workspaceRuntime: {
        maxLiveWorkspaces: 2,
        maxLiveTerminals: 8,
        hiddenRuntimeTtlMs: 300_000,
      },
      telemetry: {
        // Retired leaf: still present in on-disk configs, absent from the type.
        ...{ sampleIntervalMs: 30_000 },
        recentEventLimit: 200,
      },
    },
    stabilityModes: {
      headlessQueueMode: 'observe',
      wsSendMode: 'direct',
      frontendRuntimeResidency: 'legacy',
    },
    memory: { enabled: true },
    sessionBoard: { enabled: true },
    diagnostics: { inputLatencyLog: false },
  },
  capabilities: settingsSnapshotCapabilities,
  secretState: {
    authPasswordConfigured: true,
    smtpPasswordConfigured: false,
  },
  excludedSections: [],
} satisfies SettingsSnapshot;

test('settings snapshot type accepts legacy write-hidden terminal policy', () => {
  assert.equal(settingsSnapshotWithWriteHiddenPolicy.values.resourceLimits.terminal.hiddenOutputPolicy, 'write-hidden');
});

test('REL-BGSTAB-007 AC-1 browser xterm options use the configured terminal scrollback policy', () => {
  const signature = 'browser xterm scrollback must use the configured resourceLimits.terminal.scrollbackLines value';
  const resolveTerminalXtermOptions = (
    terminalViewAttributesModule as Record<string, unknown>
  ).resolveTerminalXtermOptions;

  assert.equal(
    typeof resolveTerminalXtermOptions,
    'function',
    `${signature}; terminal view attributes must expose a pure xterm-options resolver`,
  );
  if (typeof resolveTerminalXtermOptions !== 'function') return;

  for (const scrollbackLines of [9_999, 10_001]) {
    const options = (resolveTerminalXtermOptions as (
      limits: Readonly<{ scrollbackLines: number }>
    ) => Readonly<{ scrollback: number }>)(Object.freeze({ scrollbackLines }));
    assert.equal(options.scrollback, scrollbackLines, signature);
  }
});

test('runtime config loads terminal hidden output limits from public payload', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    resourceLimits: {
      terminal: {
        hiddenOutputPolicy: 'debug-tail',
        hiddenOutputTailBytes: 4096,
      },
    },
  }), { status: 200 });

  try {
    const mode = await initializeInputReliabilityMode();

    assert.equal(mode, 'queue');
    assert.deepEqual(getTerminalResourceLimits(), {
      visibleOutputQueueMaxBytes: 4_194_304,
      visibleOutputMaxChunks: 512,
      visibleFlushBudgetBytes: 262_144,
      visibleFlushFrameBudgetMs: 7,
      checkpointMaxBytes: 4_194_304,
      checkpointMaxChunks: 512,
      checkpointChunkBytes: 65_536,
      hiddenOutputPolicy: 'debug-tail',
      hiddenOutputTailBytes: 4096,
      inputQueueMaxBytes: 65_536,
      inputQueueMaxCount: 512,
      inputQueueTtlMs: 1500,
      transportOutboxMaxBytes: 65_536,
      transportOutboxTtlMs: 1500,
      scrollbackLines: 10_000,
    });
    const decision = resolveHiddenOutput(createHiddenOutputState(), {
      isVisible: false,
      byteLength: 5,
      data: 'abcde',
      ...getTerminalResourceLimits(),
    });
    assert.equal(decision.nextState.debugTail, 'abcde');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime config loads all public resource limit sections from public payload', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    wsTransportMode: 'split-shadow',
    stabilityModes: {
      frontendRuntimeResidency: 'bounded',
    },
    resourceLimits: {
      clientWs: {
        inputBackpressureBytes: 2_000_000,
        hardReconnectBytes: 8_000_000,
      },
      terminal: {
        visibleOutputQueueMaxBytes: 9_000_000,
        visibleOutputMaxChunks: 1024,
        visibleFlushBudgetBytes: 512_000,
        visibleFlushFrameBudgetMs: 21, // #101: NOT the 7ms default -- a fixture at the default cannot tell applied from defaulted
        checkpointMaxBytes: 9_000_000,
        checkpointMaxChunks: 512,
        checkpointChunkBytes: 65_536,
        hiddenOutputPolicy: 'debug-tail',
        hiddenOutputTailBytes: 4096,
        inputQueueMaxBytes: 128_000,
        inputQueueMaxCount: 512,
        inputQueueTtlMs: 2500,
        transportOutboxMaxBytes: 256_000,
        transportOutboxTtlMs: 3500,
        scrollbackLines: 20_000,
      },
      snapshots: {
        perSnapshotMaxChars: 1_500_000,
        totalStorageBudgetChars: 6_000_000,
        maxEntries: 32,
        tombstoneTtlMs: 120_000,
      },
      workspaceRuntime: {
        maxLiveWorkspaces: 5,
        maxLiveTerminals: 20,
        hiddenRuntimeTtlMs: 30_000,
      },
    },
  }), { status: 200 });

  try {
    const mode = await initializeInputReliabilityMode();

    assert.equal(mode, 'queue');
    assert.equal(getWsTransportMode(), 'split-shadow');
    assert.equal(getFrontendRuntimeResidencyMode(), 'bounded');
    assert.deepEqual(getClientWsResourceLimits(), {
      inputBackpressureBytes: 2_000_000,
      hardReconnectBytes: 8_000_000,
    });
    assert.deepEqual(getTerminalResourceLimits(), {
      visibleOutputQueueMaxBytes: 9_000_000,
      visibleOutputMaxChunks: 1024,
      visibleFlushBudgetBytes: 512_000,
      visibleFlushFrameBudgetMs: 21, // #101: NOT the 7ms default -- a fixture at the default cannot tell applied from defaulted
      checkpointMaxBytes: 9_000_000,
      checkpointMaxChunks: 512,
      checkpointChunkBytes: 65_536,
      hiddenOutputPolicy: 'debug-tail',
      hiddenOutputTailBytes: 4096,
      inputQueueMaxBytes: 128_000,
      inputQueueMaxCount: 512,
      inputQueueTtlMs: 2500,
      transportOutboxMaxBytes: 256_000,
      transportOutboxTtlMs: 3500,
      scrollbackLines: 20_000,
    });
    assert.deepEqual(getSnapshotResourceLimits(), {
      perSnapshotMaxChars: 1_500_000,
      totalStorageBudgetChars: 6_000_000,
      maxEntries: 32,
      tombstoneTtlMs: 120_000,
    });
    assert.deepEqual(getWorkspaceRuntimeResourceLimits(), {
      maxLiveWorkspaces: 5,
      maxLiveTerminals: 20,
      hiddenRuntimeTtlMs: 30_000,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime config publishes a version change after successful initialization', async () => {
  const originalFetch = globalThis.fetch;
  const beforeVersion = getRuntimeConfigVersion();
  let notifiedVersion: number | null = null;
  const unsubscribe = subscribeRuntimeConfigChanges(() => {
    notifiedVersion = getRuntimeConfigVersion();
  });
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    resourceLimits: {
      terminal: {
        visibleOutputQueueMaxBytes: 1_000_000,
      },
    },
  }), { status: 200 });

  try {
    await initializeInputReliabilityMode();

    assert.equal(getRuntimeConfigVersion(), beforeVersion + 1);
    assert.equal(notifiedVersion, beforeVersion + 1);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});

test('reloadRuntimeConfig publishes a version change after successful reload', async () => {
  const originalFetch = globalThis.fetch;
  const beforeVersion = getRuntimeConfigVersion();
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'strict',
    stabilityModes: {
      frontendRuntimeResidency: 'bounded',
    },
  }), { status: 200 });

  try {
    const mode = await reloadRuntimeConfig();

    assert.equal(mode, 'strict');
    assert.equal(getRuntimeConfigVersion(), beforeVersion + 1);
    assert.equal(getFrontendRuntimeResidencyMode(), 'bounded');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('terminal output hot path reuses a singleton TextEncoder for UTF-8 byte length', () => {
  const encoder = getTerminalOutputTextEncoderForTest();

  assert.equal(getOutputUtf8ByteLength('abc'), 3);
  assert.equal(getOutputUtf8ByteLength('한'), 3);
  assert.equal(getTerminalOutputTextEncoderForTest(), encoder);
});

test('terminal output hot path caches resource limits until runtime config version changes', async () => {
  const originalFetch = globalThis.fetch;
  resetTerminalOutputHotPathCacheForTest();
  globalThis.fetch = async () => new Response(JSON.stringify({
    resourceLimits: {
      terminal: {
        hiddenOutputTailBytes: 111,
      },
    },
  }), { status: 200 });

  try {
    await initializeInputReliabilityMode();
    const first = getCachedTerminalOutputResourceLimits();
    const second = getCachedTerminalOutputResourceLimits();
    assert.equal(first, second);
    assert.equal(first.hiddenOutputTailBytes, 111);

    globalThis.fetch = async () => new Response(JSON.stringify({
      resourceLimits: {
        terminal: {
          hiddenOutputTailBytes: 222,
        },
      },
    }), { status: 200 });
    await reloadRuntimeConfig();
    const third = getCachedTerminalOutputResourceLimits();

    assert.notEqual(third, first);
    assert.equal(third.hiddenOutputTailBytes, 222);
  } finally {
    resetTerminalOutputHotPathCacheForTest();
    globalThis.fetch = originalFetch;
  }
});

test('reloadRuntimeConfig cleans expired snapshot tombstones using runtime limits', async () => {
  const originalFetch = globalThis.fetch;
  const originalLocalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  const storage = new MemoryStorage();
  const sessionId = 'session-expired-tombstone';
  storage.setItem(getTerminalSnapshotRemovalKey(sessionId), JSON.stringify({
    schemaVersion: 1,
    sessionId,
    savedAt: '2026-05-01T00:00:00.000Z',
  }));
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: storage,
  });
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'strict',
    resourceLimits: {
      snapshots: {
        tombstoneTtlMs: 1000,
      },
    },
  }), { status: 200 });

  try {
    await reloadRuntimeConfig();

    assert.equal(storage.getItem(getTerminalSnapshotRemovalKey(sessionId)), null);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLocalStorage) {
      Object.defineProperty(globalThis, 'localStorage', originalLocalStorage);
    } else {
      delete (globalThis as { localStorage?: Storage }).localStorage;
    }
  }
});

test('runtime config falls back to Wave7 hidden output defaults for invalid terminal hidden output limits', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'strict',
    resourceLimits: {
      terminal: {
        hiddenOutputPolicy: 'write-hidden',
        hiddenOutputTailBytes: -1,
      },
    },
  }), { status: 200 });

  try {
    const mode = await initializeInputReliabilityMode();

    assert.equal(mode, 'strict');
    assert.deepEqual(getTerminalResourceLimits(), {
      visibleOutputQueueMaxBytes: 4_194_304,
      visibleOutputMaxChunks: 512,
      visibleFlushBudgetBytes: 262_144,
      visibleFlushFrameBudgetMs: 7,
      checkpointMaxBytes: 4_194_304,
      checkpointMaxChunks: 512,
      checkpointChunkBytes: 65_536,
      hiddenOutputPolicy: 'snapshot-restore',
      hiddenOutputTailBytes: 262_144,
      inputQueueMaxBytes: 65_536,
      inputQueueMaxCount: 512,
      inputQueueTtlMs: 1500,
      transportOutboxMaxBytes: 65_536,
      transportOutboxTtlMs: 1500,
      scrollbackLines: 10_000,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime config falls back to defaults for invalid resource limit sections', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'strict',
    resourceLimits: {
      clientWs: {
        inputBackpressureBytes: 4_000_000,
        hardReconnectBytes: 1_000_000,
      },
      terminal: {
        visibleOutputQueueMaxBytes: -1,
        visibleOutputMaxChunks: 0,
        visibleFlushBudgetBytes: 1.5,
        visibleFlushFrameBudgetMs: 7,
        checkpointMaxBytes: -1,
        hiddenOutputPolicy: 'write-hidden',
        hiddenOutputTailBytes: -1,
        inputQueueMaxBytes: Number.POSITIVE_INFINITY,
        inputQueueTtlMs: '1500',
        transportOutboxMaxBytes: -100,
        transportOutboxTtlMs: null,
        scrollbackLines: -10,
      },
      snapshots: {
        perSnapshotMaxChars: 4_000_000,
        totalStorageBudgetChars: 2_000_000,
        maxEntries: 0,
        tombstoneTtlMs: -1,
      },
      workspaceRuntime: {
        maxLiveWorkspaces: 0,
        maxLiveTerminals: -5,
        hiddenRuntimeTtlMs: -1,
      },
    },
  }), { status: 200 });

  try {
    const mode = await initializeInputReliabilityMode();

    assert.equal(mode, 'strict');
    assert.deepEqual(getClientWsResourceLimits(), {
      inputBackpressureBytes: 1_048_576,
      hardReconnectBytes: 4_194_304,
    });
    assert.deepEqual(getTerminalResourceLimits(), {
      visibleOutputQueueMaxBytes: 4_194_304,
      visibleOutputMaxChunks: 512,
      visibleFlushBudgetBytes: 262_144,
      visibleFlushFrameBudgetMs: 7,
      checkpointMaxBytes: 4_194_304,
      checkpointMaxChunks: 512,
      checkpointChunkBytes: 65_536,
      hiddenOutputPolicy: 'snapshot-restore',
      hiddenOutputTailBytes: 262_144,
      inputQueueMaxBytes: 65_536,
      inputQueueMaxCount: 512,
      inputQueueTtlMs: 1500,
      transportOutboxMaxBytes: 65_536,
      transportOutboxTtlMs: 1500,
      scrollbackLines: 10_000,
    });
    assert.deepEqual(getSnapshotResourceLimits(), {
      perSnapshotMaxChars: 2_000_000,
      totalStorageBudgetChars: 3_000_000,
      maxEntries: 16,
      tombstoneTtlMs: 86_400_000,
    });
    assert.deepEqual(getWorkspaceRuntimeResourceLimits(), {
      maxLiveWorkspaces: 10,
      maxLiveTerminals: 32,
      hiddenRuntimeTtlMs: 600_000,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime config falls back to unified for invalid websocket transport mode', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    wsTransportMode: 'dual-fast',
  }), { status: 200 });

  try {
    await initializeInputReliabilityMode();

    assert.equal(getWsTransportMode(), 'unified');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('runtime config accepts split websocket transport mode', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    wsTransportMode: 'split',
  }), { status: 200 });

  try {
    await initializeInputReliabilityMode();

    assert.equal(getWsTransportMode(), 'split');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


// --- SEC-BGSTAB-001 AC-2: the OSC52 switch must survive the transport ------------
//
// THE LOAD-BEARING DIRECTION IS `false`, NOT THE DEFAULT.
//
// A test that only checks the default is satisfied by a transport that publishes nothing at
// all -- which was literally the state before #20 rehomed this key, and it would have passed.
// The dangerous case is the other one: an operator hardens a deployment with
// allowWrite: false, the publish path drops it or the parser ignores it, and the browser
// allows OSC52 writes anyway. The server honours the switch, the page does not, and nothing
// goes red. That is a security control failing open with no signal.

function securityPayloadResponse(security: unknown): () => Promise<Response> {
  return async () => new Response(JSON.stringify({
    inputReliabilityMode: 'queue',
    security,
  }), { status: 200 });
}

test('SEC-BGSTAB-001 AC-2 a hardened allowWrite:false survives the runtime-config transport', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = securityPayloadResponse({ osc52: { allowWrite: false } });

  try {
    await initializeInputReliabilityMode();
    assert.equal(getOsc52AllowWrite(), false, 'a hardened deployment must reach the browser');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SEC-BGSTAB-014 AC-3 the runtime config is asked for with the login, and a refusal keeps what was known', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { length: 0, key: () => null, getItem: (key: string) => (key === 'cws_auth_token' ? 'jwt-token' : null), setItem: () => {}, removeItem: () => {} },
  });
  const sent: Array<string | null> = [];
  const answer = (respond: () => Promise<Response>) => {
    globalThis.fetch = async (_input, init) => { sent.push(new Headers(init?.headers).get('Authorization')); return respond(); };
  };

  try {
    answer(securityPayloadResponse({ osc52: { allowWrite: false } }));
    await initializeInputReliabilityMode();
    answer(async () => new Response('{}', { status: 401 }));
    await initializeInputReliabilityMode();
    assert.deepEqual(sent, ['Bearer jwt-token', 'Bearer jwt-token']);
    assert.equal(getOsc52AllowWrite(), false, 'an expired login must not reopen a hardened switch');
  } finally {
    globalThis.fetch = originalFetch;
    if (originalStorage) Object.defineProperty(globalThis, 'localStorage', originalStorage);
    else Reflect.deleteProperty(globalThis, 'localStorage');
  }
});

test('SEC-BGSTAB-001 AC-2 a hardened false actually refuses an OSC52 write end to end', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = securityPayloadResponse({ osc52: { allowWrite: false } });

  try {
    await initializeInputReliabilityMode();
    // The switch is only worth transporting if the policy honours it. This is the assertion
    // that would have caught "the server refuses, the browser allows".
    const decision = evaluateOsc52Request(`c;${Buffer.from('x', 'utf-8').toString('base64')}`, {
      allowWrite: getOsc52AllowWrite(),
    });
    assert.equal(decision.kind, 'deny-write-disabled');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SEC-BGSTAB-001 AC-2 an absent security section leaves writes allowed', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = securityPayloadResponse(undefined);

  try {
    await initializeInputReliabilityMode();
    // Fail-open by design, per AC-2: writes are allowed unless a deployment turns them off.
    assert.equal(getOsc52AllowWrite(), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SEC-BGSTAB-001 AC-2 a non-boolean allowWrite does not silently disable writes', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = securityPayloadResponse({ osc52: { allowWrite: 'false' } });

  try {
    await initializeInputReliabilityMode();
    // Boundary: the string 'false' is not a boolean. Coercing it would let a malformed
    // payload disable a feature; only an explicit boolean false turns writes off.
    assert.equal(getOsc52AllowWrite(), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('SEC-BGSTAB-001 AC-1 no read switch arrives over the transport', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = securityPayloadResponse({ osc52: { allowWrite: true, allowRead: true } });

  try {
    await initializeInputReliabilityMode();
    // The server schema rejects such a key, but even if one arrived there is no parser path
    // that could carry it: the browser exposes one boolean and nothing else.
    assert.equal(getOsc52AllowWrite(), true);
    assert.equal(evaluateOsc52Request('c;?', { allowWrite: true }).kind, 'deny-read');
  } finally {
    globalThis.fetch = originalFetch;
  }
});
