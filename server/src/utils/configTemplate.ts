import type { BootstrapConfig, PTYConfig } from '../types/config.types.js';
import { getBootstrapPtyDefaults } from './ptyPlatformPolicy.js';

const DEFAULT_BOOTSTRAP: BootstrapConfig = {
  allowedIps: [],
};

function renderArray(values: string[]): string {
  return `[${values.map((value) => JSON.stringify(value)).join(', ')}]`;
}

export function renderBootstrapConfigTemplate(platform: NodeJS.Platform): string {
  const ptyDefaults: Pick<PTYConfig, 'useConpty' | 'windowsPowerShellBackend' | 'shell'> =
    getBootstrapPtyDefaults(platform);

  return `{
  // BuilderGate Server Configuration
  // Created automatically on first run.
  // Initial administrator password is configured in the browser bootstrap flow.

  server: {
    port: 2002,
  },

  pty: {
    termName: "xterm-256color",
    defaultCols: 80,
    defaultRows: 24,
    useConpty: ${ptyDefaults.useConpty},
    windowsPowerShellBackend: ${JSON.stringify(ptyDefaults.windowsPowerShellBackend)},
    scrollbackLines: 1000,
    maxSnapshotBytes: 2097152,
    shell: ${JSON.stringify(ptyDefaults.shell)},
  },

  session: {
    idleDelayMs: 200,
    runningDelayMs: 250,
    processCleanup: {
      mode: "observe",
      gracefulWaitMs: 750,
      forceWaitMs: 1500,
      descendantSampleLimit: 64,
    },
  },

  realtime: {
    wsTransportMode: "unified",
  },

  resourceLimits: {
    headless: {
      pendingOutputMaxBytes: 8388608,
      pendingOutputMaxChunks: 1024,
      writeLagWarnMs: 500,
      writeBatchMaxBytes: 65536,
      overflowPolicy: "degrade-headless",
    },
    ws: {
      serverBufferedHighWaterBytes: 8388608,
      serverBufferedHardLimitBytes: 33554432,
      perClientOutputQueueMaxBytes: 2097152,
      perClientControlQueueMaxBytes: 262144,
      outputCoalesceWindowMs: 16,
    },
    clientWs: {
      inputBackpressureBytes: 1048576,
      hardReconnectBytes: 4194304,
    },
    terminal: {
      visibleOutputQueueMaxBytes: 4194304,
      visibleOutputMaxChunks: 512,
      visibleFlushBudgetBytes: 262144,
      visibleFlushFrameBudgetMs: 7,
      checkpointMaxBytes: 4194304,
      checkpointMaxChunks: 512,
      checkpointChunkBytes: 65536,
      hiddenOutputPolicy: "snapshot-restore",
      hiddenOutputTailBytes: 262144,
      inputQueueMaxBytes: 65536,
      inputQueueMaxCount: 512,
      inputQueueTtlMs: 1500,
      transportOutboxMaxBytes: 65536,
      transportOutboxTtlMs: 1500,
      scrollbackLines: 10000,
    },
    snapshots: {
      perSnapshotMaxChars: 2000000,
      totalStorageBudgetChars: 3000000,
      maxEntries: 16,
      tombstoneTtlMs: 86400000,
    },
    workspaceRuntime: {
      maxLiveWorkspaces: 10,
      maxLiveTerminals: 32,
      hiddenRuntimeTtlMs: 600000,
    },
    telemetry: {
      recentEventLimit: 256,
    },
  },

  stabilityModes: {
    headlessQueueMode: "observe",
    wsSendMode: "safe-send-enforce",
    frontendRuntimeResidency: "bounded",
  },

  ssl: {
    certPath: "",
    keyPath: "",
    caPath: "",
  },

  security: {
    // SEC-BGSTAB-001: OSC52 clipboard policy. Writes are allowed by default; set false to
    // harden a deployment. There is deliberately no read switch -- OSC52 reads are denied
    // unconditionally and no setting can enable them. Not editable from Settings: AC-2 makes
    // this a deployment decision, not a runtime one.
    osc52: {
      allowWrite: true,
    },
    cors: {
      allowedOrigins: [],
      credentials: true,
      maxAge: 86400,
    },
  },

  bootstrap: {
    allowedIps: ${renderArray(DEFAULT_BOOTSTRAP.allowedIps)},
  },

  auth: {
    password: "",
    durationMs: 1800000,
    jwtSecret: "",
    localhostPasswordOnly: false,
    localhostNoAuth: false,
    refreshGraceSeconds: 180,
  },

  fileManager: {
    maxFileSize: 1048576,
    maxDirectoryEntries: 10000,
    blockedExtensions: [".exe", ".dll", ".so", ".bin"],
    blockedPaths: [".ssh", ".gnupg", ".aws"],
    cwdCacheTtlMs: 1000,
    gitQuickTimeoutMs: 10000,
    gitTimeoutMs: 20000,
    allowOutsideSessionFiles: false,
  },

  workspace: {
    dataPath: "./data/workspaces.json",
    maxTabsPerWorkspace: 8,
    flushDebounceMs: 5000,
    terminalTitleDebounceMs: 250,
    restoreInputDelayMs: 600,
    restoreAgentStaggerMs: 3000,
  },

  twoFactor: {
    enabled: false,
    externalOnly: false,
    issuer: "BuilderGate",
    accountName: "admin",
  },
}
`;
}
