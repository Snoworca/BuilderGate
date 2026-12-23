/**
 * Configuration Types for BuilderGate Server
 * Phase 1: Security Infrastructure
 */

// ============================================================================
// SSL Configuration
// ============================================================================

export interface SSLConfig {
  /** Path to SSL certificate file (empty for auto-generation) */
  certPath: string;
  /** Path to SSL private key file (empty for auto-generation) */
  keyPath: string;
  /** Path to CA chain file (optional) */
  caPath: string;
}

export interface SSLCredentials {
  cert: string;
  key: string;
  ca?: string;
}

export interface CertExpiryInfo {
  expiresAt: Date;
  daysRemaining: number;
  isExpiringSoon: boolean;
}

// ============================================================================
// Security Configuration
// ============================================================================

export interface CORSConfig {
  /** Allowed origins (empty array = allow all in dev, block in prod) */
  allowedOrigins: string[];
  /** Allow credentials (cookies, authorization headers) */
  credentials: boolean;
  /** Preflight request cache duration in seconds */
  maxAge: number;
}

export interface SecurityConfig {
  cors: CORSConfig;
  /** SEC-BGSTAB-001: OSC52 clipboard policy. Writes default to allowed; reads have no switch. */
  osc52: { allowWrite: boolean };
}

// ============================================================================
// Server Configuration
// ============================================================================

export interface ServerConfig {
  port: number;
}

export type WsTransportMode = 'unified' | 'split-shadow' | 'split';

/** The binary data-plane rollout ladder (05 §8.2). Owned here because it is a
 *  configuration value; `ws/terminalWireFormat.ts` re-exports it so the two can
 *  never drift apart. */
export type TerminalWireFormat = 'json' | 'binary-shadow' | 'binary-optin' | 'binary';

export interface RealtimeConfig {
  wsTransportMode: WsTransportMode;
  terminalWireFormat: TerminalWireFormat;
}

// ============================================================================
// PTY Configuration
// ============================================================================

export type WindowsPowerShellBackend = 'inherit' | 'conpty' | 'winpty';

export interface PTYConfig {
  termName: string;
  defaultCols: number;
  defaultRows: number;
  useConpty: boolean;
  /** REL-BGSTAB-062: run ConPTY sessions on node-pty's bundled conpty.dll ('auto' = only where the inbox ConPTY drops mouse requests). */
  bundledConpty?: 'auto' | 'always' | 'never';
  windowsPowerShellBackend?: WindowsPowerShellBackend;
  scrollbackLines: number;
  maxSnapshotBytes: number;
  /** Shell type: 'auto' (OS default), 'powershell', 'wsl' (WSL bash), 'bash', 'zsh', 'sh', 'cmd' */
  shell: 'auto' | 'powershell' | 'wsl' | 'bash' | 'zsh' | 'sh' | 'cmd';
}

// ============================================================================
// Session Configuration
// ============================================================================

export interface SessionConfig {
  idleDelayMs: number;
  runningDelayMs?: number;
  processCleanup?: SessionProcessCleanupConfig;
  /** FR-AITUI-019: the session auto save. */
  autoSave?: SessionAutoSaveConfig;
  /** FR-AITUI-019: how many manual saves are kept. */
  snapshotRetention?: number;
}

export interface SessionAutoSaveConfig {
  enabled: boolean;
  intervalMinutes: number;
}

export type SessionProcessCleanupMode = 'legacy' | 'observe' | 'enforce';

export interface SessionProcessCleanupConfig {
  mode: SessionProcessCleanupMode;
  gracefulWaitMs: number;
  forceWaitMs: number;
  descendantSampleLimit: number;
  identityProbeTimeoutMs: number;
}

// ============================================================================
// Runtime Resource Limits
// ============================================================================

export interface HeadlessResourceLimitsConfig {
  pendingOutputMaxBytes: number;
  pendingOutputMaxChunks: number;
  writeLagWarnMs: number;
  writeBatchMaxBytes: number;
  overflowPolicy: 'degrade-headless';
}

export interface ServerWsResourceLimitsConfig {
  serverBufferedHighWaterBytes: number;
  serverBufferedHardLimitBytes: number;
  perClientOutputQueueMaxBytes: number;
  perClientControlQueueMaxBytes: number;
  outputCoalesceWindowMs: number;
}

export interface ClientWsResourceLimitsConfig {
  inputBackpressureBytes: number;
  hardReconnectBytes: number;
}

export interface TerminalResourceLimitsConfig {
  visibleOutputQueueMaxBytes: number;
  visibleOutputMaxChunks: number;
  checkpointMaxBytes: number;
  checkpointMaxChunks: number;
  checkpointChunkBytes: number;
  visibleFlushBudgetBytes: number;
  visibleFlushFrameBudgetMs: number;
  hiddenOutputPolicy: 'write-hidden' | 'snapshot-restore' | 'debug-tail';
  hiddenOutputTailBytes: number;
  inputQueueMaxBytes: number;
  inputQueueMaxCount: number;
  inputQueueTtlMs: number;
  transportOutboxMaxBytes: number;
  transportOutboxTtlMs: number;
  scrollbackLines: number;
}

export interface SnapshotResourceLimitsConfig {
  perSnapshotMaxChars: number;
  totalStorageBudgetChars: number;
  maxEntries: number;
  tombstoneTtlMs: number;
}

export interface WorkspaceRuntimeResourceLimitsConfig {
  maxLiveWorkspaces: number;
  maxLiveTerminals: number;
  hiddenRuntimeTtlMs: number;
}

export interface TelemetryResourceLimitsConfig {
  recentEventLimit: number;
}

export interface ResourceLimitsConfig {
  headless: HeadlessResourceLimitsConfig;
  ws: ServerWsResourceLimitsConfig;
  clientWs: ClientWsResourceLimitsConfig;
  terminal: TerminalResourceLimitsConfig;
  snapshots: SnapshotResourceLimitsConfig;
  workspaceRuntime: WorkspaceRuntimeResourceLimitsConfig;
  telemetry: TelemetryResourceLimitsConfig;
}

export interface StabilityModesConfig {
  headlessQueueMode: 'observe' | 'bounded';
  wsSendMode: 'direct' | 'safe-send-observe' | 'safe-send-enforce';
  frontendRuntimeResidency: 'legacy' | 'bounded' | 'off';
}

/** PERF-BGSTAB-021: opt-in switches for the terminal-authority work. */
export interface TerminalAuthorityConfig {
  /** Retained-model shadow comparison (REL-BGSTAB-011 AC-4). Off by default. */
  shadowComparison: boolean;
}

// ============================================================================
// Two-Factor Authentication Configuration
// ============================================================================

export interface TwoFactorConfig {
  enabled: boolean;
  externalOnly: boolean;
  issuer?: string;
  accountName?: string;
}

export interface BootstrapConfig {
  allowedIps: string[];
}

// ============================================================================
// Authentication Configuration (Phase 2)
// ============================================================================

export interface AuthConfig {
  password: string;
  durationMs: number;
  jwtSecret: string;
  localhostPasswordOnly?: boolean;
  /** FR-BGSTAB-034 */
  localhostNoAuth?: boolean;
  /** REL-BGSTAB-045 */
  refreshGraceSeconds?: number;
}

// ============================================================================
// File Manager Configuration (Phase 4)
// ============================================================================

export interface FileManagerConfig {
  maxFileSize: number;
  maxDirectoryEntries: number;
  blockedExtensions: string[];
  blockedPaths: string[];
  cwdCacheTtlMs: number;
  /** git command time limits in ms (PERF-GIT-001 AC-11). Absent means 10 s and 20 s. */
  gitQuickTimeoutMs?: number;
  gitTimeoutMs?: number;
  /** Raw image read limit in bytes (IR-MDE-003). Absent means 20 MiB. */
  maxImageFileSize?: number;
  /** Upload size limit in bytes (FR-FEX-023 AC-4). Absent means 2 GiB. */
  maxUploadFileSize?: number;
  /** Extraction limits (FR-FOP-007 AC-4). Absent means 10 GiB and 100,000 entries. */
  maxExtractBytes?: number;
  maxExtractEntries?: number;
  /** SEC-FOP-003 AC-1: read files outside the session folder read-only. Absent means off. */
  allowOutsideSessionFiles?: boolean;
}

// ============================================================================
// Full Configuration Interface
// ============================================================================

/** FR-MEM-023 */
export interface MemoryConfig {
  enabled: boolean;
}

/** FR-SBOARD-024 */
export interface SessionBoardConfig {
  enabled: boolean;
}

/** OBS-BGSTAB-012 AC-8 */
export interface DiagnosticsConfig {
  inputLatencyLog: boolean;
}

export interface Config {
  server: ServerConfig;
  pty: PTYConfig;
  session: SessionConfig;
  realtime?: RealtimeConfig;
  resourceLimits?: ResourceLimitsConfig;
  stabilityModes?: StabilityModesConfig;
  terminalAuthority?: TerminalAuthorityConfig;
  /** FR-MEM-023 */
  memory?: MemoryConfig;
  /** FR-SBOARD-024 */
  sessionBoard?: SessionBoardConfig;
  /** OBS-BGSTAB-012 AC-8 */
  diagnostics?: DiagnosticsConfig;
  ssl?: SSLConfig;
  security?: SecurityConfig;
  twoFactor?: TwoFactorConfig;
  bootstrap?: BootstrapConfig;
  auth?: AuthConfig;
  fileManager?: FileManagerConfig;
}
