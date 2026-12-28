/**
 * Configuration Loader with Zod Validation
 * Phase 1: Security Infrastructure
 * Phase 2: Password Auto-Encryption
 *
 * Loads and validates configuration from config.json5
 * Automatically encrypts plaintext passwords on first load
 */

import JSON5 from 'json5';
import { readFileSync, existsSync } from 'fs';
import { join, dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { configSchema, type ConfigSchema } from '../schemas/config.schema.js';
import type { Config } from '../types/config.types.js';
import { openInstallationCrypto } from '../services/masterKey.js';
import { hasPlaintextPassword, protectConfigFiles } from '../services/storedSecrets.js';
import { registerTerminalResourceConfigProvenance } from '../services/TerminalResourcePolicy.js';
import {
  normalizeRawConfigForPlatform,
} from './ptyPlatformPolicy.js';
import { renderBootstrapConfigTemplate } from './configTemplate.js';
import { loadConfigFromPathStrict } from './configStrictLoader.js';
import { warnUnknownConfigKeys } from '../schemas/unknownConfigKeys.js';
import { writeOwnerOnlyFileSync } from './ownerOnlyFile.js';

export { loadConfigFromPathStrict };

const MODULE_DIR = typeof __dirname === 'string'
  ? __dirname
  : dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH_ENV_KEY = 'BUILDERGATE_CONFIG_PATH';
const SERVER_ROOT_ENV_KEY = 'BUILDERGATE_SERVER_ROOT';

/**
 * Get config file path
 */
export function getConfigPath(): string {
  const configuredPath = process.env[CONFIG_PATH_ENV_KEY]?.trim();
  if (configuredPath) {
    return resolve(configuredPath);
  }

  return join(MODULE_DIR, '../../config.json5');
}

/**
 * Encrypt a plaintext password in the config and save it back to the file. Values under an older
 * version's key are left to the server's start: only loading a config must not change it.
 * @req SEC-BGSTAB-013 AC-1
 */
function encryptPasswordsInConfig(configPath: string, rawConfig: Record<string, unknown>): void {
  if (!hasPlaintextPassword(rawConfig)) {
    console.log('[Config] All passwords already encrypted');
    return;
  }

  protectConfigFiles(configPath, openInstallationCrypto(configPath));
  console.log('[Config] Passwords encrypted and saved to config file');
}

function normalizeAuthPasswordState(rawConfig: Record<string, unknown>): Record<string, unknown> {
  const normalized = structuredClone(rawConfig);

  if (typeof normalized.auth !== 'object' || normalized.auth === null || Array.isArray(normalized.auth)) {
    normalized.auth = {};
  }

  const authSection = normalized.auth as Record<string, unknown>;
  if (authSection.password == null) {
    authSection.password = '';
  }

  return normalized;
}

/**
 * Ensure config.json5 exists — render a built-in bootstrap template if missing
 */
function ensureConfigExists(configPath: string, platform: NodeJS.Platform = process.platform): void {
  if (existsSync(configPath)) return;

  const bootstrapContent = renderBootstrapConfigTemplate(platform);
  writeOwnerOnlyFileSync(configPath, bootstrapContent);
  console.log('[Config] config.json5 not found — created from built-in bootstrap template');
  console.log('[Config] Initial administrator password must be configured in the browser bootstrap flow.');
}

function readNormalizedRawConfig(configPath: string): Record<string, unknown> {
  const configContent = readFileSync(configPath, 'utf-8');
  return normalizeAuthPasswordState(JSON5.parse(configContent));
}

/**
 * Load and validate configuration from config.json5
 * Uses Zod schema for validation and default values
 * Automatically encrypts plaintext passwords
 */
import { recordRawConfigSnapshot } from './rawConfigSnapshot.js';

export function loadConfigFromPath(configPath: string, platform: NodeJS.Platform = process.platform): Config {
  try {
    ensureConfigExists(configPath, platform);
    const rawConfig = readNormalizedRawConfig(configPath);

    // Encrypt passwords if they're plaintext
    try {
      encryptPasswordsInConfig(configPath, rawConfig);

      // Reload config after encryption
      const updatedRawConfig = normalizeRawConfigForPlatform(
        readNormalizedRawConfig(configPath),
        platform,
      );

      // Validate and apply defaults using Zod schema
      const validatedConfig = configSchema.parse(updatedRawConfig);
      console.log('[Config] Configuration loaded successfully');
      recordRawConfigSnapshot(updatedRawConfig);
      return registerTerminalResourceConfigProvenance(
        validatedConfig as Config,
        updatedRawConfig,
        'raw-loader',
      );
    } catch (encryptError) {
      console.warn('[Config] Passwords encryption skipped:', encryptError);
    }

    // Validate and apply defaults using Zod schema
    const normalizedForPlatform = normalizeRawConfigForPlatform(rawConfig, platform);

    // #62: say what was dropped. zod strips unknown keys silently unless a block is .strict(),
    // and only the resourceLimits and stabilityModes subtrees are -- so a typo anywhere else
    // produced a server that started normally and a setting that did nothing.
    warnUnknownConfigKeys(normalizedForPlatform);

    const validatedConfig = configSchema.parse(normalizedForPlatform);

    console.log('[Config] Configuration loaded successfully');

    recordRawConfigSnapshot(rawConfig);
    return registerTerminalResourceConfigProvenance(
      validatedConfig as Config,
      rawConfig,
      'raw-loader',
    );
  } catch (error) {
    if (error instanceof Error) {
      // Check if it's a Zod validation error
      if (error.name === 'ZodError') {
        console.error('[Config] Configuration validation failed:');
        console.error(error.message);
        throw new Error(`Configuration validation failed: ${error.message}`);
      }

      // File not found or other error
      console.warn('[Config] Failed to load config.json5:', error.message);
      console.warn('[Config] Using default configuration');
    }

    // Return validated defaults
    const fallbackConfig = configSchema.parse({}) as Config;
    recordRawConfigSnapshot({});
    return registerTerminalResourceConfigProvenance(fallbackConfig, {}, 'fallback-defaults');
  }
}

function loadConfig(): Config {
  return loadConfigFromPath(getConfigPath(), process.platform);
}

/**
 * Get the server root directory path
 */
export function getServerRoot(): string {
  const configuredRoot = process.env[SERVER_ROOT_ENV_KEY]?.trim();
  if (configuredRoot) {
    return resolve(configuredRoot);
  }

  return join(MODULE_DIR, '../..');
}

/**
 * Configuration singleton
 */
export const config = loadConfig();
