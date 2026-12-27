import { z } from 'zod';
import type { Config, FileManagerConfig } from '../types/config.types.js';
import type {
  EditableSettingsKey,
  EditableSettingsSnapshot,
  EditableSettingsValues,
  SettingsApplySummary,
  SettingsPatchRequest,
  SettingsSaveResponse,
} from '../types/settings.types.js';
import { RuntimeConfigStore } from './RuntimeConfigStore.js';
import { ConfigFileRepository } from './ConfigFileRepository.js';
import { CryptoService } from './CryptoService.js';
import { AuthService, type LoginClaims } from './AuthService.js';
import { FileService } from './FileService.js';
import { SessionManager } from './SessionManager.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import { AUTH_DEFAULTS } from '../utils/constants.js';
import {
  isWindowsOnlyShell,
  normalizePtyConfigForPlatform,
} from '../utils/ptyPlatformPolicy.js';
import { validatePasswordPolicy } from '../utils/passwordPolicy.js';
import type { WsRouter } from '../ws/WsRouter.js';
import { GIT_TIMEOUT_MS_MAX, GIT_TIMEOUT_MS_MIN, sessionSchema } from '../schemas/config.schema.js';

const originSchema = z.string().refine((value) => {
  try {
    const parsed = new URL(value);
    return parsed.origin === value && (parsed.protocol === 'http:' || parsed.protocol === 'https:');
  } catch {
    return false;
  }
}, 'Invalid origin');

const bytesPatch = (min: number, max: number) => z.number().int().min(min).max(max).optional();
const countPatch = (min: number, max: number) => z.number().int().min(min).max(max).optional();
const durationPatch = (min: number, max: number) => z.number().int().min(min).max(max).optional();

const resourceLimitsPatchSchema = z.object({
  headless: z.object({
    pendingOutputMaxBytes: bytesPatch(1024, 268435456),
    pendingOutputMaxChunks: countPatch(1, 65536),
    writeLagWarnMs: durationPatch(1, 60000),
    writeBatchMaxBytes: bytesPatch(1024, 1048576),
    overflowPolicy: z.literal('degrade-headless').optional(),
  }).strict().optional(),
  ws: z.object({
    serverBufferedHighWaterBytes: bytesPatch(1024, 268435456),
    serverBufferedHardLimitBytes: bytesPatch(1024, 536870912),
    perClientOutputQueueMaxBytes: bytesPatch(1024, 268435456),
    perClientControlQueueMaxBytes: bytesPatch(1024, 16777216),
    outputCoalesceWindowMs: durationPatch(1, 1000),
  }).strict().optional(),
  clientWs: z.object({
    inputBackpressureBytes: bytesPatch(1024, 268435456),
    hardReconnectBytes: bytesPatch(1024, 536870912),
  }).strict().optional(),
  terminal: z.object({
    visibleOutputQueueMaxBytes: bytesPatch(1024, 268435456),
    visibleOutputMaxChunks: countPatch(1, 65536),
    checkpointMaxBytes: bytesPatch(1024, 268435456),
    visibleFlushBudgetBytes: bytesPatch(1024, 16777216),
    visibleFlushFrameBudgetMs: durationPatch(1, 100),
    hiddenOutputPolicy: z.enum(['write-hidden', 'snapshot-restore', 'debug-tail']).optional(),
    hiddenOutputTailBytes: bytesPatch(0, 16777216),
    inputQueueMaxBytes: bytesPatch(1024, 16777216),
    checkpointChunkBytes: bytesPatch(1024, 16777216),
    checkpointMaxChunks: countPatch(1, 65536),
    inputQueueMaxCount: countPatch(1, 65536),
    inputQueueTtlMs: durationPatch(1, 60000),
    transportOutboxMaxBytes: bytesPatch(1024, 16777216),
    transportOutboxTtlMs: durationPatch(1, 60000),
    scrollbackLines: countPatch(0, 50000),
  }).strict().optional(),
  snapshots: z.object({
    perSnapshotMaxChars: countPatch(1024, 50000000),
    totalStorageBudgetChars: countPatch(1024, 200000000),
    maxEntries: countPatch(1, 1024),
    tombstoneTtlMs: durationPatch(1000, 604800000),
  }).strict().optional(),
  workspaceRuntime: z.object({
    maxLiveWorkspaces: countPatch(1, 10),
    maxLiveTerminals: countPatch(1, 128),
    hiddenRuntimeTtlMs: durationPatch(1000, 3600000),
  }).strict().optional(),
  telemetry: z.object({
    recentEventLimit: countPatch(1, 10000),
  }).strict().optional(),
}).strict();

const stabilityModesPatchSchema = z.object({
  headlessQueueMode: z.enum(['observe', 'bounded']).optional(),
  wsSendMode: z.enum(['direct', 'safe-send-observe', 'safe-send-enforce']).optional(),
  frontendRuntimeResidency: z.enum(['legacy', 'bounded', 'off']).optional(),
}).strict();

const patchSchema: z.ZodType<SettingsPatchRequest> = z.object({
  auth: z.object({
    currentPassword: z.string().min(1).optional(),
    newPassword: z.string().min(1).optional(),
    confirmPassword: z.string().min(1).optional(),
    durationMs: z.number().min(AUTH_DEFAULTS.MIN_SESSION_DURATION_MS).max(AUTH_DEFAULTS.MAX_SESSION_DURATION_MS).optional(),
    localhostNoAuth: z.boolean().optional(),
    refreshGraceSeconds: z.number().int().min(0).max(3600).optional(),
  }).strict().optional(),
  twoFactor: z.object({
    enabled: z.boolean().optional(),
    externalOnly: z.boolean().optional(),
    issuer: z.string().optional(),
    accountName: z.string().optional(),
  }).strict().optional(),
  security: z.object({
    cors: z.object({
      allowedOrigins: z.array(originSchema).optional(),
      credentials: z.boolean().optional(),
      maxAge: z.number().int().min(0).max(86400).optional(),
    }).strict().optional(),
  }).strict().optional(),
  pty: z.object({
    termName: z.string().min(1).optional(),
    defaultCols: z.number().int().min(20).max(500).optional(),
    defaultRows: z.number().int().min(5).max(200).optional(),
    useConpty: z.boolean().optional(),
    windowsPowerShellBackend: z.enum(['inherit', 'conpty', 'winpty']).optional(),
    shell: z.enum(['auto', 'powershell', 'wsl', 'bash', 'zsh', 'sh', 'cmd']).optional(),
  }).strict().optional(),
  session: z.object({
    idleDelayMs: z.number().int().min(50).max(5000).optional(),
    // FR-AITUI-019 AC-2: the same bounds as the config schema.
    autoSave: z.object({
      enabled: z.boolean().optional(),
      intervalMinutes: z.number().int().min(5).max(1440).optional(),
    }).strict().optional(),
    snapshotRetention: z.number().int().min(1).max(100).optional(),
  }).strict().optional(),
  fileManager: z.object({
    maxFileSize: z.number().int().min(1024).max(104857600).optional(),
    maxDirectoryEntries: z.number().int().min(100).max(100000).optional(),
    blockedExtensions: z.array(z.string().min(1)).optional(),
    blockedPaths: z.array(z.string().min(1)).optional(),
    cwdCacheTtlMs: z.number().int().min(100).max(60000).optional(),
    gitQuickTimeoutMs: z.number().int().min(GIT_TIMEOUT_MS_MIN).max(GIT_TIMEOUT_MS_MAX).optional(),
    gitTimeoutMs: z.number().int().min(GIT_TIMEOUT_MS_MIN).max(GIT_TIMEOUT_MS_MAX).optional(),
    // SEC-FOP-003 AC-1
    allowOutsideSessionFiles: z.boolean().optional(),
  }).strict().optional(),
  resourceLimits: resourceLimitsPatchSchema.optional(),
  stabilityModes: stabilityModesPatchSchema.optional(),
  // FR-MEM-023 AC-1
  memory: z.object({
    enabled: z.boolean().optional(),
  }).strict().optional(),
  // FR-SBOARD-024 AC-1
  sessionBoard: z.object({
    enabled: z.boolean().optional(),
  }).strict().optional(),
  // OBS-BGSTAB-012 AC-8
  diagnostics: z.object({
    inputLatencyLog: z.boolean().optional(),
  }).strict().optional(),
}).strict();

interface SettingsServiceDeps {
  runtimeConfigStore: RuntimeConfigStore;
  configRepository: ConfigFileRepository;
  cryptoService: CryptoService;
  authService: AuthService;
  getFileService: () => FileService;
  sessionManager: SessionManager;
  getWsRouter?: () => WsRouter | undefined;
  updateTwoFactorRuntime?: (config: Config, changedKeys: EditableSettingsKey[]) => string[];
  /** FR-AITUI-019 AC-3: the session auto save and the manual save retention, applied without a restart. */
  onSessionSaveSettings?: (settings: SessionSaveSettings) => void;
  /** FR-MEM-023 AC-1: the memory switch, called after a save that changed it. */
  onMemorySettings?: (settings: MemorySettings) => void;
  /** FR-SBOARD-024 AC-1: the session board switch, called after a save that changed it. */
  onSessionBoardSettings?: (settings: SessionBoardSettings) => void;
  /** OBS-BGSTAB-012 AC-8: the input latency log switch, called after a save that changed it. */
  onDiagnosticsSettings?: (settings: DiagnosticsSettings) => void;
}

export interface DiagnosticsSettings {
  inputLatencyLog: boolean;
}

/** OBS-BGSTAB-012 AC-8: the diagnostics switches in force. */
export function diagnosticsSettingsOf(values: Pick<EditableSettingsValues, 'diagnostics'>): DiagnosticsSettings {
  return { inputLatencyLog: values.diagnostics.inputLatencyLog };
}

export interface MemorySettings {
  enabled: boolean;
}

/** FR-MEM-023: the memory switch in force. */
export function memorySettingsOf(values: Pick<EditableSettingsValues, 'memory'>): MemorySettings {
  return { enabled: values.memory.enabled };
}

export interface SessionBoardSettings {
  enabled: boolean;
}

/** FR-SBOARD-024: the session board switch in force. */
export function sessionBoardSettingsOf(values: Pick<EditableSettingsValues, 'sessionBoard'>): SessionBoardSettings {
  return { enabled: values.sessionBoard.enabled };
}

export interface SessionSaveSettings {
  autoSave: { enabled: boolean; intervalMinutes: number };
  snapshotRetention: number;
}

/** FR-AITUI-019 AC-1: the values in force, with the schema's defaults for keys the file lacks. */
export function sessionSaveSettingsOf(config: Config): SessionSaveSettings {
  const defaults = sessionSchema.parse({});
  return {
    autoSave: {
      enabled: config.session.autoSave?.enabled ?? defaults.autoSave.enabled,
      intervalMinutes: config.session.autoSave?.intervalMinutes ?? defaults.autoSave.intervalMinutes,
    },
    snapshotRetention: config.session.snapshotRetention ?? defaults.snapshotRetention,
  };
}

export interface SaveActorContext {
  origin?: string;
  /** Who saves, so a password change can keep that one screen connected. */
  login?: LoginClaims;
  clientId?: string;
}

export class SettingsService {
  constructor(
    private readonly deps: SettingsServiceDeps,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  getSettingsSnapshot(): EditableSettingsSnapshot {
    const snapshot = this.deps.runtimeConfigStore.getSnapshot();
    const shellField = snapshot.capabilities['pty.shell'];
    if (shellField) {
      const detectedShells = this.deps.sessionManager.getDetectedShells().map((shell) => shell.id);
      shellField.options = dedupe(['auto', ...detectedShells.filter((shell) => shell !== 'auto')]);
      if (!shellField.options.includes(snapshot.values.pty.shell)) {
        snapshot.values.pty.shell = 'auto';
      }
    }

    if (this.platform !== 'win32') {
      return snapshot;
    }

    const winptyCapability = this.deps.sessionManager.getPowerShellWinptyCapability();
    const powerShellBackendField = snapshot.capabilities['pty.windowsPowerShellBackend'];
    const useConptyField = snapshot.capabilities['pty.useConpty'];
    if (powerShellBackendField) {
      if (winptyCapability.checked && !winptyCapability.available) {
        powerShellBackendField.options = ['inherit', 'conpty'];
        powerShellBackendField.reason = winptyCapability.reason ?? 'winpty is unavailable on this host';
        if (useConptyField) {
          useConptyField.reason = winptyCapability.reason ?? 'winpty is unavailable on this host';
        }
      } else if (!winptyCapability.checked) {
        powerShellBackendField.reason = 'winpty availability is verified when selected';
      }
    }

    return snapshot;
  }

  validatePatch(input: unknown): SettingsPatchRequest {
    const result = patchSchema.safeParse(input);
    if (!result.success) {
      const unsupportedPaths = collectUnsupportedPaths(result.error.issues);
      if (unsupportedPaths.length > 0) {
        throw new AppError(
          ErrorCode.UNSUPPORTED_SETTING,
          'Unsupported setting',
          { paths: unsupportedPaths },
        );
      }

      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'Invalid settings patch',
        { issues: result.error.issues },
      );
    }

    return result.data;
  }

  savePatch(input: unknown, actorContext: SaveActorContext = {}): SettingsSaveResponse {
    const patch = this.validatePatch(input);
    validatePasswordPatch(patch, this.deps.authService);
    const patchKeys = extractPatchKeys(patch);
    if (patchKeys.length === 0) {
      return {
        ...this.getSettingsSnapshot(),
        changedKeys: [],
        applySummary: { immediate: [], new_logins: [], new_sessions: [], warnings: [] },
      };
    }

    const previousValues = normalizeEditableValues(this.deps.runtimeConfigStore.getEditableValues());
    const mergedValues = normalizeEditableValues(mergeEditablePatchOrThrow(this.deps.runtimeConfigStore, patch));
    validateCorsPatch(mergedValues, actorContext.origin);
    validatePlatformPatch(mergedValues, patchKeys, this.platform);
    validateCapabilityPatch(mergedValues, patchKeys, this.getSettingsSnapshot());
    const changedKeys = filterActuallyChangedKeys(patchKeys, previousValues, mergedValues, patch);
    if (changedKeys.length === 0) {
      return {
        ...this.getSettingsSnapshot(),
        changedKeys: [],
        applySummary: { immediate: [], new_logins: [], new_sessions: [], warnings: [] },
      };
    }
    const secrets = {
      authPassword: patch.auth?.newPassword ? this.deps.cryptoService.encrypt(patch.auth.newPassword) : undefined,
    };

    const persistResult = this.deps.configRepository.persistEditableValues(mergedValues, secrets, { dryRun: true, changedKeys });

    this.applyRuntimeConfig(persistResult.previousConfig, persistResult.nextConfig, changedKeys);

    try {
      this.deps.configRepository.writePreparedResult(persistResult);
    } catch (error) {
      this.applyRuntimeConfig(persistResult.nextConfig, persistResult.previousConfig, changedKeys);
      throw error;
    }

    // @req SEC-BGSTAB-008 AC-1 — only once the new password is stored.
    const { login, clientId } = actorContext;
    const newLogin = changedKeys.includes('auth.password')
      ? this.deps.authService.replaceAllLogins(login && clientId ? { clientId, login } : undefined)
      : undefined;

    // @req OBS-BGSTAB-012 AC-8 — first, so a failing listener below cannot leave the log switch unapplied.
    if (changedKeys.includes('diagnostics.inputLatencyLog')) this.deps.onDiagnosticsSettings?.(diagnosticsSettingsOf(this.deps.runtimeConfigStore.getEditableValues()));
    const runtimeWarnings = this.applyTwoFactorRuntime(persistResult.nextConfig, changedKeys);
    // @req FR-SBOARD-024 AC-1
    if (changedKeys.includes('sessionBoard.enabled')) this.deps.onSessionBoardSettings?.(sessionBoardSettingsOf(this.deps.runtimeConfigStore.getEditableValues()));
    // @req FR-MEM-023 AC-1
    if (changedKeys.includes('memory.enabled')) this.deps.onMemorySettings?.(memorySettingsOf(this.deps.runtimeConfigStore.getEditableValues()));

    return {
      ...this.getSettingsSnapshot(),
      changedKeys,
      applySummary: buildApplySummary(changedKeys, this.deps.runtimeConfigStore, runtimeWarnings),
      ...(newLogin ? { login: { token: newLogin.token, expiresIn: newLogin.expiresIn } } : {}),
    };
  }

  private applyRuntimeConfig(previousConfig: Config, nextConfig: Config, _changedKeys: EditableSettingsKey[]): void {
    const { authService, sessionManager, runtimeConfigStore } = this.deps;
    const fileService = this.deps.getFileService();
    const nextRuntimePty = {
      ...nextConfig.pty,
      ...normalizePtyConfigForPlatform(nextConfig.pty, this.platform),
    };
    const previousRuntimePty = {
      ...previousConfig.pty,
      ...normalizePtyConfigForPlatform(previousConfig.pty, this.platform),
    };

    try {
      runtimeConfigStore.replaceFromConfig(nextConfig);
      authService.updateRuntimeConfig({
        password: nextConfig.auth?.password ?? '',
        durationMs: nextConfig.auth?.durationMs ?? AUTH_DEFAULTS.SESSION_DURATION_MS,
        refreshGraceSeconds: nextConfig.auth?.refreshGraceSeconds ?? 180,
      });
      sessionManager.updateRuntimeConfig({
        idleDelayMs: nextConfig.session.idleDelayMs,
        pty: nextRuntimePty,
        resourceLimits: nextConfig.resourceLimits,
        stabilityModes: nextConfig.stabilityModes,
      });
      this.deps.getWsRouter?.()?.updateRuntimeConfig({
        resourceLimits: nextConfig.resourceLimits,
        stabilityModes: nextConfig.stabilityModes,
      });
      fileService.updateConfig(getFileManagerConfig(nextConfig));
      this.deps.onSessionSaveSettings?.(sessionSaveSettingsOf(nextConfig));
    } catch (error) {
      const rollbackErrors: string[] = [];

      try {
        runtimeConfigStore.replaceFromConfig(previousConfig);
      } catch (rollbackError) {
        rollbackErrors.push(getErrorMessage(rollbackError));
      }

      try {
        authService.updateRuntimeConfig({
          password: previousConfig.auth?.password ?? '',
          durationMs: previousConfig.auth?.durationMs ?? AUTH_DEFAULTS.SESSION_DURATION_MS,
          refreshGraceSeconds: previousConfig.auth?.refreshGraceSeconds ?? 180,
        });
      } catch (rollbackError) {
        rollbackErrors.push(getErrorMessage(rollbackError));
      }

      try {
        sessionManager.updateRuntimeConfig({
          idleDelayMs: previousConfig.session.idleDelayMs,
          pty: previousRuntimePty,
          resourceLimits: previousConfig.resourceLimits,
          stabilityModes: previousConfig.stabilityModes,
        });
        this.deps.getWsRouter?.()?.updateRuntimeConfig({
          resourceLimits: previousConfig.resourceLimits,
          stabilityModes: previousConfig.stabilityModes,
        });
      } catch (rollbackError) {
        rollbackErrors.push(getErrorMessage(rollbackError));
      }

      try {
        fileService.updateConfig(getFileManagerConfig(previousConfig));
      } catch (rollbackError) {
        rollbackErrors.push(getErrorMessage(rollbackError));
      }

      try {
        this.deps.onSessionSaveSettings?.(sessionSaveSettingsOf(previousConfig));
      } catch (rollbackError) {
        rollbackErrors.push(getErrorMessage(rollbackError));
      }

      throw new AppError(
        ErrorCode.CONFIG_APPLY_FAILED,
        error instanceof Error ? error.message : 'Failed to apply runtime settings',
        rollbackErrors.length > 0 ? { rollbackErrors } : undefined,
      );
    }
  }

  private applyTwoFactorRuntime(config: Config, changedKeys: EditableSettingsKey[]): string[] {
    if (!this.deps.updateTwoFactorRuntime) {
      return [];
    }

    if (!changedKeys.some((key) => key === 'twoFactor.enabled' || key === 'twoFactor.issuer' || key === 'twoFactor.accountName')) {
      return [];
    }

    try {
      return this.deps.updateTwoFactorRuntime(config, changedKeys);
    } catch (error) {
      console.error('[SettingsService] TOTP runtime refresh failed after save:', error);
      return ['TOTP runtime refresh failed after saving settings. Restart the server or reapply the 2FA settings.'];
    }
  }
}

function extractPatchKeys(patch: SettingsPatchRequest): EditableSettingsKey[] {
  const changed = new Set<EditableSettingsKey>();

  if (patch.auth?.durationMs !== undefined) changed.add('auth.durationMs');
  if (patch.auth?.localhostNoAuth !== undefined) changed.add('auth.localhostNoAuth');
  if (patch.auth?.refreshGraceSeconds !== undefined) changed.add('auth.refreshGraceSeconds');
  if (patch.auth?.newPassword) changed.add('auth.password');
  if (patch.twoFactor?.externalOnly !== undefined) changed.add('twoFactor.externalOnly');
  if (patch.twoFactor?.enabled !== undefined) changed.add('twoFactor.enabled');
  if (patch.twoFactor?.issuer !== undefined) changed.add('twoFactor.issuer');
  if (patch.twoFactor?.accountName !== undefined) changed.add('twoFactor.accountName');
  if (patch.security?.cors?.allowedOrigins !== undefined) changed.add('security.cors.allowedOrigins');
  if (patch.security?.cors?.credentials !== undefined) changed.add('security.cors.credentials');
  if (patch.security?.cors?.maxAge !== undefined) changed.add('security.cors.maxAge');
  if (patch.pty?.termName !== undefined) changed.add('pty.termName');
  if (patch.pty?.defaultCols !== undefined) changed.add('pty.defaultCols');
  if (patch.pty?.defaultRows !== undefined) changed.add('pty.defaultRows');
  if (patch.pty?.useConpty !== undefined) changed.add('pty.useConpty');
  if (patch.pty?.windowsPowerShellBackend !== undefined) changed.add('pty.windowsPowerShellBackend');
  if (patch.pty?.shell !== undefined) changed.add('pty.shell');
  if (patch.session?.idleDelayMs !== undefined) changed.add('session.idleDelayMs');
  if (patch.session?.autoSave?.enabled !== undefined) changed.add('session.autoSave.enabled');
  if (patch.session?.autoSave?.intervalMinutes !== undefined) changed.add('session.autoSave.intervalMinutes');
  if (patch.session?.snapshotRetention !== undefined) changed.add('session.snapshotRetention');
  if (patch.fileManager?.maxFileSize !== undefined) changed.add('fileManager.maxFileSize');
  if (patch.fileManager?.maxDirectoryEntries !== undefined) changed.add('fileManager.maxDirectoryEntries');
  if (patch.fileManager?.blockedExtensions !== undefined) changed.add('fileManager.blockedExtensions');
  if (patch.fileManager?.blockedPaths !== undefined) changed.add('fileManager.blockedPaths');
  if (patch.fileManager?.cwdCacheTtlMs !== undefined) changed.add('fileManager.cwdCacheTtlMs');
  if (patch.fileManager?.gitQuickTimeoutMs !== undefined) changed.add('fileManager.gitQuickTimeoutMs');
  if (patch.fileManager?.gitTimeoutMs !== undefined) changed.add('fileManager.gitTimeoutMs');
  if (patch.fileManager?.allowOutsideSessionFiles !== undefined) changed.add('fileManager.allowOutsideSessionFiles');
  addChangedNestedKeys(changed, 'resourceLimits.headless', patch.resourceLimits?.headless);
  addChangedNestedKeys(changed, 'resourceLimits.ws', patch.resourceLimits?.ws);
  addChangedNestedKeys(changed, 'resourceLimits.clientWs', patch.resourceLimits?.clientWs);
  addChangedNestedKeys(changed, 'resourceLimits.terminal', patch.resourceLimits?.terminal);
  addChangedNestedKeys(changed, 'resourceLimits.snapshots', patch.resourceLimits?.snapshots);
  addChangedNestedKeys(changed, 'resourceLimits.workspaceRuntime', patch.resourceLimits?.workspaceRuntime);
  addChangedNestedKeys(changed, 'resourceLimits.telemetry', patch.resourceLimits?.telemetry);
  addChangedNestedKeys(changed, 'stabilityModes', patch.stabilityModes);
  addChangedNestedKeys(changed, 'memory', patch.memory);
  addChangedNestedKeys(changed, 'sessionBoard', patch.sessionBoard);
  addChangedNestedKeys(changed, 'diagnostics', patch.diagnostics);

  return [...changed];
}

function filterActuallyChangedKeys(
  patchKeys: EditableSettingsKey[],
  previousValues: EditableSettingsValues,
  nextValues: EditableSettingsValues,
  patch: SettingsPatchRequest,
): EditableSettingsKey[] {
  return patchKeys.filter((key) => {
    if (key === 'auth.password') {
      return Boolean(patch.auth?.newPassword);
    }

    return !settingsValuesEqual(
      getEditableSettingValue(previousValues, key),
      getEditableSettingValue(nextValues, key),
    );
  });
}

function getEditableSettingValue(values: EditableSettingsValues, key: EditableSettingsKey): unknown {
  let cursor: unknown = values;
  for (const segment of key.split('.')) {
    if (typeof cursor !== 'object' || cursor === null) {
      return undefined;
    }
    cursor = (cursor as Record<string, unknown>)[segment];
  }
  return cursor;
}

function settingsValuesEqual(previous: unknown, next: unknown): boolean {
  if (Object.is(previous, next)) {
    return true;
  }

  if (typeof previous === 'object' && previous !== null && typeof next === 'object' && next !== null) {
    return JSON.stringify(previous) === JSON.stringify(next);
  }

  return false;
}

function addChangedNestedKeys(
  changed: Set<EditableSettingsKey>,
  prefix: string,
  patch: Record<string, unknown> | undefined,
): void {
  if (!patch) {
    return;
  }

  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      changed.add(`${prefix}.${key}` as EditableSettingsKey);
    }
  }
}

function mergeEditablePatchOrThrow(
  runtimeConfigStore: RuntimeConfigStore,
  patch: SettingsPatchRequest,
): EditableSettingsValues {
  try {
    return runtimeConfigStore.mergeEditablePatch(patch);
  } catch (error) {
    if (error instanceof z.ZodError) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        'Invalid settings patch',
        { issues: error.issues },
      );
    }
    throw error;
  }
}

function normalizeEditableValues(values: EditableSettingsValues): EditableSettingsValues {
  return {
    ...values,
    security: {
      cors: {
        ...values.security.cors,
        allowedOrigins: dedupe(values.security.cors.allowedOrigins.map((origin) => origin.trim())),
      },
    },
    pty: {
      ...values.pty,
      termName: values.pty.termName.trim(),
    },
    fileManager: {
      ...values.fileManager,
      blockedExtensions: dedupe(values.fileManager.blockedExtensions.map(normalizeExtension)),
      blockedPaths: dedupe(values.fileManager.blockedPaths.map((entry) => entry.trim())),
    },
  };
}

function normalizeExtension(extension: string): string {
  const trimmed = extension.trim().toLowerCase();
  return trimmed.startsWith('.') ? trimmed : `.${trimmed}`;
}

function dedupe(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function collectUnsupportedPaths(issues: z.ZodIssue[]): string[] {
  const unsupported = new Set<string>();

  for (const issue of issues) {
    if (issue.code !== 'unrecognized_keys') {
      continue;
    }

    for (const key of issue.keys) {
      unsupported.add([...issue.path, key].join('.'));
    }
  }

  return [...unsupported];
}

function validatePasswordPatch(patch: SettingsPatchRequest, authService: AuthService): void {
  const authPatch = patch.auth;
  if (!authPatch) {
    return;
  }

  const requestedPasswordChange = Boolean(authPatch.currentPassword || authPatch.newPassword || authPatch.confirmPassword);
  if (!requestedPasswordChange) {
    return;
  }

  if (!authPatch.currentPassword) {
    throw new AppError(ErrorCode.CURRENT_PASSWORD_REQUIRED);
  }

  if (!authPatch.newPassword || !authPatch.confirmPassword) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'New password and confirmation are required');
  }

  if (authPatch.newPassword !== authPatch.confirmPassword) {
    throw new AppError(ErrorCode.PASSWORD_CONFIRM_MISMATCH);
  }

  const passwordPolicy = validatePasswordPolicy(authPatch.newPassword);
  if (!passwordPolicy.valid) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, passwordPolicy.message);
  }

  if (!authService.validatePassword(authPatch.currentPassword)) {
    throw new AppError(ErrorCode.INVALID_CURRENT_PASSWORD);
  }
}

function validateCorsPatch(values: EditableSettingsValues, origin?: string): void {
  const allowedOrigins = values.security.cors.allowedOrigins;
  if (values.security.cors.credentials && allowedOrigins.includes('*')) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Wildcard origins cannot be used with credentials');
  }

  if (origin && allowedOrigins.length > 0 && !allowedOrigins.includes(origin)) {
    throw new AppError(ErrorCode.CURRENT_ORIGIN_BLOCKED);
  }

  for (const blockedExtension of values.fileManager.blockedExtensions) {
    if (!blockedExtension.startsWith('.')) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Blocked extensions must begin with a dot');
    }
  }

  for (const blockedPath of values.fileManager.blockedPaths) {
    if (/\s/.test(blockedPath)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Blocked paths cannot contain whitespace');
    }
  }
}

function validatePlatformPatch(
  values: EditableSettingsValues,
  changedKeys: EditableSettingsKey[],
  platform: NodeJS.Platform = process.platform,
): void {
  const normalizedPty = normalizePtyConfigForPlatform(values.pty, platform);

  if (platform !== 'win32' && changedKeys.includes('pty.useConpty') && values.pty.useConpty !== normalizedPty.useConpty) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'ConPTY is only available on Windows');
  }

  if (
    platform !== 'win32'
    && changedKeys.includes('pty.windowsPowerShellBackend')
    && values.pty.windowsPowerShellBackend !== normalizedPty.windowsPowerShellBackend
  ) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'PowerShell backend override is only available on Windows');
  }

  if (platform !== 'win32' && changedKeys.includes('pty.shell') && isWindowsOnlyShell(values.pty.shell)) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, 'Selected shell is not supported on this platform');
  }

}

function validateCapabilityPatch(
  values: EditableSettingsValues,
  changedKeys: EditableSettingsKey[],
  snapshot: EditableSettingsSnapshot,
): void {
  for (const key of changedKeys) {
    const capability = snapshot.capabilities[key];
    if (capability && !capability.available) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        capability.reason ?? `Setting is not available: ${key}`,
      );
    }
  }

  if (changedKeys.includes('pty.useConpty') && !snapshot.capabilities['pty.useConpty']?.available) {
    throw new AppError(ErrorCode.VALIDATION_ERROR, snapshot.capabilities['pty.useConpty']?.reason ?? 'Selected PTY backend is unavailable on this host');
  }

  if (changedKeys.includes('pty.useConpty') && values.pty.useConpty === false) {
    const allowedBackends = snapshot.capabilities['pty.windowsPowerShellBackend']?.options ?? [];
    if (!allowedBackends.includes('winpty')) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        snapshot.capabilities['pty.windowsPowerShellBackend']?.reason ?? 'winpty is unavailable on this host',
      );
    }
  }

  if (changedKeys.includes('pty.windowsPowerShellBackend')) {
    const allowed = snapshot.capabilities['pty.windowsPowerShellBackend']?.options ?? [];
    const selectedBackend = values.pty.windowsPowerShellBackend ?? 'inherit';
    if (!allowed.includes(selectedBackend)) {
      throw new AppError(
        ErrorCode.VALIDATION_ERROR,
        snapshot.capabilities['pty.windowsPowerShellBackend']?.reason ?? 'Selected PowerShell backend is unavailable on this host',
      );
    }
  }

  if (changedKeys.includes('pty.shell')) {
    const allowed = snapshot.capabilities['pty.shell']?.options ?? [];
    if (!allowed.includes(values.pty.shell)) {
      throw new AppError(ErrorCode.VALIDATION_ERROR, 'Selected shell is not supported on this host');
    }
  }
}

function buildApplySummary(
  changedKeys: EditableSettingsKey[],
  runtimeConfigStore: RuntimeConfigStore,
  warnings: string[] = [],
): SettingsApplySummary {
  const capabilities = runtimeConfigStore.getFieldCapabilities();
  const summary: SettingsApplySummary = {
    immediate: [],
    new_logins: [],
    new_sessions: [],
    warnings: [...warnings],
  };

  for (const key of changedKeys) {
    const capability = capabilities[key];
    if (!capability?.available) {
      continue;
    }
    summary[capability.applyScope].push(key);
  }

  return summary;
}

function getFileManagerConfig(config: Config): FileManagerConfig {
  return {
    maxFileSize: config.fileManager?.maxFileSize ?? 1048576,
    maxDirectoryEntries: config.fileManager?.maxDirectoryEntries ?? 10000,
    blockedExtensions: [...(config.fileManager?.blockedExtensions ?? ['.exe', '.dll', '.so', '.bin'])],
    blockedPaths: [...(config.fileManager?.blockedPaths ?? ['.ssh', '.gnupg', '.aws'])],
    cwdCacheTtlMs: config.fileManager?.cwdCacheTtlMs ?? 1000,
    maxImageFileSize: config.fileManager?.maxImageFileSize ?? 20971520,
    maxUploadFileSize: config.fileManager?.maxUploadFileSize ?? 2147483648,
    maxExtractBytes: config.fileManager?.maxExtractBytes ?? 10737418240,
    maxExtractEntries: config.fileManager?.maxExtractEntries ?? 100000,
    // @req SEC-FOP-003 AC-1
    allowOutsideSessionFiles: config.fileManager?.allowOutsideSessionFiles ?? false,
  };
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
