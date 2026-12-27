import type {
  CORSConfig,
  DiagnosticsConfig,
  MemoryConfig,
  PTYConfig,
  ResourceLimitsConfig,
  SessionBoardConfig,
  SessionConfig,
  StabilityModesConfig,
} from './config.types.js';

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
  | 'resourceLimits.terminal.hiddenOutputPolicy'
  | 'resourceLimits.terminal.hiddenOutputTailBytes'
  | 'resourceLimits.terminal.inputQueueMaxBytes'
  | 'resourceLimits.terminal.visibleFlushFrameBudgetMs'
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

export interface AuthEditableSettings {
  durationMs: number;
  localhostNoAuth: boolean;
  refreshGraceSeconds: number;
}

export interface PasswordChangeRequest {
  currentPassword?: string;
  newPassword?: string;
  confirmPassword?: string;
}

export interface TwoFactorEditableSettings {
  enabled: boolean;
  externalOnly: boolean;
  issuer: string;
  accountName: string;
}

export interface SecurityEditableSettings {
  cors: CORSConfig;
}

export type EditablePtySettings = Pick<
  PTYConfig,
  'termName' | 'defaultCols' | 'defaultRows' | 'useConpty' | 'windowsPowerShellBackend' | 'shell'
>;

export interface EditableSessionSettings extends Pick<SessionConfig, 'idleDelayMs'> {
  /** FR-AITUI-019 */
  autoSave: { enabled: boolean; intervalMinutes: number };
  snapshotRetention: number;
}

export interface SessionSettingsPatch {
  idleDelayMs?: number;
  autoSave?: Partial<EditableSessionSettings['autoSave']>;
  snapshotRetention?: number;
}

export interface EditableFileManagerSettings {
  maxFileSize: number;
  maxDirectoryEntries: number;
  blockedExtensions: string[];
  blockedPaths: string[];
  cwdCacheTtlMs: number;
  gitQuickTimeoutMs: number;
  gitTimeoutMs: number;
  /** SEC-FOP-003 AC-1 */
  allowOutsideSessionFiles: boolean;
}

export interface EditableSettingsValues {
  auth: AuthEditableSettings;
  twoFactor: TwoFactorEditableSettings;
  security: SecurityEditableSettings;
  pty: EditablePtySettings;
  session: EditableSessionSettings;
  fileManager: EditableFileManagerSettings;
  resourceLimits: ResourceLimitsConfig;
  stabilityModes: StabilityModesConfig;
  /** FR-MEM-023 */
  memory: MemoryConfig;
  /** FR-SBOARD-024 */
  sessionBoard: SessionBoardConfig;
  /** OBS-BGSTAB-012 AC-8 */
  diagnostics: DiagnosticsConfig;
}

export type ResourceLimitsPatch = {
  [Section in keyof ResourceLimitsConfig]?: Partial<ResourceLimitsConfig[Section]>;
};

export interface SettingsPatchRequest {
  auth?: Partial<AuthEditableSettings> & PasswordChangeRequest;
  twoFactor?: {
    enabled?: boolean;
    externalOnly?: boolean;
    issuer?: string;
    accountName?: string;
  };
  security?: {
    cors?: Partial<SecurityEditableSettings['cors']>;
  };
  pty?: Partial<EditablePtySettings>;
  session?: SessionSettingsPatch;
  fileManager?: Partial<EditableFileManagerSettings>;
  resourceLimits?: ResourceLimitsPatch;
  stabilityModes?: Partial<StabilityModesConfig>;
  memory?: Partial<MemoryConfig>;
  sessionBoard?: Partial<SessionBoardConfig>;
  diagnostics?: Partial<DiagnosticsConfig>;
}

export interface SecretFieldState {
  authPasswordConfigured: boolean;
  smtpPasswordConfigured: boolean;
}

export interface EditableSettingsSnapshot {
  values: EditableSettingsValues;
  capabilities: Record<EditableSettingsKey, FieldCapability>;
  secretState: SecretFieldState;
  excludedSections: string[];
}

export interface SettingsApplySummary {
  immediate: EditableSettingsKey[];
  new_logins: EditableSettingsKey[];
  new_sessions: EditableSettingsKey[];
  warnings: string[];
}

export interface SettingsSaveResponse extends EditableSettingsSnapshot {
  changedKeys: EditableSettingsKey[];
  applySummary: SettingsApplySummary;
  /** SEC-BGSTAB-008: after a password change, the login that replaces the one the request came with. */
  login?: { token: string; expiresIn: number };
}
