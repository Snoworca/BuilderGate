/**
 * Constants for BuilderGate Server
 * Phase 1: Security Infrastructure
 */

// ============================================================================
// SSL/TLS Constants
// ============================================================================

export const SSL_DEFAULTS = {
  /** Certificate validity period in days */
  CERT_VALIDITY_DAYS: 365,
  /** Certificate expiry warning threshold in days */
  CERT_EXPIRY_WARNING_DAYS: 30,
  /** RSA key size */
  RSA_KEY_SIZE: 2048,
  /** Default certificate directory */
  CERT_DIRECTORY: 'certs',
  /** Default certificate filename */
  CERT_FILENAME: 'self-signed.crt',
  /** Default key filename */
  KEY_FILENAME: 'self-signed.key'
} as const;

export const TLS_CONFIG = {
  /** Minimum TLS version */
  MIN_VERSION: 'TLSv1.2' as const,
  /** Maximum TLS version */
  MAX_VERSION: 'TLSv1.3' as const
} as const;

/**
 * Secure cipher suites for TLS connections
 * Ordered by preference (strongest first)
 */
export const CIPHER_SUITES = [
  'ECDHE-RSA-AES256-GCM-SHA384',
  'ECDHE-RSA-AES128-GCM-SHA256',
  'ECDHE-RSA-CHACHA20-POLY1305',
  'DHE-RSA-AES256-GCM-SHA384',
  'DHE-RSA-AES128-GCM-SHA256'
] as const;

// ============================================================================
// Security Header Constants
// ============================================================================

export const SECURITY_HEADERS = {
  /** HSTS max-age in seconds (1 year) */
  HSTS_MAX_AGE: 31536000,
  /** Referrer policy */
  REFERRER_POLICY: 'strict-origin-when-cross-origin' as const
} as const;

// ============================================================================
// Authentication Constants (Phase 2)
// ============================================================================

export const AUTH_DEFAULTS = {
  /** REL-BGSTAB-037: default session duration in ms (7 days, renewed on every refresh) */
  SESSION_DURATION_MS: 604800000,
  /** The former 30-minute default; a config still holding it is read as the new default */
  LEGACY_SESSION_DURATION_MS: 1800000,
  /** Minimum session duration in ms (1 minute) */
  MIN_SESSION_DURATION_MS: 60000,
  /** Maximum session duration in ms (30 days) */
  MAX_SESSION_DURATION_MS: 2592000000,
  /** JWT algorithm */
  JWT_ALGORITHM: 'HS256' as const,
  /** Token type */
  TOKEN_TYPE: 'Bearer' as const
} as const;

// ============================================================================
// Two-Factor Authentication Constants (Phase 3)
// ============================================================================

export const TWO_FACTOR_DEFAULTS = {
  /** Default OTP length */
  OTP_LENGTH: 6,
  /** Default OTP expiry in ms (5 minutes) */
  OTP_EXPIRY_MS: 300000,
  /** Max OTP verification attempts */
  MAX_OTP_ATTEMPTS: 3,
  /** SMTP retry delays in ms */
  SMTP_RETRY_DELAYS: [1000, 2000, 4000] as const
} as const;

// ============================================================================
// Input Validation Constants (Phase 6)
// ============================================================================

export const VALIDATION_LIMITS = {
  /** Maximum input length for commands */
  MAX_COMMAND_LENGTH: 65536,
  /** Maximum session name length */
  MAX_SESSION_NAME_LENGTH: 100,
  /** Minimum terminal columns */
  MIN_COLS: 20,
  /** Maximum terminal columns */
  MAX_COLS: 500,
  /** Minimum terminal rows */
  MIN_ROWS: 5,
  /** Maximum terminal rows */
  MAX_ROWS: 200
} as const;

// ============================================================================
// Environment of a terminal
// ============================================================================

const BUILDERGATE_ENV_PREFIX = 'BUILDERGATE_';

/** Settings the user makes, for programs of this project that run in a terminal. */
const USER_BUILDERGATE_ENV_NAMES: readonly string[] = [
  'BUILDERGATE_PASSWORD',
  'BUILDERGATE_NO_BROWSER',
  'BUILDERGATE_INPUT_RELIABILITY_MODE',
  'BUILDERGATE_AGENT_CLAUDE_HOME',
  'BUILDERGATE_AGENT_CODEX_HOME',
  'BUILDERGATE_AGENT_HERMES_HOME',
  'BUILDERGATE_AGENT_OPENCODE_DATA',
  'BUILDERGATE_AGENT_WSL_HOME',
  'BUILDERGATE_E2E_AGENT_HOME',
  'BUILDERGATE_E2E_MCP_KEY',
  'BUILDERGATE_E2E_MCP_URL',
];

/**
 * Whether a variable of the server process stays out of terminals and git hooks: every BUILDERGATE_
 * name but the user's (the daemon's shutdown token, internal paths). What a terminal session needs
 * (its id, MCP connection, shell integration) is set for that session afterwards. Compared
 * upper-cased, as Windows does.
 * @req SEC-BGSTAB-011 AC-1
 * @req SEC-BGSTAB-011 AC-2
 */
export function isServerOnlyBuilderGateEnv(name: string): boolean {
  const upper = name.toUpperCase();
  return upper.startsWith(BUILDERGATE_ENV_PREFIX) && !USER_BUILDERGATE_ENV_NAMES.includes(upper);
}
