export type FieldApplyScope = 'immediate' | 'new_logins' | 'new_sessions';

export type EditableSettingsKey =
  | 'auth.password'
  | 'auth.durationMs'
  | 'auth.localhostNoAuth'
  | 'auth.refreshGraceSeconds'
  | 'twoFactor.externalOnly'
  | 'twoFactor.enabled'
  | 'twoFactor.issuer'
  | 'twoFactor.accountName'
  | 'security.cors.allowedOrigins'
  | 'security.cors.credentials'
  | 'security.cors.maxAge'
  | 'pty.termName'
  | 'pty.defaultCols'
  | 'pty.defaultRows'
  | 'pty.useConpty'
  | 'pty.windowsPowerShellBackend'
  | 'pty.shell'
  | 'session.idleDelayMs'
  | 'session.autoSave.enabled'
  | 'session.autoSave.intervalMinutes'
  | 'session.snapshotRetention'
  | 'fileManager.maxFileSize'
  | 'fileManager.maxDirectoryEntries'
  | 'fileManager.blockedExtensions'
  | 'fileManager.blockedPaths'
  | 'fileManager.cwdCacheTtlMs'
  | 'fileManager.gitQuickTimeoutMs'
  | 'fileManager.gitTimeoutMs'
  | 'fileManager.allowOutsideSessionFiles'
  | 'resourceLimits.headless.pendingOutputMaxBytes'
  | 'resourceLimits.headless.pendingOutputMaxChunks'
  | 'resourceLimits.headless.writeLagWarnMs'
  | 'resourceLimits.headless.writeBatchMaxBytes'
  | 'resourceLimits.headless.overflowPolicy'
  | 'resourceLimits.ws.serverBufferedHighWaterBytes'
  | 'resourceLimits.ws.serverBufferedHardLimitBytes'
  | 'resourceLimits.ws.perClientOutputQueueMaxBytes'
  | 'resourceLimits.ws.perClientControlQueueMaxBytes'
  | 'resourceLimits.ws.outputCoalesceWindowMs'
  | 'resourceLimits.clientWs.inputBackpressureBytes'
  | 'resourceLimits.clientWs.hardReconnectBytes'
  | 'resourceLimits.terminal.visibleOutputQueueMaxBytes'
  | 'resourceLimits.terminal.visibleOutputMaxChunks'
  | 'resourceLimits.terminal.checkpointMaxBytes'
  | 'resourceLimits.terminal.visibleFlushBudgetBytes'
  | 'resourceLimits.terminal.visibleFlushFrameBudgetMs'
  | 'resourceLimits.terminal.hiddenOutputPolicy'
  | 'resourceLimits.terminal.hiddenOutputTailBytes'
  | 'resourceLimits.terminal.inputQueueMaxBytes'
  | 'resourceLimits.terminal.checkpointChunkBytes'
  | 'resourceLimits.terminal.checkpointMaxChunks'
  | 'resourceLimits.terminal.inputQueueMaxCount'
  | 'resourceLimits.terminal.inputQueueTtlMs'
  | 'resourceLimits.terminal.transportOutboxMaxBytes'
  | 'resourceLimits.terminal.transportOutboxTtlMs'
  | 'resourceLimits.terminal.scrollbackLines'
  | 'resourceLimits.snapshots.perSnapshotMaxChars'
  | 'resourceLimits.snapshots.totalStorageBudgetChars'
  | 'resourceLimits.snapshots.maxEntries'
  | 'resourceLimits.snapshots.tombstoneTtlMs'
  | 'resourceLimits.workspaceRuntime.maxLiveWorkspaces'
  | 'resourceLimits.workspaceRuntime.maxLiveTerminals'
  | 'resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs'
  | 'resourceLimits.telemetry.recentEventLimit'
  | 'stabilityModes.headlessQueueMode'
  | 'stabilityModes.wsSendMode'
  | 'stabilityModes.frontendRuntimeResidency'
  | 'memory.enabled'
  | 'sessionBoard.enabled'
  | 'diagnostics.inputLatencyLog';

export interface FieldCapabilityConstraints {
  min?: number;
  max?: number;
  step?: number;
  unit?: 'bytes' | 'ms' | 'count' | 'chars';
}

export interface FieldCapability {
  applyScope: FieldApplyScope;
  available: boolean;
  writeOnly: boolean;
  options?: string[];
  reason?: string;
  constraints?: FieldCapabilityConstraints;
}

export interface ResourceLimitsSettings {
  headless: {
    pendingOutputMaxBytes: number;
    pendingOutputMaxChunks: number;
    writeLagWarnMs: number;
    writeBatchMaxBytes: number;
    overflowPolicy: 'degrade-headless';
  };
  ws: {
    serverBufferedHighWaterBytes: number;
    serverBufferedHardLimitBytes: number;
    perClientOutputQueueMaxBytes: number;
    perClientControlQueueMaxBytes: number;
    outputCoalesceWindowMs: number;
  };
  clientWs: {
    inputBackpressureBytes: number;
    hardReconnectBytes: number;
  };
  terminal: {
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
  };
  snapshots: {
    perSnapshotMaxChars: number;
    totalStorageBudgetChars: number;
    maxEntries: number;
    tombstoneTtlMs: number;
  };
  workspaceRuntime: {
    maxLiveWorkspaces: number;
    maxLiveTerminals: number;
    hiddenRuntimeTtlMs: number;
  };
  telemetry: {
    recentEventLimit: number;
  };
}

export interface StabilityModesSettings {
  headlessQueueMode: 'observe' | 'bounded';
  wsSendMode: 'direct' | 'safe-send-observe' | 'safe-send-enforce';
  frontendRuntimeResidency: 'legacy' | 'bounded' | 'off';
}

/** FR-MEM-023: the agent memory switch. */
export interface MemorySettings {
  enabled: boolean;
}

/** FR-SBOARD-024: the session board switch. */
export interface SessionBoardSettings {
  enabled: boolean;
}

/** OBS-BGSTAB-012 AC-8: the input latency log switch. */
export interface DiagnosticsSettings {
  inputLatencyLog: boolean;
}

export interface EditableSettingsValues {
  auth: {
    durationMs: number;
    localhostNoAuth: boolean;
    refreshGraceSeconds: number;
  };
  twoFactor: {
    enabled: boolean;
    externalOnly: boolean;
    issuer: string;
    accountName: string;
  };
  security: {
    cors: {
      allowedOrigins: string[];
      credentials: boolean;
      maxAge: number;
    };
  };
  pty: {
    termName: string;
    defaultCols: number;
    defaultRows: number;
    useConpty: boolean;
    windowsPowerShellBackend: 'inherit' | 'conpty' | 'winpty';
    shell: 'auto' | 'powershell' | 'wsl' | 'bash' | 'zsh' | 'sh' | 'cmd';
  };
  session: {
    idleDelayMs: number;
    /** FR-AITUI-019 */
    autoSave: { enabled: boolean; intervalMinutes: number };
    snapshotRetention: number;
  };
  fileManager: {
    maxFileSize: number;
    maxDirectoryEntries: number;
    blockedExtensions: string[];
    blockedPaths: string[];
    cwdCacheTtlMs: number;
    gitQuickTimeoutMs: number;
    gitTimeoutMs: number;
    /** Read-only viewing of files outside the session folder (SEC-FOP-003). Absent on an older server. @req FR-MDE-035 AC-1 */
    allowOutsideSessionFiles?: boolean;
  };
  resourceLimits: ResourceLimitsSettings;
  stabilityModes: StabilityModesSettings;
  /** Absent on a server without the memory setting. */
  memory?: MemorySettings;
  /** Absent on a server without the session board setting. */
  sessionBoard?: SessionBoardSettings;
  /** Absent on a server without the diagnostics settings. */
  diagnostics?: DiagnosticsSettings;
}

export type ResourceLimitsPatch = {
  [Section in keyof ResourceLimitsSettings]?: Partial<ResourceLimitsSettings[Section]>;
};

export interface SettingsSnapshot {
  values: EditableSettingsValues;
  capabilities: Record<EditableSettingsKey, FieldCapability>;
  secretState: {
    authPasswordConfigured: boolean;
    smtpPasswordConfigured: boolean;
  };
  excludedSections: string[];
}

export interface SettingsPatchRequest {
  auth?: {
    currentPassword?: string;
    newPassword?: string;
    confirmPassword?: string;
    durationMs?: number;
    localhostNoAuth?: boolean;
    refreshGraceSeconds?: number;
  };
  twoFactor?: {
    enabled?: boolean;
    externalOnly?: boolean;
    issuer?: string;
    accountName?: string;
  };
  security?: {
    cors?: {
      allowedOrigins?: string[];
      credentials?: boolean;
      maxAge?: number;
    };
  };
  pty?: {
    termName?: string;
    defaultCols?: number;
    defaultRows?: number;
    useConpty?: boolean;
    windowsPowerShellBackend?: 'inherit' | 'conpty' | 'winpty';
    shell?: 'auto' | 'powershell' | 'wsl' | 'bash' | 'zsh' | 'sh' | 'cmd';
  };
  session?: {
    idleDelayMs?: number;
    autoSave?: { enabled?: boolean; intervalMinutes?: number };
    snapshotRetention?: number;
  };
  fileManager?: {
    maxFileSize?: number;
    maxDirectoryEntries?: number;
    blockedExtensions?: string[];
    blockedPaths?: string[];
    cwdCacheTtlMs?: number;
    gitQuickTimeoutMs?: number;
    gitTimeoutMs?: number;
    allowOutsideSessionFiles?: boolean;
  };
  resourceLimits?: ResourceLimitsPatch;
  stabilityModes?: Partial<StabilityModesSettings>;
  memory?: Partial<MemorySettings>;
  sessionBoard?: Partial<SessionBoardSettings>;
  diagnostics?: Partial<DiagnosticsSettings>;
}

export interface SettingsApplySummary {
  immediate: EditableSettingsKey[];
  new_logins: EditableSettingsKey[];
  new_sessions: EditableSettingsKey[];
  warnings: string[];
}

export interface SettingsSaveResponse extends SettingsSnapshot {
  changedKeys: EditableSettingsKey[];
  applySummary: SettingsApplySummary;
  /** SEC-BGSTAB-008: after a password change, the login that replaces this one. settingsApi stores it. */
  login?: { token: string; expiresIn: number };
}
