/**
 * Authentication Routes
 * Phase 2: Authentication Core
 * Phase 3: Two-Factor Authentication
 * Step 6: TOTP (4 COMBO flows)
 *
 * Provides login, logout, and 2FA verification endpoints
 */

import { Router, type NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import type { AuthService } from '../services/AuthService.js';
import type { PendingLogin, TOTPService } from '../services/TOTPService.js';
import type {
  BootstrapPasswordResponse,
  BootstrapStatusResponse,
  LoginResponse,
  LogoutResponse,
} from '../types/auth.types.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AppError, ErrorCode, createErrorResponse } from '../utils/errors.js';
import { evaluateLocalLogin, whyRequestIsRemote, type RequestOrigin } from '../utils/localLoginPolicy.js';
import type { BootstrapRequester } from '../utils/bootstrapAccessPolicy.js';
import { createPasskeyRoutes } from './passkeyRoutes.js';
import { getDefaultPasskeyService, type PasskeyService } from '../services/PasskeyService.js';
import {
  admitAuthAttempt, authAttemptThrottleKey, clearAuthFailures, countByDevice, countedDevice, createAuthAttemptThrottle, recordAuthFailure,
  totpAttemptKey,
} from '../middleware/authAttemptThrottle.js';

// ============================================================================
// Request Validation Schemas
// ============================================================================

const loginSchema = z.object({
  password: z.string().min(1, 'Password is required')
});

const verifySchema = z.object({
  tempToken: z.string().uuid('Invalid temporary token format'),
  otpCode: z.string().min(4, 'OTP code is required').max(8, 'OTP code too long'),
  stage: z.enum(['totp']).optional(),
});

const bootstrapPasswordSchema = z.object({
  password: z.string(),
  confirmPassword: z.string(),
});

// ============================================================================
// COMBO Login Helpers
// ============================================================================

function handleTOTPLogin(res: Response, _totpService: TOTPService, tempToken: string): void {
  console.log('[Auth] TOTP login initiated');
  const response: LoginResponse = {
    success: true,
    requires2FA: true,
    tempToken,
    nextStage: 'totp',
  };
  res.status(202).json(response);
}

// ============================================================================
// Route Factory
// ============================================================================

interface BootstrapSetupAccessor {
  getStatus: (requester: BootstrapRequester) => BootstrapStatusResponse;
  bootstrapPassword: (requester: BootstrapRequester, password: string, confirmPassword: string) => BootstrapPasswordResponse;
}

interface AuthRouteAccessors {
  getAuthService: () => AuthService;
  getTOTPService: () => TOTPService | undefined;
  getTwoFactorExternalOnly: () => boolean;
  /** FR-BGSTAB-034: auth.localhostNoAuth. Absent means off. */
  getLocalhostNoAuth?: () => boolean;
  getBootstrapSetupService: () => BootstrapSetupAccessor;
  getRequestIp: (req: Request) => string;
  /** SEC-BGSTAB-009: whether it came through the built-in tunnel. Absent means there is no tunnel. */
  isTunnelRequest?: (req: Request) => boolean;
  /** FR-PASSKEY-001. Absent means the process-wide store at ./data/passkeys.json. */
  getPasskeyService?: () => PasskeyService;
}

/**
 * Create authentication routes
 * @param accessors - Runtime service accessors
 * @returns Express router
 */
export function createAuthRoutes(accessors: AuthRouteAccessors): Router {
  const router = Router();
  const authMiddleware = createAuthMiddleware(() => accessors.getAuthService());
  // @req SEC-BGSTAB-009 AC-1 AC-2 AC-3
  const originOf = (req: Request): RequestOrigin => ({
    remoteAddress: accessors.getRequestIp(req),
    headers: req.headers,
    viaTunnel: accessors.isTunnelRequest?.(req) ?? false,
  });
  const isLocalRequest = (req: Request): boolean => whyRequestIsRemote(originOf(req)) === null;
  const bootstrapRequester = (req: Request): BootstrapRequester => ({ ip: accessors.getRequestIp(req), isLocal: isLocalRequest(req) });

  // @req SEC-BGSTAB-004 AC-9: before every throttle below, the passkey one included.
  router.use((req: Request, _res: Response, next: NextFunction): void => {
    if (req.headers.cookie) countByDevice(req, accessors.getAuthService().knownDevice(req.headers.cookie));
    next();
  });

  /** The end of every password login, with or without a second step. */
  const finishLogin = (req: Request, res: Response, how: string): void => {
    const authService = accessors.getAuthService();
    const { token, payload } = authService.issueToken();
    // #61: a success clears the counter. Without this a user who mistypes a few times and
    // then gets in keeps paying the delay, which trains people to blame the product.
    clearAuthFailures(authAttemptThrottleKey(req)); // @req SEC-BGSTAB-004 AC-14
    res.append('Set-Cookie', authService.deviceCookie(payload, req.headers.cookie)); // @req SEC-BGSTAB-004 AC-9 AC-11
    console.log(`[Auth] ${how} from ${req.ip}`);
    res.json({ success: true, token, expiresIn: authService.getSessionDuration() } satisfies LoginResponse);
  };

  // FR-PASSKEY-001: passkey login and management under /api/auth/passkey
  router.use('/passkey', createPasskeyRoutes({
    getAuthService: () => accessors.getAuthService(),
    getPasskeyService: accessors.getPasskeyService ?? getDefaultPasskeyService,
  }));

  router.get('/bootstrap-status', (req: Request, res: Response): void => {
    try {
      const bootstrapSetupService = accessors.getBootstrapSetupService();
      const response: BootstrapStatusResponse = bootstrapSetupService.getStatus(bootstrapRequester(req));
      res.json(response);
    } catch (error) {
      console.error('[Auth] Bootstrap status error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  router.post('/bootstrap-password', (req: Request, res: Response): void => {
    try {
      const parseResult = bootstrapPasswordSchema.safeParse(req.body);
      if (!parseResult.success) {
        res.status(400).json(createErrorResponse(
          ErrorCode.VALIDATION_ERROR,
          'Invalid request body',
          { issues: parseResult.error.issues },
        ));
        return;
      }

      const bootstrapSetupService = accessors.getBootstrapSetupService();
      const response: BootstrapPasswordResponse = bootstrapSetupService.bootstrapPassword(
        bootstrapRequester(req),
        parseResult.data.password,
        parseResult.data.confirmPassword,
      );
      res.status(201).json(response);
    } catch (error) {
      if (error instanceof AppError) {
        const appError = error;
        console.warn(`[Auth] Bootstrap password rejected from ${accessors.getRequestIp(req)}: ${appError.code}`);
        res.status(appError.statusCode).json(createErrorResponse(appError.code, appError.message, appError.details));
        return;
      }

      console.error('[Auth] Bootstrap password error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  // ========================================================================
  // POST /api/auth/login
  // ========================================================================
  // #61: both guessing surfaces are throttled. The password and the TOTP code are two locks on
  // the same door, and rate-limiting only the first leaves the second open to the same attack.
  const throttle = createAuthAttemptThrottle();

  // FR-PASSKEY-002: password login (and its TOTP second step) is off while passkey-only is on.
  const passkeyOnlyEnabled = async (): Promise<boolean> => {
    const passkeys = (accessors.getPasskeyService ?? getDefaultPasskeyService)();
    await passkeys.ensureInitialized();
    return passkeys.isPasskeyOnly();
  };

  router.post('/login', throttle, async (req: Request, res: Response): Promise<void> => {
    try {
      const parseResult = loginSchema.safeParse(req.body);
      if (!parseResult.success) {
        res.status(400).json(createErrorResponse(
          ErrorCode.VALIDATION_ERROR, 'Invalid request body',
          { issues: parseResult.error.issues }
        ));
        return;
      }

      // @req FR-PASSKEY-002 AC-1 AC-4: refused before the password is checked, so the answer
      // says nothing about whether it was right. Not counted as a failure either: it is not a
      // guess, and the shared throttle would only slow down the passkey button.
      if (await passkeyOnlyEnabled()) {
        res.status(403).json(createErrorResponse(ErrorCode.PASSWORD_LOGIN_DISABLED));
        return;
      }

      const { password } = parseResult.data;
      const authService = accessors.getAuthService();
      const totpService = accessors.getTOTPService();

      // 1. Password validation
      const isValid = authService.validatePassword(password);
      if (!isValid) {
        recordAuthFailure(authAttemptThrottleKey(req));
        console.log(`[Auth] Login failed: invalid password from ${req.ip}`);
        res.status(401).json(createErrorResponse(ErrorCode.INVALID_PASSWORD));
        return;
      }

      // 2. FR-602: localhostPasswordOnly bypass
      const isLocalhost = isLocalRequest(req);
      if (authService.getLocalhostPasswordOnly() && isLocalhost) {
        finishLogin(req, res, 'Login successful (localhostPasswordOnly)');
        return;
      }

      // 2b. twoFactor.externalOnly bypass: localhost 접속 시 2FA 건너뜀
      if (accessors.getTwoFactorExternalOnly() && isLocalhost) {
        finishLogin(req, res, 'Login successful (twoFactor.externalOnly)');
        return;
      }

      // 3. TOTP disabled → direct login
      if (totpService == null) {
        finishLogin(req, res, 'Login successful');
        return;
      }

      // 4. FR-401: TOTP enabled but not registered → 503
      if (!totpService.isRegistered()) {
        console.warn('[TOTP] Login blocked: TOTP is enabled but secret is not registered.');
        res.status(503).json({
          success: false,
          message: 'TOTP is enabled but not configured. Delete data/totp.secret and restart to re-register.',
        });
        return;
      }

      // 5. TOTP login
      const { tempToken } = totpService.createPendingAuth(countedDevice(req), authService.passwordGeneration);
      handleTOTPLogin(res, totpService, tempToken);
    } catch (error) {
      console.error('[Auth] Login error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  // ========================================================================
  // POST /api/auth/local-login (FR-BGSTAB-034)
  // ========================================================================
  router.post('/local-login', (req: Request, res: Response): void => {
    try {
      const decision = evaluateLocalLogin({
        enabled: accessors.getLocalhostNoAuth?.() ?? false,
        ...originOf(req),
      });
      if (!decision.allowed) {
        const code = decision.reason === 'disabled' ? ErrorCode.LOCAL_LOGIN_DISABLED : ErrorCode.LOCAL_LOGIN_REFUSED;
        if (decision.reason !== 'disabled') {
          console.warn(`[Auth] Local login refused (${decision.reason}) from ${accessors.getRequestIp(req)}`);
        }
        res.status(403).json(createErrorResponse(code));
        return;
      }
      const authService = accessors.getAuthService();
      const { token } = authService.issueToken();
      console.log(`[Auth] Login successful (localhostNoAuth) from ${accessors.getRequestIp(req)}`);
      res.json({ success: true, token, expiresIn: authService.getSessionDuration() } as LoginResponse);
    } catch (error) {
      console.error('[Auth] Local login error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  // ========================================================================
  // POST /api/auth/logout
  // ========================================================================
  router.post('/logout', authMiddleware, (req: Request, res: Response): void => {
    try {
      const authService = accessors.getAuthService();
      if (req.user) {
        authService.endLogin(req.user);
        console.log(`[Auth] Logout: jti=${req.user.jti}`);
      }
      const response: LogoutResponse = { success: true, message: 'Logged out successfully' };
      res.json(response);
    } catch (error) {
      console.error('[Auth] Logout error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  /** The login that waits for its code, while the password it was begun with holds. @req SEC-BGSTAB-008 AC-11 */
  const pendingLogin = (totpService: TOTPService, tempToken: string): PendingLogin | undefined => {
    const pending = totpService.getOTPData(tempToken);
    return pending?.passwordGeneration === accessors.getAuthService().passwordGeneration ? pending : undefined;
  };

  // ========================================================================
  // POST /api/auth/verify (2FA + TOTP stage routing)
  // ========================================================================
  router.post('/verify', throttle, async (req: Request, res: Response): Promise<void> => {
    try {
      const totpService = accessors.getTOTPService();

      if (!totpService) {
        res.status(400).json(createErrorResponse(ErrorCode.CONFIG_ERROR, 'Two-factor authentication is not enabled'));
        return;
      }

      const parseResult = verifySchema.safeParse(req.body);
      if (!parseResult.success) {
        res.status(400).json(createErrorResponse(
          ErrorCode.VALIDATION_ERROR, 'Invalid request body',
          { issues: parseResult.error.issues }
        ));
        return;
      }

      // @req FR-PASSKEY-002 AC-1: a TOTP step begun before passkey-only was turned on cannot finish.
      if (await passkeyOnlyEnabled()) {
        res.status(403).json(createErrorResponse(ErrorCode.PASSWORD_LOGIN_DISABLED));
        return;
      }

      const { tempToken, otpCode } = parseResult.data;

      const otpData = pendingLogin(totpService, tempToken);
      if (!otpData) {
        res.status(401).json(createErrorResponse(ErrorCode.INVALID_TEMP_TOKEN));
        return;
      }

      if (Date.now() > otpData.expiresAt) {
        totpService.invalidatePendingAuth(tempToken);
        res.status(401).json(createErrorResponse(ErrorCode.OTP_EXPIRED));
        return;
      }

      // @req SEC-BGSTAB-004 AC-4 AC-5: only a sender who already passed the password reaches this.
      const totpKey = totpAttemptKey(req);
      if (!(await admitAuthAttempt(totpKey, res))) return;
      // It may have ended while this attempt waited for its turn.
      if (pendingLogin(totpService, tempToken) === undefined) {
        res.status(401).json(createErrorResponse(ErrorCode.INVALID_TEMP_TOKEN));
        return;
      }

      // TOTP verification
      const result = totpService.verifyTOTP(otpCode, otpData);
      if (!result.valid) {
        recordAuthFailure(authAttemptThrottleKey(req));
        recordAuthFailure(totpKey);
        if (otpData.attempts >= 3) totpService.invalidatePendingAuth(tempToken);
        res.status(401).json({
          success: false,
          errorCode: ErrorCode.INVALID_OTP,
          attemptsRemaining: Math.max(0, 3 - otpData.attempts),
        });
        return;
      }

      // TOTP success — verifyTOTP recorded the used step (NFR-105)
      totpService.invalidatePendingAuth(tempToken);
      clearAuthFailures(totpKey);
      finishLogin(req, res, 'TOTP verification successful');
    } catch (error) {
      console.error('[Auth] Verify error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  // ========================================================================
  // POST /api/auth/refresh (Heartbeat)
  // ========================================================================
  router.post('/refresh', authMiddleware, (req: Request, res: Response): void => {
    try {
      const authService = accessors.getAuthService();
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        res.status(401).json(createErrorResponse(ErrorCode.MISSING_TOKEN));
        return;
      }
      const currentToken = authHeader.slice(7);
      const result = authService.refreshToken(currentToken);
      if (!result) {
        res.status(401).json(createErrorResponse(ErrorCode.INVALID_TOKEN));
        return;
      }
      // @req SEC-BGSTAB-004 AC-12: after a password change the browser holds no valid cookie.
      if (authService.knownDevice(req.headers.cookie) === null) res.append('Set-Cookie', authService.deviceCookie(result.payload));
      res.json({ success: true, token: result.token, expiresIn: result.expiresIn });
    } catch (error) {
      console.error('[Auth] Refresh error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  // ========================================================================
  // GET /api/auth/status
  // ========================================================================
  router.get('/status', authMiddleware, (req: Request, res: Response): void => {
    res.json({
      authenticated: true,
      user: req.user?.sub,
      expiresAt: req.user?.exp ? new Date(req.user.exp * 1000).toISOString() : null,
    });
  });

  // ========================================================================
  // GET /api/auth/totp-qr
  // Returns QR code data URL for TOTP setup in Google Authenticator.
  // Protected by authMiddleware.
  // ========================================================================
  router.get('/totp-qr', authMiddleware, async (_req: Request, res: Response): Promise<void> => {
    try {
      const totpService = accessors.getTOTPService();
      if (!totpService) {
        res.status(404).json(createErrorResponse(ErrorCode.CONFIG_ERROR, 'TOTP is not enabled'));
        return;
      }
      const result = await totpService.generateQRDataUrl();
      res.json(result);
    } catch (error) {
      console.error('[Auth] totp-qr error:', error);
      res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
    }
  });

  return router;
}
