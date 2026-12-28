/**
 * Authentication Types
 * Phase 2: Authentication Core
 * Phase 3: Two-Factor Authentication
 */

// ============================================================================
// JWT Types
// ============================================================================

export interface JWTPayload {
  /** Subject (user identifier) */
  sub: string;
  /** Issued at (Unix timestamp) */
  iat: number;
  /** Expiration time (Unix timestamp) */
  exp: number;
  /** JWT ID (unique identifier for token) */
  jti: string;
  /** SEC-BGSTAB-008: the login this token belongs to, kept across refreshes. Absent before 0.18: its own jti. */
  sid?: string;
  /** The password generation the token was issued in. Absent before 0.18: 0. */
  gen?: number;
  /** When the login was made (Unix timestamp), kept across refreshes. Absent before 0.18: iat. */
  loginAt?: number;
}

export interface TokenBlacklistEntry {
  /** JWT ID */
  jti: string;
  /** Expiration timestamp for cleanup */
  expiresAt: number;
}

// ============================================================================
// Login Types
// ============================================================================

export interface LoginRequest {
  password: string;
}

export interface LoginResponse {
  success: boolean;
  /** JWT token (only on success without 2FA) */
  token?: string;
  /** Token expiry in milliseconds */
  expiresIn?: number;
  /** Whether 2FA is required (Phase 3) */
  requires2FA?: boolean;
  /** Temporary token for 2FA flow (Phase 3) */
  tempToken?: string;
  /** Next 2FA stage */
  nextStage?: TwoFAStage;
  /** Error message */
  message?: string;
}

export type BootstrapAllowPolicy = 'localhost' | 'allowlist' | 'denied' | 'configured';

export interface BootstrapStatusResponse {
  setupRequired: boolean;
  requesterAllowed: boolean;
  allowPolicy: BootstrapAllowPolicy;
}

export interface BootstrapPasswordRequest {
  password: string;
  confirmPassword: string;
}

export interface BootstrapPasswordResponse {
  success: boolean;
  token: string;
  expiresIn: number;
}

export interface LogoutResponse {
  success: boolean;
  message: string;
}

// ============================================================================
// Auth Middleware Types
// ============================================================================

export interface AuthenticatedRequest {
  /** JWT payload attached by auth middleware */
  user?: JWTPayload;
}

// ============================================================================
// Heartbeat Types (Phase 4)
// ============================================================================

export interface HeartbeatRequest {
  /** Current token for refresh */
  token?: string;
}

export interface HeartbeatResponse {
  success: boolean;
  /** New token (if refreshed) */
  token?: string;
  expiresIn?: number;
}

// ============================================================================
// Two-Factor Authentication Types (Phase 3)
// ============================================================================

export type TwoFAStage = 'totp';

export interface OTPData {
  /** 6-digit OTP code */
  otp: string;
  /** Expiration timestamp (Unix ms) */
  expiresAt: number;
  /** Number of verification attempts */
  attempts: number;
  /** Current 2FA stage */
  stage: TwoFAStage;
}

export interface PendingAuth {
  /** Temporary token (UUID v4) */
  tempToken: string;
}

export interface VerifyRequest {
  /** Temporary token from login response */
  tempToken: string;
  /** OTP code from email or authenticator */
  otpCode: string;
  /** Current 2FA stage */
  stage?: TwoFAStage;
}

export interface VerifyResponse {
  success: boolean;
  /** JWT token (on success) */
  token?: string;
  /** Token expiry in milliseconds */
  expiresIn?: number;
  /** Next 2FA stage (COMBO-4 intermediate) */
  nextStage?: TwoFAStage;
  /** New tempToken for next stage (COMBO-4 intermediate) */
  tempToken?: string;
  /** Error message */
  message?: string;
}

export interface OTPVerifyResult {
  success: boolean;
  /** Error code if failed */
  errorCode?: string;
  /** Remaining attempts (on failure) */
  attemptsRemaining?: number;
}
