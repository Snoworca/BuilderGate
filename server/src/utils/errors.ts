/**
 * Error Definitions and Utilities
 * Phase 2: Authentication Core
 */

// ============================================================================
// Error Codes
// ============================================================================

export enum ErrorCode {
  // Authentication Errors (4xx)
  MISSING_TOKEN = 'MISSING_TOKEN',
  INVALID_TOKEN = 'INVALID_TOKEN',
  INVALID_SIGNATURE = 'INVALID_SIGNATURE',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  TOKEN_REVOKED = 'TOKEN_REVOKED',
  INVALID_PASSWORD = 'INVALID_PASSWORD',
  BOOTSTRAP_NOT_ALLOWED = 'BOOTSTRAP_NOT_ALLOWED',
  BOOTSTRAP_NOT_REQUIRED = 'BOOTSTRAP_NOT_REQUIRED',
  LOCAL_LOGIN_DISABLED = 'LOCAL_LOGIN_DISABLED',
  LOCAL_LOGIN_REFUSED = 'LOCAL_LOGIN_REFUSED',
  PASSKEY_UNSUPPORTED_HOST = 'PASSKEY_UNSUPPORTED_HOST',
  PASSKEY_VERIFICATION_FAILED = 'PASSKEY_VERIFICATION_FAILED',
  PASSKEY_NOT_FOUND = 'PASSKEY_NOT_FOUND',
  // FR-PASSKEY-002: passkey-only mode
  PASSWORD_LOGIN_DISABLED = 'PASSWORD_LOGIN_DISABLED',
  PASSKEY_REQUIRED = 'PASSKEY_REQUIRED',
  PASSKEY_LAST_REQUIRED = 'PASSKEY_LAST_REQUIRED',
  // FR-WG-001, FR-WG-002: remote access (embedded WireGuard)
  REMOTE_ACCESS_ENDPOINT_REQUIRED = 'REMOTE_ACCESS_ENDPOINT_REQUIRED',
  REMOTE_ACCESS_SUBNET_FULL = 'REMOTE_ACCESS_SUBNET_FULL',
  REMOTE_ACCESS_DEVICE_NOT_FOUND = 'REMOTE_ACCESS_DEVICE_NOT_FOUND',
  REMOTE_ACCESS_SIDECAR_UNAVAILABLE = 'REMOTE_ACCESS_SIDECAR_UNAVAILABLE',

  // 2FA Errors (Phase 3)
  TWO_FA_REQUIRED = 'TWO_FA_REQUIRED',
  INVALID_TEMP_TOKEN = 'INVALID_TEMP_TOKEN',
  INVALID_OTP = 'INVALID_OTP',
  OTP_EXPIRED = 'OTP_EXPIRED',
  OTP_MAX_ATTEMPTS = 'OTP_MAX_ATTEMPTS',
  SMTP_ERROR = 'SMTP_ERROR',

  // Rate Limiting Errors (Phase 5)
  RATE_LIMITED = 'RATE_LIMITED',
  ACCOUNT_LOCKED = 'ACCOUNT_LOCKED',
  IP_BLACKLISTED = 'IP_BLACKLISTED',

  // Validation Errors
  VALIDATION_ERROR = 'VALIDATION_ERROR',
  INVALID_INPUT = 'INVALID_INPUT',
  UNSUPPORTED_SETTING = 'UNSUPPORTED_SETTING',
  CURRENT_PASSWORD_REQUIRED = 'CURRENT_PASSWORD_REQUIRED',
  INVALID_CURRENT_PASSWORD = 'INVALID_CURRENT_PASSWORD',
  PASSWORD_CONFIRM_MISMATCH = 'PASSWORD_CONFIRM_MISMATCH',
  CURRENT_ORIGIN_BLOCKED = 'CURRENT_ORIGIN_BLOCKED',

  // Session Errors
  SESSION_NOT_FOUND = 'SESSION_NOT_FOUND',
  SESSION_UNAUTHORIZED = 'SESSION_UNAUTHORIZED',
  DUPLICATE_SESSION_NAME = 'DUPLICATE_SESSION_NAME',

  // File Manager Errors (Phase 4)
  PATH_TRAVERSAL = 'PATH_TRAVERSAL',
  // SEC-FOP-003 AC-4: a read outside the session folder while the setting is off.
  OUTSIDE_SESSION_FOLDER = 'OUTSIDE_SESSION_FOLDER',
  PATH_NOT_FOUND = 'PATH_NOT_FOUND',
  PATH_BLOCKED = 'PATH_BLOCKED',
  FILE_TOO_LARGE = 'FILE_TOO_LARGE',
  BINARY_FILE = 'BINARY_FILE',
  DIRECTORY_TOO_LARGE = 'DIRECTORY_TOO_LARGE',
  FILE_OPERATION_FAILED = 'FILE_OPERATION_FAILED',
  FILE_ALREADY_EXISTS = 'FILE_ALREADY_EXISTS',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  // FR-FEX-021: downloads
  NOT_A_FILE = 'NOT_A_FILE',
  DOWNLOAD_TOKEN_INVALID = 'DOWNLOAD_TOKEN_INVALID',
  // FR-FEX-023, FR-FEX-025: uploads and ZIP downloads
  INVALID_UPLOAD_PATH = 'INVALID_UPLOAD_PATH',
  UPLOAD_BUSY = 'UPLOAD_BUSY',
  ZIP_JOB_NOT_FOUND = 'ZIP_JOB_NOT_FOUND',
  // FR-FOP-007: archive extraction
  ARCHIVE_TOO_LARGE = 'ARCHIVE_TOO_LARGE',
  ARCHIVE_UNSUPPORTED = 'ARCHIVE_UNSUPPORTED',
  ARCHIVE_CORRUPT = 'ARCHIVE_CORRUPT',
  // SEC-MDE-002: HTML view
  HTML_VIEW_TOKEN_INVALID = 'HTML_VIEW_TOKEN_INVALID',
  UNSUPPORTED_MEDIA_TYPE = 'UNSUPPORTED_MEDIA_TYPE',
  PRECOUNT_BUSY = 'PRECOUNT_BUSY',

  // Server Errors
  INTERNAL_ERROR = 'INTERNAL_ERROR',
  ENCRYPTION_ERROR = 'ENCRYPTION_ERROR',
  DECRYPTION_ERROR = 'DECRYPTION_ERROR',
  CONFIG_ERROR = 'CONFIG_ERROR',
  CONFIG_APPLY_FAILED = 'CONFIG_APPLY_FAILED',
  CONFIG_PERSIST_FAILED = 'CONFIG_PERSIST_FAILED',

  // Workspace Errors (Step 7)
  WORKSPACE_NOT_FOUND = 'WORKSPACE_NOT_FOUND',
  TAB_NOT_FOUND = 'TAB_NOT_FOUND',
  SNAPSHOT_NOT_FOUND = 'SNAPSHOT_NOT_FOUND',
  LOOP_NOT_FOUND = 'LOOP_NOT_FOUND',
  LOOP_INVALID = 'LOOP_INVALID',
  SNAPSHOT_CHANGED = 'SNAPSHOT_CHANGED',
  TAB_LIMIT_EXCEEDED = 'TAB_LIMIT_EXCEEDED',
  LAST_WORKSPACE = 'LAST_WORKSPACE',
  INVALID_WORKSPACE_MOVE = 'INVALID_WORKSPACE_MOVE',
  SESSION_NOT_MOVABLE = 'SESSION_NOT_MOVABLE',
  INVALID_REORDER_PAYLOAD = 'INVALID_REORDER_PAYLOAD',
  INVALID_NAME = 'INVALID_NAME',

  // Codes for responses that used to carry only a string (FR-I18N-007)
  NAME_REQUIRED = 'NAME_REQUIRED',
  NAME_TOO_LONG = 'NAME_TOO_LONG',
  REQUEST_BODY_TOO_LARGE = 'REQUEST_BODY_TOO_LARGE'
}

// ============================================================================
// Error Messages
// ============================================================================

export const ErrorMessages: Record<ErrorCode, string> = {
  [ErrorCode.MISSING_TOKEN]: 'Authentication token is required',
  [ErrorCode.INVALID_TOKEN]: 'Invalid authentication token',
  [ErrorCode.INVALID_SIGNATURE]: 'Token signature is invalid',
  [ErrorCode.TOKEN_EXPIRED]: 'Authentication token has expired',
  [ErrorCode.TOKEN_REVOKED]: 'Authentication token has been revoked',
  [ErrorCode.INVALID_PASSWORD]: 'Invalid password',
  [ErrorCode.BOOTSTRAP_NOT_ALLOWED]: 'Initial password bootstrap is not allowed from this address',
  [ErrorCode.BOOTSTRAP_NOT_REQUIRED]: 'Initial password bootstrap is no longer required',
  [ErrorCode.LOCAL_LOGIN_DISABLED]: 'Login without a password from this computer is turned off',
  [ErrorCode.LOCAL_LOGIN_REFUSED]: 'This request does not come from this computer',
  [ErrorCode.PASSKEY_UNSUPPORTED_HOST]: 'Passkeys need a domain name; they cannot be used when connecting by IP address',
  [ErrorCode.PASSKEY_VERIFICATION_FAILED]: 'The passkey could not be verified',
  [ErrorCode.PASSKEY_NOT_FOUND]: 'Passkey not found',
  [ErrorCode.PASSWORD_LOGIN_DISABLED]: 'Password login is turned off; sign in with a passkey',
  [ErrorCode.PASSKEY_REQUIRED]: 'Register a passkey before allowing passkey login only',
  [ErrorCode.PASSKEY_LAST_REQUIRED]: 'The last passkey cannot be removed while only passkey login is allowed',
  [ErrorCode.REMOTE_ACCESS_ENDPOINT_REQUIRED]: 'Set the external address (public IP or domain) before adding a device',
  [ErrorCode.REMOTE_ACCESS_SUBNET_FULL]: 'No free tunnel address is left; remove a device first',
  [ErrorCode.REMOTE_ACCESS_DEVICE_NOT_FOUND]: 'Device not found',
  [ErrorCode.REMOTE_ACCESS_SIDECAR_UNAVAILABLE]: 'The WireGuard sidecar (bg-wg) is not installed',

  [ErrorCode.TWO_FA_REQUIRED]: 'Two-factor authentication is required',
  [ErrorCode.INVALID_TEMP_TOKEN]: 'Invalid or expired temporary token',
  [ErrorCode.INVALID_OTP]: 'Invalid verification code',
  [ErrorCode.OTP_EXPIRED]: 'Verification code has expired',
  [ErrorCode.OTP_MAX_ATTEMPTS]: 'Maximum verification attempts exceeded',
  [ErrorCode.SMTP_ERROR]: 'Failed to send verification email',

  [ErrorCode.RATE_LIMITED]: 'Too many requests, please try again later',
  [ErrorCode.ACCOUNT_LOCKED]: 'Account is temporarily locked',
  [ErrorCode.IP_BLACKLISTED]: 'Access denied',

  [ErrorCode.VALIDATION_ERROR]: 'Validation failed',
  [ErrorCode.INVALID_INPUT]: 'Invalid input provided',
  [ErrorCode.UNSUPPORTED_SETTING]: 'Unsupported setting',
  [ErrorCode.CURRENT_PASSWORD_REQUIRED]: 'Current password is required',
  [ErrorCode.INVALID_CURRENT_PASSWORD]: 'Current password is invalid',
  [ErrorCode.PASSWORD_CONFIRM_MISMATCH]: 'New password confirmation does not match',
  [ErrorCode.CURRENT_ORIGIN_BLOCKED]: 'Current origin would be blocked by this CORS change',

  [ErrorCode.SESSION_NOT_FOUND]: 'Session not found',
  [ErrorCode.SESSION_UNAUTHORIZED]: 'Not authorized to access this session',
  [ErrorCode.DUPLICATE_SESSION_NAME]: 'Session name already exists',

  [ErrorCode.PATH_TRAVERSAL]: 'Path traversal detected',
  [ErrorCode.OUTSIDE_SESSION_FOLDER]: 'This file is outside the session folder. Turn on "Open files outside the session folder" in Settings to view it.',
  [ErrorCode.PATH_NOT_FOUND]: 'Path not found',
  [ErrorCode.PATH_BLOCKED]: 'Access to this path is blocked',
  [ErrorCode.FILE_TOO_LARGE]: 'File is too large',
  [ErrorCode.BINARY_FILE]: 'Binary files are not supported',
  [ErrorCode.DIRECTORY_TOO_LARGE]: 'Directory has too many entries',
  [ErrorCode.FILE_OPERATION_FAILED]: 'File operation failed',
  [ErrorCode.FILE_ALREADY_EXISTS]: 'File already exists',
  [ErrorCode.PERMISSION_DENIED]: 'Permission denied',
  [ErrorCode.NOT_A_FILE]: 'The path is not a regular file',
  [ErrorCode.DOWNLOAD_TOKEN_INVALID]: 'The download link is invalid, used or expired',
  [ErrorCode.INVALID_UPLOAD_PATH]: 'The upload path is not a valid relative path',
  [ErrorCode.UPLOAD_BUSY]: 'Too many uploads are running for this session',
  [ErrorCode.ZIP_JOB_NOT_FOUND]: 'No such ZIP download job',
  [ErrorCode.ARCHIVE_TOO_LARGE]: 'The archive is larger than the extraction limits',
  [ErrorCode.ARCHIVE_UNSUPPORTED]: 'The archive cannot be extracted',
  [ErrorCode.ARCHIVE_CORRUPT]: 'The archive is damaged',
  [ErrorCode.HTML_VIEW_TOKEN_INVALID]: 'The page link is invalid or expired',
  [ErrorCode.UNSUPPORTED_MEDIA_TYPE]: 'The request body type is not accepted here',
  [ErrorCode.PRECOUNT_BUSY]: 'Too many archive pre-counts are running for this session',

  [ErrorCode.INTERNAL_ERROR]: 'Internal server error',
  [ErrorCode.ENCRYPTION_ERROR]: 'Encryption failed',
  [ErrorCode.DECRYPTION_ERROR]: 'Decryption failed',
  [ErrorCode.CONFIG_ERROR]: 'Configuration error',
  [ErrorCode.CONFIG_APPLY_FAILED]: 'Failed to apply runtime settings',
  [ErrorCode.CONFIG_PERSIST_FAILED]: 'Failed to persist configuration',

  [ErrorCode.WORKSPACE_NOT_FOUND]: 'Workspace not found',
  [ErrorCode.TAB_NOT_FOUND]: 'Tab not found',
  [ErrorCode.SNAPSHOT_NOT_FOUND]: 'Saved session not found',
  [ErrorCode.LOOP_NOT_FOUND]: 'Loop not found',
  [ErrorCode.LOOP_INVALID]: 'Invalid loop',
  [ErrorCode.SNAPSHOT_CHANGED]: 'The saved session changed since it was shown',
  [ErrorCode.TAB_LIMIT_EXCEEDED]: 'Maximum tabs per workspace exceeded',
  [ErrorCode.LAST_WORKSPACE]: 'Cannot delete the last workspace',
  [ErrorCode.INVALID_WORKSPACE_MOVE]: 'Invalid workspace move',
  [ErrorCode.SESSION_NOT_MOVABLE]: 'Session cannot be moved',
  [ErrorCode.INVALID_REORDER_PAYLOAD]: 'Invalid reorder payload',
  [ErrorCode.INVALID_NAME]: 'Invalid name',
  [ErrorCode.NAME_REQUIRED]: 'Name cannot be empty',
  [ErrorCode.NAME_TOO_LONG]: 'Name too long (max 50 characters)',
  [ErrorCode.REQUEST_BODY_TOO_LARGE]: 'Request body too large'
};

// ============================================================================
// HTTP Status Codes
// ============================================================================

export const ErrorStatusCodes: Record<ErrorCode, number> = {
  [ErrorCode.MISSING_TOKEN]: 401,
  [ErrorCode.INVALID_TOKEN]: 401,
  [ErrorCode.INVALID_SIGNATURE]: 401,
  [ErrorCode.TOKEN_EXPIRED]: 401,
  [ErrorCode.TOKEN_REVOKED]: 401,
  [ErrorCode.INVALID_PASSWORD]: 401,
  [ErrorCode.BOOTSTRAP_NOT_ALLOWED]: 403,
  [ErrorCode.BOOTSTRAP_NOT_REQUIRED]: 409,
  [ErrorCode.LOCAL_LOGIN_DISABLED]: 403,
  [ErrorCode.LOCAL_LOGIN_REFUSED]: 403,
  [ErrorCode.PASSKEY_UNSUPPORTED_HOST]: 400,
  [ErrorCode.PASSKEY_VERIFICATION_FAILED]: 401,
  [ErrorCode.PASSKEY_NOT_FOUND]: 404,
  [ErrorCode.PASSWORD_LOGIN_DISABLED]: 403,
  [ErrorCode.PASSKEY_REQUIRED]: 409,
  [ErrorCode.PASSKEY_LAST_REQUIRED]: 409,
  [ErrorCode.REMOTE_ACCESS_ENDPOINT_REQUIRED]: 400,
  [ErrorCode.REMOTE_ACCESS_SUBNET_FULL]: 409,
  [ErrorCode.REMOTE_ACCESS_DEVICE_NOT_FOUND]: 404,
  [ErrorCode.REMOTE_ACCESS_SIDECAR_UNAVAILABLE]: 503,

  [ErrorCode.TWO_FA_REQUIRED]: 202,
  [ErrorCode.INVALID_TEMP_TOKEN]: 401,
  [ErrorCode.INVALID_OTP]: 401,
  [ErrorCode.OTP_EXPIRED]: 401,
  [ErrorCode.OTP_MAX_ATTEMPTS]: 429,
  [ErrorCode.SMTP_ERROR]: 503,

  [ErrorCode.RATE_LIMITED]: 429,
  [ErrorCode.ACCOUNT_LOCKED]: 423,
  [ErrorCode.IP_BLACKLISTED]: 403,

  [ErrorCode.VALIDATION_ERROR]: 400,
  [ErrorCode.INVALID_INPUT]: 400,
  [ErrorCode.UNSUPPORTED_SETTING]: 400,
  [ErrorCode.CURRENT_PASSWORD_REQUIRED]: 400,
  [ErrorCode.INVALID_CURRENT_PASSWORD]: 400,
  [ErrorCode.PASSWORD_CONFIRM_MISMATCH]: 400,
  [ErrorCode.CURRENT_ORIGIN_BLOCKED]: 409,

  [ErrorCode.SESSION_NOT_FOUND]: 404,
  [ErrorCode.SESSION_UNAUTHORIZED]: 403,
  [ErrorCode.DUPLICATE_SESSION_NAME]: 409,

  [ErrorCode.PATH_TRAVERSAL]: 403,
  [ErrorCode.OUTSIDE_SESSION_FOLDER]: 403,
  [ErrorCode.PATH_NOT_FOUND]: 404,
  [ErrorCode.PATH_BLOCKED]: 403,
  [ErrorCode.FILE_TOO_LARGE]: 413,
  [ErrorCode.BINARY_FILE]: 415,
  [ErrorCode.DIRECTORY_TOO_LARGE]: 413,
  [ErrorCode.FILE_OPERATION_FAILED]: 500,
  [ErrorCode.FILE_ALREADY_EXISTS]: 409,
  [ErrorCode.PERMISSION_DENIED]: 403,
  [ErrorCode.NOT_A_FILE]: 400,
  [ErrorCode.DOWNLOAD_TOKEN_INVALID]: 404,
  [ErrorCode.INVALID_UPLOAD_PATH]: 400,
  [ErrorCode.UPLOAD_BUSY]: 429,
  [ErrorCode.ZIP_JOB_NOT_FOUND]: 404,
  [ErrorCode.ARCHIVE_TOO_LARGE]: 413,
  [ErrorCode.ARCHIVE_UNSUPPORTED]: 415,
  [ErrorCode.ARCHIVE_CORRUPT]: 422,
  [ErrorCode.HTML_VIEW_TOKEN_INVALID]: 404,
  [ErrorCode.UNSUPPORTED_MEDIA_TYPE]: 415,
  [ErrorCode.PRECOUNT_BUSY]: 429,

  [ErrorCode.INTERNAL_ERROR]: 500,
  [ErrorCode.ENCRYPTION_ERROR]: 500,
  [ErrorCode.DECRYPTION_ERROR]: 500,
  [ErrorCode.CONFIG_ERROR]: 500,
  [ErrorCode.CONFIG_APPLY_FAILED]: 422,
  [ErrorCode.CONFIG_PERSIST_FAILED]: 500,

  [ErrorCode.WORKSPACE_NOT_FOUND]: 404,
  [ErrorCode.TAB_NOT_FOUND]: 404,
  [ErrorCode.SNAPSHOT_NOT_FOUND]: 404,
  [ErrorCode.LOOP_NOT_FOUND]: 404,
  [ErrorCode.LOOP_INVALID]: 400,
  [ErrorCode.SNAPSHOT_CHANGED]: 409,
  [ErrorCode.TAB_LIMIT_EXCEEDED]: 409,
  [ErrorCode.LAST_WORKSPACE]: 409,
  [ErrorCode.INVALID_WORKSPACE_MOVE]: 400,
  [ErrorCode.SESSION_NOT_MOVABLE]: 409,
  [ErrorCode.INVALID_REORDER_PAYLOAD]: 400,
  [ErrorCode.INVALID_NAME]: 400,
  [ErrorCode.NAME_REQUIRED]: 400,
  [ErrorCode.NAME_TOO_LONG]: 400,
  [ErrorCode.REQUEST_BODY_TOO_LARGE]: 413
};

// ============================================================================
// AppError Class
// ============================================================================

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly statusCode: number;
  public readonly details?: Record<string, unknown>;
  public readonly timestamp: string;

  constructor(
    code: ErrorCode,
    message?: string,
    details?: Record<string, unknown>
  ) {
    super(message || ErrorMessages[code]);
    this.code = code;
    this.statusCode = ErrorStatusCodes[code];
    this.details = details;
    this.timestamp = new Date().toISOString();

    // Ensure proper prototype chain
    Object.setPrototypeOf(this, AppError.prototype);
    Error.captureStackTrace(this, this.constructor);
  }

  toJSON() {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details && { details: this.details }),
        timestamp: this.timestamp
      }
    };
  }
}

// ============================================================================
// Error Response Helper
// ============================================================================

export interface ErrorResponse {
  error: {
    code: ErrorCode;
    message: string;
    details?: Record<string, unknown>;
    timestamp: string;
  };
}

export function createErrorResponse(
  code: ErrorCode,
  message?: string,
  details?: Record<string, unknown>
): ErrorResponse {
  return {
    error: {
      code,
      message: message || ErrorMessages[code],
      ...(details && { details }),
      timestamp: new Date().toISOString()
    }
  };
}
