import JSON5 from 'json5';
import { recordRawConfigSnapshot } from '../utils/rawConfigSnapshot.js';
import { readFileSync } from 'fs';
import { isDeepStrictEqual } from 'util';
import type {
  Config,
  ResourceLimitsConfig,
  StabilityModesConfig,
} from '../types/config.types.js';
import type { EditableSettingsKey, EditableSettingsValues } from '../types/settings.types.js';
import {
  configSchema,
  resourceLimitsSchema,
  sessionSchema, memorySchema, sessionBoardSchema, diagnosticsSchema,
  stabilityModesSchema,
  GIT_QUICK_TIMEOUT_MS_DEFAULT,
  GIT_TIMEOUT_MS_DEFAULT,
} from '../schemas/config.schema.js';
import { getConfigPath } from '../utils/config.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import { setJson5Value } from '../utils/json5Text.js';
import { writeOwnerOnlyFileSync } from '../utils/ownerOnlyFile.js';
import { normalizeRawConfigForPlatform } from '../utils/ptyPlatformPolicy.js';
import { registerTerminalResourceConfigProvenance } from './TerminalResourcePolicy.js';

interface SecretPatch {
  authPassword?: string;
  authJwtSecret?: string;
}

const RESOURCE_LIMIT_SECTION_NAMES = [
  'headless',
  'ws',
  'clientWs',
  'terminal',
  'snapshots',
  'workspaceRuntime',
  'telemetry',
] as const;

type ResourceLimitSectionName = typeof RESOURCE_LIMIT_SECTION_NAMES[number];

interface PersistOptions {
  dryRun?: boolean;
  changedKeys?: EditableSettingsKey[];
}

export interface PersistResult {
  previousConfig: Config;
  nextConfig: Config;
  renderedContent: string;
  backupPath: string;
}

export class ConfigFileRepository {
  constructor(
    private readonly configPath: string = getConfigPath(),
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  persistAuthPassword(authPassword: string, options: Pick<PersistOptions, 'dryRun'> = {}): PersistResult {
    return this.persistAuthSecrets({ authPassword }, options);
  }

  persistAuthSecrets(
    secrets: SecretPatch,
    options: Pick<PersistOptions, 'dryRun'> = {},
  ): PersistResult {
    try {
      const originalContent = readFileSync(this.configPath, 'utf-8');
      const rawConfig = JSON5.parse(originalContent) as Record<string, unknown>;
      const previousConfig = parseConfigForPlatform(rawConfig, this.platform);
      const mergedRawConfig = structuredClone(rawConfig);
      let renderedContent = originalContent;
      for (const [key, value] of [['password', secrets.authPassword], ['jwtSecret', secrets.authJwtSecret]] as const) {
        if (value === undefined) continue;
        setPath(mergedRawConfig, ['auth', key], value);
        renderedContent = setJson5Value(renderedContent, ['auth', key], renderJson5Value(value));
      }

      const nextConfig = parseConfigForPlatform(mergedRawConfig, this.platform);
      // @req SEC-BGSTAB-013 AC-1: the secret goes in and nothing else changes, whatever the layout.
      if (!isDeepStrictEqual(JSON5.parse(renderedContent), mergedRawConfig)) {
        throw new AppError(ErrorCode.CONFIG_PERSIST_FAILED, 'The secret could not be placed in the text of the config file');
      }

      if (!options.dryRun) {
        this.writePreparedResult({
          previousConfig,
          nextConfig,
          renderedContent,
          backupPath: `${this.configPath}.bak`,
        });
      }

      return {
        previousConfig,
        nextConfig,
        renderedContent,
        backupPath: `${this.configPath}.bak`,
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }

      throw new AppError(
        ErrorCode.CONFIG_PERSIST_FAILED,
        error instanceof Error ? error.message : 'Unknown configuration persistence error',
      );
    }
  }

  persistEditableValues(
    values: EditableSettingsValues,
    secrets: Pick<SecretPatch, 'authPassword'> = {},
    options: PersistOptions = {},
  ): PersistResult {
    try {
      const originalContent = readFileSync(this.configPath, 'utf-8');
      const rawConfig = JSON5.parse(originalContent) as Record<string, unknown>;
      const previousConfig = parseConfigForPlatform(rawConfig, this.platform);

      const mergedRawConfig = applyEditableValues(structuredClone(rawConfig), values, secrets, options.changedKeys);
      const nextConfig = parseConfigForPlatform(mergedRawConfig, this.platform);
      const renderedContent = renderPatchedConfig(originalContent, nextConfig, secrets, options.changedKeys);
      // @req SEC-BGSTAB-013 AC-6: a save that did not reach the file must not answer as if it had.
      if (!isDeepStrictEqual(parseConfigForPlatform(JSON5.parse(renderedContent), this.platform), nextConfig)) {
        throw new AppError(ErrorCode.CONFIG_PERSIST_FAILED, 'The settings could not be placed in the text of the config file');
      }

      if (!options.dryRun) {
        this.writePreparedResult({
          previousConfig,
          nextConfig,
          renderedContent,
          backupPath: `${this.configPath}.bak`,
        });
      }

      return {
        previousConfig,
        nextConfig,
        renderedContent,
        backupPath: `${this.configPath}.bak`,
      };
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError(
        ErrorCode.CONFIG_PERSIST_FAILED,
        error instanceof Error ? error.message : 'Unknown configuration persistence error',
      );
    }
  }

  writePreparedResult(result: PersistResult): void {
    try {
      // @req SEC-BGSTAB-012 AC-1
      writeOwnerOnlyFileSync(result.backupPath, readFileSync(this.configPath));
      writeOwnerOnlyFileSync(this.configPath, result.renderedContent);
      // OPS-BGSTAB-012: the raw snapshot behind `explicit` is refreshed HERE, on the one
      // path that actually rewrites the file, rather than alongside the runtime apply.
      // Updating the raw view and the runtime view from two places is how they drift, and
      // the drift is silent: `explicit` would keep describing the boot-time file while the
      // effective values described the patched runtime, and both halves would look right.
      // The re-parse is of the rendered text that was just written, NOT of the parsed
      // Config -- a parsed config has zod's defaults filled in and would report every key
      // as declared.
      recordRawConfigSnapshot(JSON5.parse(result.renderedContent));
    } catch (error) {
      throw new AppError(
        ErrorCode.CONFIG_PERSIST_FAILED,
        error instanceof Error ? error.message : 'Unknown configuration persistence error',
      );
    }
  }
}

function applyEditableValues(
  rawConfig: Record<string, unknown>,
  values: EditableSettingsValues,
  secrets: Pick<SecretPatch, 'authPassword'>,
  changedKeys?: EditableSettingsKey[],
): Record<string, unknown> {
  const shouldApply = (key: EditableSettingsKey) => !changedKeys || changedKeys.includes(key);
  const resourceLimits = values.resourceLimits ?? resourceLimitsSchema.parse({});
  const stabilityModes = values.stabilityModes ?? stabilityModesSchema.parse({});

  if (shouldApply('auth.durationMs')) setPath(rawConfig, ['auth', 'durationMs'], values.auth.durationMs);
  if (shouldApply('auth.localhostNoAuth')) setPath(rawConfig, ['auth', 'localhostNoAuth'], values.auth.localhostNoAuth);
  if (shouldApply('auth.refreshGraceSeconds')) setPath(rawConfig, ['auth', 'refreshGraceSeconds'], values.auth.refreshGraceSeconds);
  if (shouldApply('twoFactor.enabled')) setPath(rawConfig, ['twoFactor', 'enabled'], values.twoFactor.enabled);
  if (shouldApply('twoFactor.externalOnly')) setPath(rawConfig, ['twoFactor', 'externalOnly'], values.twoFactor.externalOnly);
  if (shouldApply('twoFactor.issuer')) setPath(rawConfig, ['twoFactor', 'issuer'], values.twoFactor.issuer);
  if (shouldApply('twoFactor.accountName')) setPath(rawConfig, ['twoFactor', 'accountName'], values.twoFactor.accountName);
  if (shouldApply('security.cors.allowedOrigins')) setPath(rawConfig, ['security', 'cors', 'allowedOrigins'], values.security.cors.allowedOrigins);
  if (shouldApply('security.cors.credentials')) setPath(rawConfig, ['security', 'cors', 'credentials'], values.security.cors.credentials);
  if (shouldApply('security.cors.maxAge')) setPath(rawConfig, ['security', 'cors', 'maxAge'], values.security.cors.maxAge);
  if (shouldApply('pty.termName')) setPath(rawConfig, ['pty', 'termName'], values.pty.termName);
  if (shouldApply('pty.defaultCols')) setPath(rawConfig, ['pty', 'defaultCols'], values.pty.defaultCols);
  if (shouldApply('pty.defaultRows')) setPath(rawConfig, ['pty', 'defaultRows'], values.pty.defaultRows);
  if (shouldApply('pty.useConpty')) setPath(rawConfig, ['pty', 'useConpty'], values.pty.useConpty);
  if (shouldApply('pty.windowsPowerShellBackend')) setPath(rawConfig, ['pty', 'windowsPowerShellBackend'], values.pty.windowsPowerShellBackend);
  if (shouldApply('pty.shell')) setPath(rawConfig, ['pty', 'shell'], values.pty.shell);
  if (shouldApply('session.idleDelayMs')) setPath(rawConfig, ['session', 'idleDelayMs'], values.session.idleDelayMs);
  if (shouldApply('session.autoSave.enabled')) setPath(rawConfig, ['session', 'autoSave', 'enabled'], values.session.autoSave.enabled);
  if (shouldApply('session.autoSave.intervalMinutes')) setPath(rawConfig, ['session', 'autoSave', 'intervalMinutes'], values.session.autoSave.intervalMinutes);
  if (shouldApply('session.snapshotRetention')) setPath(rawConfig, ['session', 'snapshotRetention'], values.session.snapshotRetention);
  if (shouldApply('fileManager.maxFileSize')) setPath(rawConfig, ['fileManager', 'maxFileSize'], values.fileManager.maxFileSize);
  if (shouldApply('fileManager.maxDirectoryEntries')) setPath(rawConfig, ['fileManager', 'maxDirectoryEntries'], values.fileManager.maxDirectoryEntries);
  if (shouldApply('fileManager.blockedExtensions')) setPath(rawConfig, ['fileManager', 'blockedExtensions'], values.fileManager.blockedExtensions);
  if (shouldApply('fileManager.blockedPaths')) setPath(rawConfig, ['fileManager', 'blockedPaths'], values.fileManager.blockedPaths);
  if (shouldApply('fileManager.cwdCacheTtlMs')) setPath(rawConfig, ['fileManager', 'cwdCacheTtlMs'], values.fileManager.cwdCacheTtlMs);
  if (shouldApply('fileManager.gitQuickTimeoutMs')) setPath(rawConfig, ['fileManager', 'gitQuickTimeoutMs'], values.fileManager.gitQuickTimeoutMs);
  if (shouldApply('fileManager.gitTimeoutMs')) setPath(rawConfig, ['fileManager', 'gitTimeoutMs'], values.fileManager.gitTimeoutMs);
  // SEC-FOP-003 AC-1
  if (shouldApply('fileManager.allowOutsideSessionFiles')) setPath(rawConfig, ['fileManager', 'allowOutsideSessionFiles'], values.fileManager.allowOutsideSessionFiles);
  if (shouldApply('resourceLimits.headless.pendingOutputMaxBytes')) setPath(rawConfig, ['resourceLimits', 'headless', 'pendingOutputMaxBytes'], resourceLimits.headless.pendingOutputMaxBytes);
  if (shouldApply('resourceLimits.headless.pendingOutputMaxChunks')) setPath(rawConfig, ['resourceLimits', 'headless', 'pendingOutputMaxChunks'], resourceLimits.headless.pendingOutputMaxChunks);
  if (shouldApply('resourceLimits.headless.writeLagWarnMs')) setPath(rawConfig, ['resourceLimits', 'headless', 'writeLagWarnMs'], resourceLimits.headless.writeLagWarnMs);
  if (shouldApply('resourceLimits.headless.writeBatchMaxBytes')) setPath(rawConfig, ['resourceLimits', 'headless', 'writeBatchMaxBytes'], resourceLimits.headless.writeBatchMaxBytes);
  if (shouldApply('resourceLimits.headless.overflowPolicy')) setPath(rawConfig, ['resourceLimits', 'headless', 'overflowPolicy'], resourceLimits.headless.overflowPolicy);
  if (shouldApply('resourceLimits.ws.serverBufferedHighWaterBytes')) setPath(rawConfig, ['resourceLimits', 'ws', 'serverBufferedHighWaterBytes'], resourceLimits.ws.serverBufferedHighWaterBytes);
  if (shouldApply('resourceLimits.ws.serverBufferedHardLimitBytes')) setPath(rawConfig, ['resourceLimits', 'ws', 'serverBufferedHardLimitBytes'], resourceLimits.ws.serverBufferedHardLimitBytes);
  if (shouldApply('resourceLimits.ws.perClientOutputQueueMaxBytes')) setPath(rawConfig, ['resourceLimits', 'ws', 'perClientOutputQueueMaxBytes'], resourceLimits.ws.perClientOutputQueueMaxBytes);
  if (shouldApply('resourceLimits.ws.perClientControlQueueMaxBytes')) setPath(rawConfig, ['resourceLimits', 'ws', 'perClientControlQueueMaxBytes'], resourceLimits.ws.perClientControlQueueMaxBytes);
  if (shouldApply('resourceLimits.ws.outputCoalesceWindowMs')) setPath(rawConfig, ['resourceLimits', 'ws', 'outputCoalesceWindowMs'], resourceLimits.ws.outputCoalesceWindowMs);
  if (shouldApply('resourceLimits.clientWs.inputBackpressureBytes')) setPath(rawConfig, ['resourceLimits', 'clientWs', 'inputBackpressureBytes'], resourceLimits.clientWs.inputBackpressureBytes);
  if (shouldApply('resourceLimits.clientWs.hardReconnectBytes')) setPath(rawConfig, ['resourceLimits', 'clientWs', 'hardReconnectBytes'], resourceLimits.clientWs.hardReconnectBytes);
  if (shouldApply('resourceLimits.terminal.visibleOutputQueueMaxBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'visibleOutputQueueMaxBytes'], resourceLimits.terminal.visibleOutputQueueMaxBytes);
  if (shouldApply('resourceLimits.terminal.visibleOutputMaxChunks')) setPath(rawConfig, ['resourceLimits', 'terminal', 'visibleOutputMaxChunks'], resourceLimits.terminal.visibleOutputMaxChunks);
  if (shouldApply('resourceLimits.terminal.checkpointMaxBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'checkpointMaxBytes'], resourceLimits.terminal.checkpointMaxBytes);
  if (shouldApply('resourceLimits.terminal.visibleFlushBudgetBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'visibleFlushBudgetBytes'], resourceLimits.terminal.visibleFlushBudgetBytes);
  if (shouldApply('resourceLimits.terminal.visibleFlushFrameBudgetMs')) setPath(rawConfig, ['resourceLimits', 'terminal', 'visibleFlushFrameBudgetMs'], resourceLimits.terminal.visibleFlushFrameBudgetMs);
  if (shouldApply('resourceLimits.terminal.hiddenOutputPolicy')) setPath(rawConfig, ['resourceLimits', 'terminal', 'hiddenOutputPolicy'], resourceLimits.terminal.hiddenOutputPolicy);
  if (shouldApply('resourceLimits.terminal.hiddenOutputTailBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'hiddenOutputTailBytes'], resourceLimits.terminal.hiddenOutputTailBytes);
  if (shouldApply('resourceLimits.terminal.inputQueueMaxBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'inputQueueMaxBytes'], resourceLimits.terminal.inputQueueMaxBytes);
  if (shouldApply('resourceLimits.terminal.checkpointChunkBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'checkpointChunkBytes'], resourceLimits.terminal.checkpointChunkBytes);
  if (shouldApply('resourceLimits.terminal.checkpointMaxChunks')) setPath(rawConfig, ['resourceLimits', 'terminal', 'checkpointMaxChunks'], resourceLimits.terminal.checkpointMaxChunks);
  if (shouldApply('resourceLimits.terminal.inputQueueMaxCount')) setPath(rawConfig, ['resourceLimits', 'terminal', 'inputQueueMaxCount'], resourceLimits.terminal.inputQueueMaxCount);
  if (shouldApply('resourceLimits.terminal.inputQueueTtlMs')) setPath(rawConfig, ['resourceLimits', 'terminal', 'inputQueueTtlMs'], resourceLimits.terminal.inputQueueTtlMs);
  if (shouldApply('resourceLimits.terminal.transportOutboxMaxBytes')) setPath(rawConfig, ['resourceLimits', 'terminal', 'transportOutboxMaxBytes'], resourceLimits.terminal.transportOutboxMaxBytes);
  if (shouldApply('resourceLimits.terminal.transportOutboxTtlMs')) setPath(rawConfig, ['resourceLimits', 'terminal', 'transportOutboxTtlMs'], resourceLimits.terminal.transportOutboxTtlMs);
  if (shouldApply('resourceLimits.terminal.scrollbackLines')) setPath(rawConfig, ['resourceLimits', 'terminal', 'scrollbackLines'], resourceLimits.terminal.scrollbackLines);
  if (shouldApply('resourceLimits.snapshots.perSnapshotMaxChars')) setPath(rawConfig, ['resourceLimits', 'snapshots', 'perSnapshotMaxChars'], resourceLimits.snapshots.perSnapshotMaxChars);
  if (shouldApply('resourceLimits.snapshots.totalStorageBudgetChars')) setPath(rawConfig, ['resourceLimits', 'snapshots', 'totalStorageBudgetChars'], resourceLimits.snapshots.totalStorageBudgetChars);
  if (shouldApply('resourceLimits.snapshots.maxEntries')) setPath(rawConfig, ['resourceLimits', 'snapshots', 'maxEntries'], resourceLimits.snapshots.maxEntries);
  if (shouldApply('resourceLimits.snapshots.tombstoneTtlMs')) setPath(rawConfig, ['resourceLimits', 'snapshots', 'tombstoneTtlMs'], resourceLimits.snapshots.tombstoneTtlMs);
  if (shouldApply('resourceLimits.workspaceRuntime.maxLiveWorkspaces')) setPath(rawConfig, ['resourceLimits', 'workspaceRuntime', 'maxLiveWorkspaces'], resourceLimits.workspaceRuntime.maxLiveWorkspaces);
  if (shouldApply('resourceLimits.workspaceRuntime.maxLiveTerminals')) setPath(rawConfig, ['resourceLimits', 'workspaceRuntime', 'maxLiveTerminals'], resourceLimits.workspaceRuntime.maxLiveTerminals);
  if (shouldApply('resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs')) setPath(rawConfig, ['resourceLimits', 'workspaceRuntime', 'hiddenRuntimeTtlMs'], resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs);
  if (shouldApply('resourceLimits.telemetry.recentEventLimit')) setPath(rawConfig, ['resourceLimits', 'telemetry', 'recentEventLimit'], resourceLimits.telemetry.recentEventLimit);
  if (shouldApply('stabilityModes.headlessQueueMode')) setPath(rawConfig, ['stabilityModes', 'headlessQueueMode'], stabilityModes.headlessQueueMode);
  if (shouldApply('stabilityModes.wsSendMode')) setPath(rawConfig, ['stabilityModes', 'wsSendMode'], stabilityModes.wsSendMode);
  if (shouldApply('stabilityModes.frontendRuntimeResidency')) setPath(rawConfig, ['stabilityModes', 'frontendRuntimeResidency'], stabilityModes.frontendRuntimeResidency);
  // FR-MEM-023 AC-1
  if (shouldApply('memory.enabled')) setPath(rawConfig, ['memory', 'enabled'], values.memory.enabled);
  // FR-SBOARD-024 AC-1
  if (shouldApply('sessionBoard.enabled')) setPath(rawConfig, ['sessionBoard', 'enabled'], values.sessionBoard.enabled);
  // OBS-BGSTAB-012 AC-8
  if (shouldApply('diagnostics.inputLatencyLog')) setPath(rawConfig, ['diagnostics', 'inputLatencyLog'], values.diagnostics.inputLatencyLog);

  if (secrets.authPassword !== undefined) {
    setPath(rawConfig, ['auth', 'password'], secrets.authPassword);
  }

  return rawConfig;
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cursor = target;
  for (let index = 0; index < path.length - 1; index += 1) {
    const key = path[index];
    if (typeof cursor[key] !== 'object' || cursor[key] === null || Array.isArray(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]] = value;
}

function renderPatchedConfig(
  content: string,
  config: Config,
  secrets: Pick<SecretPatch, 'authPassword'>,
  changedKeys?: EditableSettingsKey[],
): string {
  const shouldRender = (key: EditableSettingsKey) => !changedKeys || changedKeys.includes(key);
  const replacements = new Map<string, string>();
  const resourceLimits = resourceLimitsSchema.parse(config.resourceLimits);
  const stabilityModes = stabilityModesSchema.parse(config.stabilityModes);

  if (shouldRender('auth.durationMs')) replacements.set('auth.durationMs', renderJson5Value(config.auth?.durationMs ?? 1800000));
  if (shouldRender('auth.localhostNoAuth')) replacements.set('auth.localhostNoAuth', renderJson5Value(config.auth?.localhostNoAuth ?? false));
  if (shouldRender('auth.refreshGraceSeconds')) replacements.set('auth.refreshGraceSeconds', renderJson5Value(config.auth?.refreshGraceSeconds ?? 180));
  if (shouldRender('twoFactor.enabled')) replacements.set('twoFactor.enabled', renderJson5Value(config.twoFactor?.enabled ?? false));
  if (shouldRender('twoFactor.externalOnly')) replacements.set('twoFactor.externalOnly', renderJson5Value(config.twoFactor?.externalOnly ?? false));
  if (shouldRender('twoFactor.issuer')) replacements.set('twoFactor.issuer', renderJson5Value(config.twoFactor?.issuer ?? 'BuilderGate'));
  if (shouldRender('twoFactor.accountName')) replacements.set('twoFactor.accountName', renderJson5Value(config.twoFactor?.accountName ?? 'admin'));
  if (shouldRender('security.cors.allowedOrigins')) replacements.set('security.cors.allowedOrigins', renderJson5Value(config.security?.cors.allowedOrigins ?? []));
  if (shouldRender('security.cors.credentials')) replacements.set('security.cors.credentials', renderJson5Value(config.security?.cors.credentials ?? true));
  if (shouldRender('security.cors.maxAge')) replacements.set('security.cors.maxAge', renderJson5Value(config.security?.cors.maxAge ?? 86400));
  if (shouldRender('pty.termName')) replacements.set('pty.termName', renderJson5Value(config.pty.termName));
  if (shouldRender('pty.defaultCols')) replacements.set('pty.defaultCols', renderJson5Value(config.pty.defaultCols));
  if (shouldRender('pty.defaultRows')) replacements.set('pty.defaultRows', renderJson5Value(config.pty.defaultRows));
  if (shouldRender('pty.useConpty')) replacements.set('pty.useConpty', renderJson5Value(config.pty.useConpty));
  if (shouldRender('pty.windowsPowerShellBackend')) replacements.set('pty.windowsPowerShellBackend', renderJson5Value(config.pty.windowsPowerShellBackend ?? 'inherit'));
  if (shouldRender('pty.shell')) replacements.set('pty.shell', renderJson5Value(config.pty.shell));
  if (shouldRender('session.idleDelayMs')) replacements.set('session.idleDelayMs', renderJson5Value(config.session.idleDelayMs));
  const sessionSave = sessionSchema.parse(config.session);
  if (shouldRender('session.autoSave.enabled')) replacements.set('session.autoSave.enabled', renderJson5Value(sessionSave.autoSave.enabled));
  if (shouldRender('session.autoSave.intervalMinutes')) replacements.set('session.autoSave.intervalMinutes', renderJson5Value(sessionSave.autoSave.intervalMinutes));
  if (shouldRender('session.snapshotRetention')) replacements.set('session.snapshotRetention', renderJson5Value(sessionSave.snapshotRetention));
  if (shouldRender('fileManager.maxFileSize')) replacements.set('fileManager.maxFileSize', renderJson5Value(config.fileManager?.maxFileSize ?? 1048576));
  if (shouldRender('fileManager.maxDirectoryEntries')) replacements.set('fileManager.maxDirectoryEntries', renderJson5Value(config.fileManager?.maxDirectoryEntries ?? 10000));
  if (shouldRender('fileManager.blockedExtensions')) replacements.set('fileManager.blockedExtensions', renderJson5Value(config.fileManager?.blockedExtensions ?? []));
  if (shouldRender('fileManager.blockedPaths')) replacements.set('fileManager.blockedPaths', renderJson5Value(config.fileManager?.blockedPaths ?? []));
  if (shouldRender('fileManager.cwdCacheTtlMs')) replacements.set('fileManager.cwdCacheTtlMs', renderJson5Value(config.fileManager?.cwdCacheTtlMs ?? 1000));
  if (shouldRender('fileManager.gitQuickTimeoutMs')) replacements.set('fileManager.gitQuickTimeoutMs', renderJson5Value(config.fileManager?.gitQuickTimeoutMs ?? GIT_QUICK_TIMEOUT_MS_DEFAULT));
  if (shouldRender('fileManager.gitTimeoutMs')) replacements.set('fileManager.gitTimeoutMs', renderJson5Value(config.fileManager?.gitTimeoutMs ?? GIT_TIMEOUT_MS_DEFAULT));
  if (shouldRender('fileManager.allowOutsideSessionFiles')) replacements.set('fileManager.allowOutsideSessionFiles', renderJson5Value(config.fileManager?.allowOutsideSessionFiles ?? false));
  if (shouldRender('resourceLimits.headless.pendingOutputMaxBytes')) replacements.set('resourceLimits.headless.pendingOutputMaxBytes', renderJson5Value(resourceLimits.headless.pendingOutputMaxBytes));
  if (shouldRender('resourceLimits.headless.pendingOutputMaxChunks')) replacements.set('resourceLimits.headless.pendingOutputMaxChunks', renderJson5Value(resourceLimits.headless.pendingOutputMaxChunks));
  if (shouldRender('resourceLimits.headless.writeLagWarnMs')) replacements.set('resourceLimits.headless.writeLagWarnMs', renderJson5Value(resourceLimits.headless.writeLagWarnMs));
  if (shouldRender('resourceLimits.headless.writeBatchMaxBytes')) replacements.set('resourceLimits.headless.writeBatchMaxBytes', renderJson5Value(resourceLimits.headless.writeBatchMaxBytes));
  if (shouldRender('resourceLimits.headless.overflowPolicy')) replacements.set('resourceLimits.headless.overflowPolicy', renderJson5Value(resourceLimits.headless.overflowPolicy));
  if (shouldRender('resourceLimits.ws.serverBufferedHighWaterBytes')) replacements.set('resourceLimits.ws.serverBufferedHighWaterBytes', renderJson5Value(resourceLimits.ws.serverBufferedHighWaterBytes));
  if (shouldRender('resourceLimits.ws.serverBufferedHardLimitBytes')) replacements.set('resourceLimits.ws.serverBufferedHardLimitBytes', renderJson5Value(resourceLimits.ws.serverBufferedHardLimitBytes));
  if (shouldRender('resourceLimits.ws.perClientOutputQueueMaxBytes')) replacements.set('resourceLimits.ws.perClientOutputQueueMaxBytes', renderJson5Value(resourceLimits.ws.perClientOutputQueueMaxBytes));
  if (shouldRender('resourceLimits.ws.perClientControlQueueMaxBytes')) replacements.set('resourceLimits.ws.perClientControlQueueMaxBytes', renderJson5Value(resourceLimits.ws.perClientControlQueueMaxBytes));
  if (shouldRender('resourceLimits.ws.outputCoalesceWindowMs')) replacements.set('resourceLimits.ws.outputCoalesceWindowMs', renderJson5Value(resourceLimits.ws.outputCoalesceWindowMs));
  if (shouldRender('resourceLimits.clientWs.inputBackpressureBytes')) replacements.set('resourceLimits.clientWs.inputBackpressureBytes', renderJson5Value(resourceLimits.clientWs.inputBackpressureBytes));
  if (shouldRender('resourceLimits.clientWs.hardReconnectBytes')) replacements.set('resourceLimits.clientWs.hardReconnectBytes', renderJson5Value(resourceLimits.clientWs.hardReconnectBytes));
  if (shouldRender('resourceLimits.terminal.visibleOutputQueueMaxBytes')) replacements.set('resourceLimits.terminal.visibleOutputQueueMaxBytes', renderJson5Value(resourceLimits.terminal.visibleOutputQueueMaxBytes));
  if (shouldRender('resourceLimits.terminal.visibleOutputMaxChunks')) replacements.set('resourceLimits.terminal.visibleOutputMaxChunks', renderJson5Value(resourceLimits.terminal.visibleOutputMaxChunks));
  if (shouldRender('resourceLimits.terminal.checkpointMaxBytes')) replacements.set('resourceLimits.terminal.checkpointMaxBytes', renderJson5Value(resourceLimits.terminal.checkpointMaxBytes));
  if (shouldRender('resourceLimits.terminal.visibleFlushBudgetBytes')) replacements.set('resourceLimits.terminal.visibleFlushBudgetBytes', renderJson5Value(resourceLimits.terminal.visibleFlushBudgetBytes));
  if (shouldRender('resourceLimits.terminal.visibleFlushFrameBudgetMs')) replacements.set('resourceLimits.terminal.visibleFlushFrameBudgetMs', renderJson5Value(resourceLimits.terminal.visibleFlushFrameBudgetMs));
  if (shouldRender('resourceLimits.terminal.hiddenOutputPolicy')) replacements.set('resourceLimits.terminal.hiddenOutputPolicy', renderJson5Value(resourceLimits.terminal.hiddenOutputPolicy));
  if (shouldRender('resourceLimits.terminal.hiddenOutputTailBytes')) replacements.set('resourceLimits.terminal.hiddenOutputTailBytes', renderJson5Value(resourceLimits.terminal.hiddenOutputTailBytes));
  if (shouldRender('resourceLimits.terminal.inputQueueMaxBytes')) replacements.set('resourceLimits.terminal.inputQueueMaxBytes', renderJson5Value(resourceLimits.terminal.inputQueueMaxBytes));
  if (shouldRender('resourceLimits.terminal.checkpointChunkBytes')) replacements.set('resourceLimits.terminal.checkpointChunkBytes', renderJson5Value(resourceLimits.terminal.checkpointChunkBytes));
  if (shouldRender('resourceLimits.terminal.checkpointMaxChunks')) replacements.set('resourceLimits.terminal.checkpointMaxChunks', renderJson5Value(resourceLimits.terminal.checkpointMaxChunks));
  if (shouldRender('resourceLimits.terminal.inputQueueMaxCount')) replacements.set('resourceLimits.terminal.inputQueueMaxCount', renderJson5Value(resourceLimits.terminal.inputQueueMaxCount));
  if (shouldRender('resourceLimits.terminal.inputQueueTtlMs')) replacements.set('resourceLimits.terminal.inputQueueTtlMs', renderJson5Value(resourceLimits.terminal.inputQueueTtlMs));
  if (shouldRender('resourceLimits.terminal.transportOutboxMaxBytes')) replacements.set('resourceLimits.terminal.transportOutboxMaxBytes', renderJson5Value(resourceLimits.terminal.transportOutboxMaxBytes));
  if (shouldRender('resourceLimits.terminal.transportOutboxTtlMs')) replacements.set('resourceLimits.terminal.transportOutboxTtlMs', renderJson5Value(resourceLimits.terminal.transportOutboxTtlMs));
  if (shouldRender('resourceLimits.terminal.scrollbackLines')) replacements.set('resourceLimits.terminal.scrollbackLines', renderJson5Value(resourceLimits.terminal.scrollbackLines));
  if (shouldRender('resourceLimits.snapshots.perSnapshotMaxChars')) replacements.set('resourceLimits.snapshots.perSnapshotMaxChars', renderJson5Value(resourceLimits.snapshots.perSnapshotMaxChars));
  if (shouldRender('resourceLimits.snapshots.totalStorageBudgetChars')) replacements.set('resourceLimits.snapshots.totalStorageBudgetChars', renderJson5Value(resourceLimits.snapshots.totalStorageBudgetChars));
  if (shouldRender('resourceLimits.snapshots.maxEntries')) replacements.set('resourceLimits.snapshots.maxEntries', renderJson5Value(resourceLimits.snapshots.maxEntries));
  if (shouldRender('resourceLimits.snapshots.tombstoneTtlMs')) replacements.set('resourceLimits.snapshots.tombstoneTtlMs', renderJson5Value(resourceLimits.snapshots.tombstoneTtlMs));
  if (shouldRender('resourceLimits.workspaceRuntime.maxLiveWorkspaces')) replacements.set('resourceLimits.workspaceRuntime.maxLiveWorkspaces', renderJson5Value(resourceLimits.workspaceRuntime.maxLiveWorkspaces));
  if (shouldRender('resourceLimits.workspaceRuntime.maxLiveTerminals')) replacements.set('resourceLimits.workspaceRuntime.maxLiveTerminals', renderJson5Value(resourceLimits.workspaceRuntime.maxLiveTerminals));
  if (shouldRender('resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs')) replacements.set('resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs', renderJson5Value(resourceLimits.workspaceRuntime.hiddenRuntimeTtlMs));
  if (shouldRender('resourceLimits.telemetry.recentEventLimit')) replacements.set('resourceLimits.telemetry.recentEventLimit', renderJson5Value(resourceLimits.telemetry.recentEventLimit));
  if (shouldRender('stabilityModes.headlessQueueMode')) replacements.set('stabilityModes.headlessQueueMode', renderJson5Value(stabilityModes.headlessQueueMode));
  if (shouldRender('stabilityModes.wsSendMode')) replacements.set('stabilityModes.wsSendMode', renderJson5Value(stabilityModes.wsSendMode));
  if (shouldRender('stabilityModes.frontendRuntimeResidency')) replacements.set('stabilityModes.frontendRuntimeResidency', renderJson5Value(stabilityModes.frontendRuntimeResidency));
  const memory = memorySchema.parse(config.memory);
  if (shouldRender('memory.enabled')) replacements.set('memory.enabled', renderJson5Value(memory.enabled));
  const sessionBoard = sessionBoardSchema.parse(config.sessionBoard);
  if (shouldRender('sessionBoard.enabled')) replacements.set('sessionBoard.enabled', renderJson5Value(sessionBoard.enabled));
  const diagnostics = diagnosticsSchema.parse(config.diagnostics);
  if (shouldRender('diagnostics.inputLatencyLog')) replacements.set('diagnostics.inputLatencyLog', renderJson5Value(diagnostics.inputLatencyLog));

  if (secrets.authPassword !== undefined) {
    replacements.set('auth.password', renderJson5Value(secrets.authPassword));
  }

  const fileLimits = (JSON5.parse(content) as { resourceLimits?: Record<string, unknown> }).resourceLimits;
  let text = content;
  const set = (path: string, value: string) => { text = setJson5Value(text, path.split('.'), value); };
  const changedPaths = [...replacements.keys()];
  // A file without a section of the limits gets all of it, and one without any limits all sections, so that they can be edited there.
  for (const sectionName of RESOURCE_LIMIT_SECTION_NAMES) {
    const prefix = fileLimits === undefined ? 'resourceLimits.' : `resourceLimits.${sectionName}.`;
    if (fileLimits?.[sectionName] !== undefined || !changedPaths.some((path) => path.startsWith(prefix))) continue;
    // The scrollback is left out: a file may name it in pty, which counts only while the limits name none.
    for (const [key, limit] of leavesOf(resourceLimits[sectionName])) if (key !== 'scrollbackLines') set(`resourceLimits.${sectionName}.${key}`, renderJson5Value(limit));
  }
  for (const [path, value] of replacements) set(path, value);
  return text;
}

function renderJson5Value(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => JSON.stringify(entry)).join(', ')}]`;
  }

  if (typeof value === 'string') {
    return JSON.stringify(value);
  }

  return String(value);
}

function isNestedConfigRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The values in a section with their dotted keys: renderJson5Value cannot write a block inside it. */
function leavesOf(section: object): Array<[key: string, value: unknown]> {
  return Object.entries(section).flatMap(([key, value]): Array<[string, unknown]> => (isNestedConfigRecord(value)
    ? leavesOf(value).map(([nestedKey, nested]): [string, unknown] => [`${key}.${nestedKey}`, nested])
    : [[key, value]]));
}

function parseConfigForPlatform(rawConfig: Record<string, unknown>, platform: NodeJS.Platform): Config {
  const parsed = configSchema.parse(normalizeRawConfigForPlatform(rawConfig, platform)) as Config;
  return registerTerminalResourceConfigProvenance(parsed, rawConfig, 'config-repository');
}
