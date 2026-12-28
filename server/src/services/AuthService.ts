/**
 * Authentication Service
 * Phase 2: Authentication Core
 *
 * Handles password validation, JWT token management, and token blacklisting
 */

import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import type { AuthConfig } from '../types/config.types.js';

const DEFAULT_REFRESH_GRACE_SECONDS = 180;
import type { JWTPayload, TokenBlacklistEntry } from '../types/auth.types.js';
import { CryptoService } from './CryptoService.js';
import { AppError, ErrorCode } from '../utils/errors.js';
import { AUTH_DEFAULTS } from '../utils/constants.js';
import { isMarkOf, markPassword, readAuthState, writeAuthState, type AuthState } from './authStateFile.js';
import { DeviceCookie } from './deviceCookie.js';

// ============================================================================
// Constants
// ============================================================================

const BLACKLIST_CLEANUP_INTERVAL = 5 * 60 * 1000; // 5 minutes
/** SEC-BGSTAB-008 AC-5: how long one login can be carried on by refreshing. */
const MAX_LOGIN_SECONDS = 30 * 24 * 60 * 60;

/** What the claims say about the login a token belongs to. */
export type LoginClaims = Pick<JWTPayload, 'jti' | 'sid' | 'gen'>;

export interface IssuedToken {
  token: string;
  payload: JWTPayload;
  /** The life of this token in ms, shorter than the configured one near the end of the login. */
  expiresIn: number;
}

/** The screen that changed the password: its connection goes on under the login that replaces its old one. */
export interface KeptScreen {
  clientId: string;
  from: LoginClaims;
  to: LoginClaims;
}

export function loginIdOf(claims: LoginClaims): string {
  return claims.sid ?? claims.jti;
}

export class AuthService {
  private jwtSecret: string;
  private tokenBlacklist: Map<string, number> = new Map();
  private config: AuthConfig;
  private readonly now: () => number;
  // REL-BGSTAB-045: jti -> the time (ms) from which a refreshed token is refused.
  private readonly revokedFrom = new Map<string, number>();
  // SEC-BGSTAB-008: login id -> the time (s) after which none of its tokens can be valid.
  private readonly endedLogins = new Map<string, number>();
  // SEC-BGSTAB-008 AC-8: login id -> the expiry (s) of the last of its tokens issued or seen here.
  private readonly loginExpiry = new Map<string, number>();
  private generation = 0;
  private totpSteps: AuthState['totpSteps'];
  private passwordMark: AuthState['password'];
  private readonly deviceCookies: DeviceCookie;
  private readonly statePath: string | undefined;
  private readonly loginsEndedListeners: Array<(kept?: KeptScreen) => void> = [];
  private readonly passwordChangedListeners: Array<() => void> = [];
  private cryptoService: CryptoService;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private decryptedPassword: string | null = null;

  /** Without a statePath revocations last until the process ends. */
  constructor(config: AuthConfig, cryptoService: CryptoService, options: { now?: () => number; statePath?: string } = {}) {
    this.config = config;
    this.now = options.now ?? (() => Date.now());
    this.cryptoService = cryptoService;
    this.statePath = options.statePath;
    this.loadState();

    // Initialize JWT secret
    this.jwtSecret = this.initializeJwtSecret();
    this.deviceCookies = new DeviceCookie(this.jwtSecret);

    // Decrypt and cache password for validation
    this.initializePassword();
    this.endLoginsOfAnotherPassword();

    // Start blacklist cleanup
    this.startBlacklistCleanup();

    console.log('[Auth] AuthService initialized');
  }

  /**
   * Initialize JWT secret from config or generate new one
   */
  private initializeJwtSecret(): string {
    if (this.config.jwtSecret) {
      // Decrypt if encrypted
      if (this.cryptoService.isEncrypted(this.config.jwtSecret)) {
        return this.cryptoService.decrypt(this.config.jwtSecret);
      }
      return this.config.jwtSecret;
    }

    // Generate new secret
    const secret = this.cryptoService.generateSecureRandomString(32);
    console.log('[Auth] Generated new JWT secret');
    return secret;
  }

  /**
   * Initialize password from config
   */
  private initializePassword(): void {
    this.decryptedPassword = null;

    if (!this.config.password) {
      console.warn('[Auth] No password configured - authentication will fail');
      return;
    }

    // Decrypt if encrypted
    if (this.cryptoService.isEncrypted(this.config.password)) {
      this.decryptedPassword = this.cryptoService.decrypt(this.config.password);
    } else {
      this.decryptedPassword = this.config.password;
    }
  }

  /**
   * The password may have changed while the server was down, in the config file or by --reset-password.
   * An installation that remembers none yet keeps its logins.
   * @req SEC-BGSTAB-008 AC-10
   */
  private endLoginsOfAnotherPassword(): void {
    if (!this.statePath) return;
    if (this.passwordMark) {
      if (isMarkOf(this.passwordMark, this.decryptedPassword ?? '')) return;
      this.generation += 1;
      console.log('[Auth] The password is not the one of the last start, so every login has to be made again');
    }
    this.rememberPassword();
    this.saveState();
  }

  private rememberPassword(): void {
    if (this.statePath) this.passwordMark = markPassword(this.decryptedPassword ?? '');
  }

  /**
   * Validate a password against the configured password
   * @param input - Password to validate
   * @returns True if password matches
   */
  validatePassword(input: string): boolean {
    if (!this.decryptedPassword) {
      console.error('[Auth] No password configured');
      return false;
    }

    // Use timing-safe comparison
    const isValid = this.cryptoService.timingSafeEqual(input, this.decryptedPassword);

    return isValid;
  }

  hasConfiguredPassword(): boolean {
    return Boolean(this.decryptedPassword);
  }

  /**
   * Issue a new JWT token for a new login
   * @returns JWT token string and payload
   */
  issueToken(): IssuedToken {
    return this.signToken(uuidv4(), Math.floor(this.now() / 1000));
  }

  private signToken(loginId: string, loginAt: number): IssuedToken {
    const now = Math.floor(this.now() / 1000);
    const durationMs = this.config.durationMs || AUTH_DEFAULTS.SESSION_DURATION_MS;
    const durationSec = Math.floor(durationMs / 1000);

    const payload: JWTPayload = {
      sub: 'admin',
      iat: now,
      // @req SEC-BGSTAB-008 AC-5
      exp: Math.min(now + durationSec, loginAt + MAX_LOGIN_SECONDS),
      jti: uuidv4(),
      sid: loginId,
      gen: this.generation,
      loginAt,
    };
    this.noteExpiry(payload);

    const token = jwt.sign(payload, this.jwtSecret, {
      algorithm: AUTH_DEFAULTS.JWT_ALGORITHM as jwt.Algorithm
    });

    console.log(`[Auth] Token issued: jti=${payload.jti}`);

    return { token, payload, expiresIn: (payload.exp - now) * 1000 };
  }

  /**
   * Verify a JWT token
   * @param token - JWT token string
   * @returns JWT payload if valid, null otherwise
   */
  verifyToken(token: string): { valid: true; payload: JWTPayload } | { valid: false; error: ErrorCode } {
    try {
      // Verify and decode token
      const payload = jwt.verify(token, this.jwtSecret, {
        algorithms: [AUTH_DEFAULTS.JWT_ALGORITHM as jwt.Algorithm],
        clockTimestamp: Math.floor(this.now() / 1000),
      }) as JWTPayload;

      // Check if token is revoked
      // @req SEC-BGSTAB-008 AC-1 AC-2
      if (this.isTokenRevoked(payload.jti) || this.isLoginRevoked(payload)) {
        return { valid: false, error: ErrorCode.TOKEN_REVOKED };
      }
      this.noteExpiry(payload);

      return { valid: true, payload };
    } catch (error) {
      if (error instanceof jwt.TokenExpiredError) {
        return { valid: false, error: ErrorCode.TOKEN_EXPIRED };
      }
      if (error instanceof jwt.JsonWebTokenError) {
        if (error.message.includes('signature')) {
          return { valid: false, error: ErrorCode.INVALID_SIGNATURE };
        }
        return { valid: false, error: ErrorCode.INVALID_TOKEN };
      }
      return { valid: false, error: ErrorCode.INVALID_TOKEN };
    }
  }

  /**
   * Refresh a token (issue new token, revoke old one)
   * @param oldToken - Current valid token
   * @returns New token and payload
   */
  refreshToken(oldToken: string): IssuedToken | null {
    const result = this.verifyToken(oldToken);
    if (!result.valid) {
      return null;
    }

    // Revoke old token for the rest of its own life (REL-BGSTAB-037 AC-2); the 24 h default
    // would let a rotated 7-day token become valid again. REL-BGSTAB-045: only after a grace
    // period, so that requests sent around the refresh are not refused and log the user out.
    // A second refresh of the same old token keeps the first deadline.
    const graceMs = Math.max(0, this.config.refreshGraceSeconds ?? DEFAULT_REFRESH_GRACE_SECONDS) * 1000;
    const jti = result.payload.jti;
    const deadline = this.revokedFrom.get(jti) ?? this.now() + graceMs;
    this.revokeToken(jti, result.payload.exp);
    this.revokedFrom.set(jti, deadline);
    this.saveState();

    // Issue new token
    return this.signToken(loginIdOf(result.payload), result.payload.loginAt ?? result.payload.iat);
  }

  /**
   * Whether the login of these claims still stands: neither logged out, nor older than the password, nor
   * past its last token. A refreshed token keeps its login, so a connection opened with it stays (AC-4).
   * @req SEC-BGSTAB-008 AC-4 AC-6 AC-8
   */
  isLoginActive(claims: LoginClaims): boolean {
    const expiresAt = this.loginExpiry.get(loginIdOf(claims)) ?? 0; // every token that got in was noted
    return !this.isLoginRevoked(claims) && this.now() < expiresAt * 1000;
  }

  private isLoginRevoked(claims: LoginClaims): boolean {
    return (claims.gen ?? 0) !== this.generation || this.endedLogins.has(loginIdOf(claims));
  }

  private noteExpiry(payload: JWTPayload): void {
    const loginId = loginIdOf(payload);
    this.loginExpiry.set(loginId, Math.max(payload.exp, this.loginExpiry.get(loginId) ?? 0));
  }

  /** A connection sends no token after it opened, so the end of its login has to be announced. @req SEC-BGSTAB-008 AC-8 */
  private endExpiredLogins(): void {
    const expired = [...this.loginExpiry].filter(([, expiresAt]) => expiresAt * 1000 <= this.now());
    if (expired.length === 0) return;
    this.notifyLoginsEnded();
    for (const [loginId] of expired) this.loginExpiry.delete(loginId);
  }

  /**
   * Logout: refuses every token of this login, also those another device refreshed for itself.
   * @req SEC-BGSTAB-008 AC-2
   */
  endLogin(payload: JWTPayload): void {
    const lastExpiry = Math.max(payload.exp, (payload.loginAt ?? payload.iat) + MAX_LOGIN_SECONDS);
    this.endedLogins.set(loginIdOf(payload), lastExpiry);
    this.saveState();
    this.notifyLoginsEnded();
  }

  /**
   * Password change: refuses every token issued so far and starts one new login for whoever changed it.
   * @req SEC-BGSTAB-008 AC-1
   */
  replaceAllLogins(screen?: { clientId: string; login: LoginClaims }): IssuedToken {
    this.generation += 1;
    this.rememberPassword(); // @req SEC-BGSTAB-008 AC-10
    this.saveState();
    const issued = this.issueToken();
    this.notifyLoginsEnded(screen && { clientId: screen.clientId, from: screen.login, to: issued.payload });
    for (const listener of this.passwordChangedListeners) listener();
    return issued;
  }

  /** Another number after every password change. @req SEC-BGSTAB-008 AC-11 */
  get passwordGeneration(): number {
    return this.generation;
  }

  /** Called after a password change, for links that work without a login token. @req SEC-BGSTAB-008 AC-7 */
  onPasswordChanged(listener: () => void): void {
    this.passwordChangedListeners.push(listener);
  }

  /** The device the Cookie header names, or null. It says nothing about being logged in. @req SEC-BGSTAB-004 AC-9 AC-13 */
  knownDevice(cookieHeader: string | undefined): string | null {
    return this.deviceCookies.read(cookieHeader, this.generation, this.now());
  }

  /**
   * The Set-Cookie value for a finished login. A known device keeps its id and a new one takes the id of
   * the login, so one login never makes two devices.
   * @req SEC-BGSTAB-004 AC-9 AC-11
   */
  deviceCookie(login: LoginClaims, cookieHeader?: string): string {
    return this.deviceCookies.create(this.knownDevice(cookieHeader) ?? loginIdOf(login), this.generation, this.now());
  }

  /** The time steps of the last TOTP codes that passed for this secret. @req SEC-BGSTAB-006 AC-4 AC-5 */
  usedTotpSteps(secretId: string): readonly number[] {
    return this.totpSteps?.secretId === secretId ? this.totpSteps.steps : [];
  }

  rememberTotpSteps(secretId: string, steps: readonly number[]): void {
    this.totpSteps = { secretId, steps: [...steps] };
    this.saveState();
  }

  /** Called whenever logins ended, with the screen that goes on under a new login, if there is one. */
  onLoginsEnded(listener: (kept?: KeptScreen) => void): void {
    this.loginsEndedListeners.push(listener);
  }

  private notifyLoginsEnded(kept?: KeptScreen): void {
    for (const listener of this.loginsEndedListeners) listener(kept);
  }

  private loadState(): void {
    if (!this.statePath) return;
    const state = readAuthState(this.statePath, Math.floor(this.now() / 1000));
    this.generation = state.generation;
    this.totpSteps = state.totpSteps;
    this.passwordMark = state.password;
    for (const [loginId, expiresAt] of Object.entries(state.endedLogins)) this.endedLogins.set(loginId, expiresAt);
    for (const [jti, { expiresAt, from }] of Object.entries(state.revokedTokens)) {
      this.tokenBlacklist.set(jti, expiresAt);
      if (from !== undefined) this.revokedFrom.set(jti, from);
    }
  }

  private saveState(): void {
    if (!this.statePath) return;
    this.cleanupBlacklist();
    writeAuthState(this.statePath, {
      version: 1,
      generation: this.generation,
      endedLogins: Object.fromEntries(this.endedLogins),
      revokedTokens: Object.fromEntries([...this.tokenBlacklist].map(([jti, expiresAt]) => {
        const from = this.revokedFrom.get(jti);
        return [jti, from === undefined ? { expiresAt } : { expiresAt, from }];
      })),
      ...(this.totpSteps ? { totpSteps: this.totpSteps } : {}),
      ...(this.passwordMark ? { password: this.passwordMark } : {}),
    });
  }

  /**
   * Revoke a token by adding its jti to the blacklist
   * @param jti - JWT ID to revoke
   * @param expiresAt - Optional expiration timestamp (defaults to token's exp)
   */
  revokeToken(jti: string, expiresAt?: number): void {
    const expiry = expiresAt || (Math.floor(Date.now() / 1000) + 86400); // Default 24h
    this.tokenBlacklist.set(jti, expiry);
    this.revokedFrom.delete(jti);
    console.log(`[Auth] Token revoked: jti=${jti}`);
  }

  /**
   * Check if a token is revoked
   * @param jti - JWT ID to check
   * @returns True if token is revoked
   */
  isTokenRevoked(jti: string): boolean {
    if (!this.tokenBlacklist.has(jti)) return false;
    const from = this.revokedFrom.get(jti);
    return from === undefined || this.now() >= from;
  }

  /**
   * Start periodic blacklist cleanup
   */
  private startBlacklistCleanup(): void {
    this.cleanupInterval = setInterval(() => {
      this.cleanupBlacklist();
      this.endExpiredLogins();
    }, BLACKLIST_CLEANUP_INTERVAL);

    // Don't keep the process alive just for cleanup
    this.cleanupInterval.unref();
  }

  /**
   * Clean up expired entries from the blacklist
   */
  private cleanupBlacklist(): void {
    const now = Math.floor(this.now() / 1000);
    let cleaned = 0;

    for (const [loginId, expiresAt] of this.endedLogins) {
      if (expiresAt < now) this.endedLogins.delete(loginId);
    }

    for (const [jti, expiresAt] of this.tokenBlacklist.entries()) {
      if (expiresAt < now) {
        this.tokenBlacklist.delete(jti);
        this.revokedFrom.delete(jti);
        cleaned++;
      }
    }

    if (cleaned > 0) {
      console.log(`[Auth] Cleaned ${cleaned} expired blacklist entries`);
    }
  }

  /**
   * Get session duration from config
   * @returns Duration in milliseconds
   */
  getSessionDuration(): number {
    return this.config.durationMs || AUTH_DEFAULTS.SESSION_DURATION_MS;
  }

  /**
   * Update the runtime-editable auth settings without rotating immutable secrets.
   */
  updateRuntimeConfig(next: Partial<Pick<AuthConfig, 'password' | 'durationMs' | 'refreshGraceSeconds'>>): void {
    if (next.durationMs !== undefined) {
      this.config.durationMs = next.durationMs;
    }
    if (next.refreshGraceSeconds !== undefined) {
      this.config.refreshGraceSeconds = next.refreshGraceSeconds;
    }

    if (next.password !== undefined) {
      this.config.password = next.password;
      this.initializePassword();
    }
  }

  /**
   * Check if 2FA is enabled
   * This is a placeholder for Phase 3
   */
  is2FAEnabled(): boolean {
    // Will be implemented in Phase 3
    return false;
  }

  /**
   * Whether password-only auth is allowed from localhost (skips 2FA).
   */
  getLocalhostPasswordOnly(): boolean {
    return this.config.localhostPasswordOnly ?? false;
  }

  /**
   * Get the encrypted JWT secret for storage
   * @returns Encrypted JWT secret
   */
  getEncryptedJwtSecret(): string {
    return this.cryptoService.encrypt(this.jwtSecret);
  }

  /**
   * Stop the cleanup interval (for graceful shutdown)
   */
  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
    // Clear sensitive data
    this.decryptedPassword = null;
  }
}
