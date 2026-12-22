/**
 * Configuration Validation Schemas using Zod
 * Phase 1: Security Infrastructure
 */

import { z } from 'zod';
import { AUTH_DEFAULTS } from '../utils/constants.js';

// ============================================================================
// SSL Schema
// ============================================================================

export const sslSchema = z.object({
  certPath: z.string().default(''),
  keyPath: z.string().default(''),
  caPath: z.string().default('')
});

// ============================================================================
// Security Schema
// ============================================================================

export const corsSchema = z.object({
  allowedOrigins: z.array(z.string()).default([]),
  credentials: z.boolean().default(true),
  maxAge: z.number().min(0).max(86400).default(86400)
});

// Hoisted above securitySchema: that schema now nests an osc52 block that uses it.
const defaultObject = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => value === undefined ? {} : value, schema);

export const securitySchema = z.object({
  cors: corsSchema,
  /**
   * SEC-BGSTAB-001: OSC52 clipboard 정책.
   *
   * #20 에서 `resourceLimits.terminal.osc52` 로부터 옮겨 왔다. 원래 자리는 AC-2 의
   * "기존 terminal 블록" 이라는 지시를 그대로 읽은 결과였지만, `resourceLimits` 는
   * **유계 자원** 의 namespace 다. 단위도 없고, 무엇이 admission 되지도 drain 되지도
   * 않으며, 상한을 줄여 조용히 절단될 것도 없는 boolean 이 거기 있으면 두 가지가
   * 잘못된다. 자원 스캐너가 정책 소비자로 오인하고(#20 에서 실제로 두 번 걸렸다),
   * 더 중요하게는 namespace 이름이 미래의 작성자에게 "이건 낮춰도 되는 수치" 라고
   * 말하게 된다. 지금 그것을 낮추는 코드가 없다는 사실은 구조가 아니라 우연이다.
   *
   * 옮기는 비용이 0 인 이유: 이 키는 오늘 추가됐고 릴리스된 적이 없다.
   *
   * 읽기 스위치는 여기에도 없다. 읽기는 영구 금지이며 .strict() 가 그것을 강제한다.
   */
  osc52: defaultObject(z.object({
    allowWrite: z.boolean().default(true),
  }).strict()),
});

// ============================================================================
// Server Schema
// ============================================================================

export const serverSchema = z.object({
  port: z.number().min(1).max(65535).default(2002)
});


export const realtimeSchema = defaultObject(z.object({
  wsTransportMode: z.enum(['unified', 'split-shadow', 'split']).default('unified'),
  // The binary data-plane rollout ladder (05 §8.2), orthogonal to the transport
  // mode above. `json` keeps the wire exactly as it is today, so a deployment
  // that never sets this behaves as it always has.
  // Optional, not `.default('json')`. MIG-BGSTAB-004 AC-1 makes the default a
  // function of the published evidence, and a zod default would fill the field
  // in before that resolution ever ran — the operator's "I did not configure
  // this" and "I chose json" would become the same value, and the flip could
  // never take effect.
  terminalWireFormat: z.enum(['json', 'binary-shadow', 'binary-optin', 'binary']).optional(),
}).strict());

// ============================================================================
// PTY Schema
// ============================================================================

const ptySchemaInput = z.object({
  termName: z.string().default('xterm-256color'),
  defaultCols: z.number().min(20).max(500).default(80),
  defaultRows: z.number().min(5).max(200).default(24),
  useConpty: z.boolean().default(false),
  // @req REL-BGSTAB-062 AC-1 AC-3
  bundledConpty: z.enum(['auto', 'always', 'never']).default('auto'),
  windowsPowerShellBackend: z.enum(['inherit', 'conpty', 'winpty']).default('inherit'),
  scrollbackLines: z.number().int().min(0).max(50000).default(1000),
  maxSnapshotBytes: z.number().int().min(1024).max(268435456).optional(),
  maxBufferSize: z.number().int().min(1024).max(268435456).optional(),
  shell: z.enum(['auto', 'powershell', 'wsl', 'bash', 'zsh', 'sh', 'cmd']).default('auto'),
});

export const ptySchema = ptySchemaInput.transform(({ maxBufferSize, maxSnapshotBytes, ...pty }) => ({
  ...pty,
  maxSnapshotBytes: maxSnapshotBytes ?? maxBufferSize ?? 2097152,
}));

// ============================================================================
// Session Schema
// ============================================================================

export const sessionProcessCleanupSchema = defaultObject(z.object({
  mode: z.enum(['legacy', 'observe', 'enforce']).default('observe'),
  gracefulWaitMs: z.number().int().min(0).max(60000).default(750),
  forceWaitMs: z.number().int().min(0).max(60000).default(1500),
  descendantSampleLimit: z.number().int().min(1).max(4096).default(64),
  identityProbeTimeoutMs: z.number().int().min(100).max(60000).default(10000),
}).strict());

export const sessionSchema = z.object({
  idleDelayMs: z.number().min(50).max(5000).default(200),
  runningDelayMs: z.number().min(0).max(2000).default(250),
  processCleanup: sessionProcessCleanupSchema,
  // FR-BGSTAB-020: Codex 감지 세션에 tui 억제 -c 설정 주입 여부 (기본 off — 감지 오탐 위험 완화).
  codexTuiSuppression: z.boolean().default(false),
  // FR-BGSTAB-043: new terminals carry CLAUDE_CODE_NO_FLICKER=1, so Claude Code starts in its fullscreen renderer.
  claudeFullscreenTui: z.boolean().default(true),
  // FR-AITUI-019 AC-1: the session auto save (FR-AITUI-016), on every 5 minutes by default.
  autoSave: defaultObject(z.object({
    enabled: z.boolean().default(true),
    intervalMinutes: z.number().int().min(5).max(1440).default(5),
  })),
  // FR-AITUI-019 AC-1: how many manual saves the list keeps (FR-AITUI-017 AC-3).
  snapshotRetention: z.number().int().min(1).max(100).default(10),
});

// ============================================================================
// Runtime Resource Limit Schemas
// ============================================================================

const bytesLimit = (min: number, max: number, defaultValue: number) =>
  z.number().int().min(min).max(max).default(defaultValue);

const countLimit = (min: number, max: number, defaultValue: number) =>
  z.number().int().min(min).max(max).default(defaultValue);

const durationLimit = (min: number, max: number, defaultValue: number) =>
  z.number().int().min(min).max(max).default(defaultValue);

export const headlessResourceLimitsSchema = defaultObject(z.object({
  pendingOutputMaxBytes: bytesLimit(1024, 268435456, 8388608),
  pendingOutputMaxChunks: countLimit(1, 65536, 1024),
  writeLagWarnMs: durationLimit(1, 60000, 500),
  writeBatchMaxBytes: bytesLimit(1024, 1048576, 65536),
  overflowPolicy: z.literal('degrade-headless').default('degrade-headless'),
}).strict());

export const wsResourceLimitsSchema = defaultObject(z.object({
  serverBufferedHighWaterBytes: bytesLimit(1024, 268435456, 8388608),
  serverBufferedHardLimitBytes: bytesLimit(1024, 536870912, 33554432),
  perClientOutputQueueMaxBytes: bytesLimit(1024, 268435456, 2097152),
  perClientControlQueueMaxBytes: bytesLimit(1024, 16777216, 262144),
  outputCoalesceWindowMs: durationLimit(1, 1000, 16),
}).strict()).superRefine((value, ctx) => {
  if (value.serverBufferedHardLimitBytes <= value.serverBufferedHighWaterBytes) {
    ctx.addIssue({
      code: 'custom',
      path: ['serverBufferedHardLimitBytes'],
      message: 'serverBufferedHardLimitBytes must be greater than serverBufferedHighWaterBytes',
    });
  }
});

export const clientWsResourceLimitsSchema = defaultObject(z.object({
  inputBackpressureBytes: bytesLimit(1024, 268435456, 1048576),
  hardReconnectBytes: bytesLimit(1024, 536870912, 4194304),
}).strict()).superRefine((value, ctx) => {
  if (value.hardReconnectBytes <= value.inputBackpressureBytes) {
    ctx.addIssue({
      code: 'custom',
      path: ['hardReconnectBytes'],
      message: 'hardReconnectBytes must be greater than inputBackpressureBytes',
    });
  }
});

export const terminalResourceLimitsSchema = defaultObject(z.object({
  visibleOutputQueueMaxBytes: bytesLimit(1024, 268435456, 4194304),
  visibleOutputMaxChunks: countLimit(1, 65536, 512),
  visibleFlushBudgetBytes: bytesLimit(1024, 16777216, 262144),
  // #101: the frame deadline the visible flush loop enforces. Its byte sibling above was
  // operator-tunable and this was not, so the 7ms default could not be moved at all.
  visibleFlushFrameBudgetMs: durationLimit(1, 100, 7),
  checkpointMaxBytes: bytesLimit(1024, 268435456, 4194304),
  // #70: the chunk half of the checkpoint budget. It used to resolve to the post-checkpoint
  // hold cap because the only production caller passed just that one, which is the same shape
  // REL-BGSTAB-023 fixed on the byte axis. The default is what it used to inherit.
  checkpointMaxChunks: countLimit(1, 65536, 512),
  // #78: the size of one checkpoint chunk. It was the hardcoded constant
  // TERMINAL_CHECKPOINT_CHUNK_BYTES, and #26 measured checkpoints crossing the browser's
  // acceptance limit on wide terminals with no way to adjust it. The default is that constant.
  checkpointChunkBytes: bytesLimit(1024, 16777216, 65536),
  hiddenOutputPolicy: z.enum(['write-hidden', 'snapshot-restore', 'debug-tail']).default('snapshot-restore'),
  hiddenOutputTailBytes: bytesLimit(0, 16777216, 262144),
  inputQueueMaxBytes: bytesLimit(1024, 16777216, 65536),
  // #72: input scope had bytes and a TTL but no COUNT, so the pending-input cap and the
  // settlement ledger cap borrowed the OUTPUT chunk cap -- an operator tuning output chunking
  // downward silently lowered how many inputs may be pending. The default is what they used
  // to inherit.
  inputQueueMaxCount: countLimit(1, 65536, 512),
  inputQueueTtlMs: durationLimit(1, 60000, 1500),
  transportOutboxMaxBytes: bytesLimit(1024, 16777216, 65536),
  transportOutboxTtlMs: durationLimit(1, 60000, 1500),
  scrollbackLines: countLimit(0, 50000, 10000),
}).strict());

export const snapshotResourceLimitsSchema = defaultObject(z.object({
  perSnapshotMaxChars: countLimit(1024, 50000000, 2000000),
  totalStorageBudgetChars: countLimit(1024, 200000000, 3000000),
  maxEntries: countLimit(1, 1024, 16),
  tombstoneTtlMs: durationLimit(1000, 604800000, 86400000),
}).strict()).superRefine((value, ctx) => {
  if (value.totalStorageBudgetChars < value.perSnapshotMaxChars) {
    ctx.addIssue({
      code: 'custom',
      path: ['totalStorageBudgetChars'],
      message: 'totalStorageBudgetChars must be greater than or equal to perSnapshotMaxChars',
    });
  }
});

export const workspaceRuntimeResourceLimitsSchema = defaultObject(z.object({
  maxLiveWorkspaces: countLimit(1, 10, 10),
  maxLiveTerminals: countLimit(1, 128, 32),
  hiddenRuntimeTtlMs: durationLimit(1000, 3600000, 600000),
}).strict());

export const telemetryResourceLimitsSchema = defaultObject(z.preprocess((value) => {
  // FR-BGSTAB-025: retire only this known legacy key; keep all other strict validation.
  if (value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.hasOwn(value, 'sampleIntervalMs')) {
    const { sampleIntervalMs: _retired, ...active } = value as Record<string, unknown>;
    return active;
  }
  return value;
}, z.object({
  recentEventLimit: countLimit(1, 10000, 256),
}).strict()));

export const resourceLimitsSchema = defaultObject(z.object({
  headless: headlessResourceLimitsSchema,
  ws: wsResourceLimitsSchema,
  clientWs: clientWsResourceLimitsSchema,
  terminal: terminalResourceLimitsSchema,
  snapshots: snapshotResourceLimitsSchema,
  workspaceRuntime: workspaceRuntimeResourceLimitsSchema,
  telemetry: telemetryResourceLimitsSchema,
}).strict());

export const stabilityModesSchema = defaultObject(z.object({
  headlessQueueMode: z.enum(['observe', 'bounded']).default('observe'),
  // @req MIG-BGSTAB-007 AC-1
  wsSendMode: z.enum(['direct', 'safe-send-observe', 'safe-send-enforce']).default('safe-send-enforce'),
  frontendRuntimeResidency: z.enum(['legacy', 'bounded', 'off']).default('bounded'),
}).strict());

// PERF-BGSTAB-021: the retained-model shadow comparison serializes and rehydrates the whole
// scrollback synchronously on the main thread (2.47 s at 10,000 lines), so it is opt-in.
export const terminalAuthoritySchema = defaultObject(z.object({
  shadowComparison: z.boolean().default(false),
}).strict());

// ============================================================================
// Two-Factor Authentication Schema (Phase 3)
// ============================================================================

export const twoFactorSchema = z.object({
  enabled: z.boolean().default(false),
  externalOnly: z.boolean().default(false),
  issuer: z.string().default('BuilderGate'),
  accountName: z.string().default('admin'),
});

export const bootstrapSchema = z.object({
  allowedIps: z.array(z.string()).default([]),
});

// ============================================================================
// Authentication Schema (Phase 2)
// ============================================================================

export const authSchema = z.object({
  password: z.preprocess((value) => {
    if (value == null) {
      return '';
    }
    return value;
  }, z.string()).default(''),
  // REL-BGSTAB-037: seven days by default (the former 30-minute default is migrated in
  // normalizeRawConfigForPlatform, before this schema runs).
  durationMs: z.number()
    .min(AUTH_DEFAULTS.MIN_SESSION_DURATION_MS)
    .max(AUTH_DEFAULTS.MAX_SESSION_DURATION_MS)
    .default(AUTH_DEFAULTS.SESSION_DURATION_MS),
  jwtSecret: z.string().default(''),
  localhostPasswordOnly: z.boolean().default(false),
  // FR-BGSTAB-034: a browser on this computer logs in without a password.
  localhostNoAuth: z.boolean().default(false),
  // REL-BGSTAB-045: seconds a refreshed token keeps working before it is revoked.
  refreshGraceSeconds: z.number().int().min(0).max(3600).default(180),
});

// ============================================================================
// File Manager Schema (Phase 4)
// ============================================================================

/** PERF-GIT-001 AC-11: git command time limits. Quick is status, rev-parse and the like. */
export const GIT_QUICK_TIMEOUT_MS_DEFAULT = 10_000;
export const GIT_TIMEOUT_MS_DEFAULT = 20_000;
export const GIT_TIMEOUT_MS_MIN = 1000;
export const GIT_TIMEOUT_MS_MAX = 300_000;

export const fileManagerSchema = z.object({
  maxFileSize: z.number().min(1024).max(104857600).default(1048576),
  maxDirectoryEntries: z.number().min(100).max(100000).default(10000),
  blockedExtensions: z.array(z.string()).default(['.exe', '.dll', '.so', '.bin']),
  blockedPaths: z.array(z.string()).default(['.ssh', '.gnupg', '.aws']),
  cwdCacheTtlMs: z.number().min(100).max(60000).default(1000),
  gitQuickTimeoutMs: z.number().int().min(GIT_TIMEOUT_MS_MIN).max(GIT_TIMEOUT_MS_MAX).default(GIT_QUICK_TIMEOUT_MS_DEFAULT),
  gitTimeoutMs: z.number().int().min(GIT_TIMEOUT_MS_MIN).max(GIT_TIMEOUT_MS_MAX).default(GIT_TIMEOUT_MS_DEFAULT),
  // IR-MDE-003: raw image reads have their own limit; maxFileSize stays the text limit.
  maxImageFileSize: z.number().min(1024).max(104857600).default(20971520),
  // FR-FEX-023 AC-4: one upload's size limit (1 MiB..100 GiB, default 2 GiB). The upload streams to disk.
  maxUploadFileSize: z.number().min(1048576).max(107374182400).default(2147483648),
  // FR-FOP-007 AC-4: what one extraction may write (1 MiB..1 TiB, default 10 GiB) and how many entries
  // it may hold (1..10,000,000, default 100,000). Checked before anything is written.
  maxExtractBytes: z.number().min(1048576).max(1099511627776).default(10737418240),
  maxExtractEntries: z.number().int().min(1).max(10000000).default(100000),
  // SEC-FOP-003 AC-1: read files outside the session folder read-only (#320); off unless the file says otherwise.
  allowOutsideSessionFiles: z.boolean().default(false),
});

// ============================================================================
// Workspace Schema (Step 7)
// ============================================================================

export const workspaceSchema = z.object({
  dataPath: z.string().default('./data/workspaces.json'),
  maxTabsPerWorkspace: z.number().min(1).max(16).default(8),
  flushDebounceMs: z.number().min(1000).max(30000).default(5000),
  terminalTitleDebounceMs: z.number().int().min(0).max(5000).default(250),
  restoreInputDelayMs: z.number().int().min(0).max(10000).default(600),
  // @req FR-AITUI-014 AC-12
  restoreAgentStaggerMs: z.number().int().min(0).max(60000).default(3000),
});

// ============================================================================
// Full Configuration Schema
// ============================================================================

// FR-MEM-023 AC-1: the memory feature switch (#300); on unless the file says otherwise.
export const memorySchema = defaultObject(z.object({
  enabled: z.boolean().default(true),
}));

// FR-SBOARD-024 AC-1: the session board switch (#470); on unless the file says otherwise.
export const sessionBoardSchema = defaultObject(z.object({
  enabled: z.boolean().default(true),
}));

// OBS-BGSTAB-012 AC-8 (#330): the [InputLatency] log lines; off unless the file says otherwise.
export const diagnosticsSchema = defaultObject(z.object({
  inputLatencyLog: z.boolean().default(false),
}));

export const configSchema = z.object({
  server: serverSchema,
  pty: ptySchema,
  session: sessionSchema,
  realtime: realtimeSchema,
  resourceLimits: resourceLimitsSchema,
  stabilityModes: stabilityModesSchema,
  terminalAuthority: terminalAuthoritySchema,
  memory: memorySchema,
  sessionBoard: sessionBoardSchema,
  diagnostics: diagnosticsSchema,
  ssl: sslSchema.optional(),
  security: securitySchema.optional(),
  twoFactor: twoFactorSchema.optional(),
  bootstrap: bootstrapSchema.optional(),
  auth: authSchema.optional(),
  fileManager: fileManagerSchema.optional(),
  workspace: workspaceSchema.optional()
});

export type ConfigSchema = z.infer<typeof configSchema>;
