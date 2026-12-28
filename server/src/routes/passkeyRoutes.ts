/**
 * Passkey routes, mounted at /api/auth/passkey.
 * @req FR-PASSKEY-001 AC-1 AC-2 AC-3 AC-4 AC-6 AC-8
 * @req FR-PASSKEY-002 AC-1 AC-2 AC-3
 */
import net from 'node:net';
import { Router, type Request, type Response } from 'express';
import type { AuthService } from '../services/AuthService.js';
import type { PasskeyService, RelyingParty } from '../services/PasskeyService.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import {
  authAttemptThrottleKey, clearAuthFailures, createAuthAttemptThrottle, recordAuthFailure,
} from '../middleware/authAttemptThrottle.js';
import { AppError, ErrorCode, createErrorResponse } from '../utils/errors.js';
import type { LoginResponse } from '../types/auth.types.js';

interface PasskeyRouteAccessors {
  getAuthService: () => AuthService;
  getPasskeyService: () => PasskeyService;
}

/**
 * The RP ID and origin come from the Host the browser used. That is safe to trust here: an
 * assertion is signed over the RP ID hash and the browser-written origin, and a credential is
 * only looked up under the RP ID it was registered for, so a forged Host can only select an
 * RP ID that has no credential an attacker could sign for. WebAuthn forbids IP addresses as an
 * RP ID, so those hosts get null (AC-6).
 */
export function resolveRelyingParty(hostHeader: string | undefined): RelyingParty | null {
  if (!hostHeader) return null;
  const host = hostHeader.trim().toLowerCase();
  let hostname: string;
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return null;
    hostname = host.slice(1, end);
  } else {
    hostname = host.split(':')[0] ?? '';
  }
  if (!hostname || net.isIP(hostname) !== 0) return null;
  if (!/^[a-z0-9.-]+$/.test(hostname) || hostname.startsWith('.') || hostname.endsWith('.')) return null;
  return { rpId: hostname, origin: `https://${host}` };
}

function sendError(res: Response, error: unknown, fallbackLog: string): void {
  if (error instanceof AppError) {
    res.status(error.statusCode).json(createErrorResponse(error.code, error.message, error.details));
    return;
  }
  console.error(fallbackLog, error);
  res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
}

export function createPasskeyRoutes(accessors: PasskeyRouteAccessors): Router {
  const router = Router();
  const authMiddleware = createAuthMiddleware(() => accessors.getAuthService());
  const throttle = createAuthAttemptThrottle();

  const service = async (): Promise<PasskeyService> => {
    const instance = accessors.getPasskeyService();
    await instance.ensureInitialized();
    return instance;
  };

  const relyingPartyOrRefuse = (req: Request, res: Response): RelyingParty | null => {
    const rp = resolveRelyingParty(req.headers.host);
    if (!rp) res.status(400).json(createErrorResponse(ErrorCode.PASSKEY_UNSUPPORTED_HOST));
    return rp;
  };

  router.get('/status', async (req: Request, res: Response): Promise<void> => {
    try {
      const rp = resolveRelyingParty(req.headers.host);
      const instance = await service();
      res.json({
        supported: rp !== null,
        available: rp !== null && instance.hasCredentialsFor(rp.rpId),
        // @req FR-PASSKEY-002 AC-1: the login screen hides the password field from this
        passkeyOnly: instance.isPasskeyOnly(),
      });
    } catch (error) {
      sendError(res, error, '[Passkey] Status error:');
    }
  });

  router.post('/login/options', throttle, async (req: Request, res: Response): Promise<void> => {
    try {
      const rp = relyingPartyOrRefuse(req, res);
      if (!rp) return;
      res.json(await (await service()).createLoginOptions(rp));
    } catch (error) {
      sendError(res, error, '[Passkey] Login options error:');
    }
  });

  router.post('/login/verify', throttle, async (req: Request, res: Response): Promise<void> => {
    try {
      const rp = relyingPartyOrRefuse(req, res);
      if (!rp) return;
      const ok = await (await service()).finishLogin(req.body?.challengeId, rp, req.body?.response);
      if (!ok) {
        recordAuthFailure(authAttemptThrottleKey(req));
        console.log(`[Auth] Passkey login failed from ${req.socket.remoteAddress}`);
        res.status(401).json(createErrorResponse(ErrorCode.PASSKEY_VERIFICATION_FAILED));
        return;
      }
      const authService = accessors.getAuthService();
      const { token, payload } = authService.issueToken();
      clearAuthFailures(authAttemptThrottleKey(req));
      res.append('Set-Cookie', authService.deviceCookie(payload, req.headers.cookie)); // @req SEC-BGSTAB-004 AC-9 AC-11
      console.log(`[Auth] Login successful (passkey) from ${req.socket.remoteAddress}`);
      res.json({ success: true, token, expiresIn: authService.getSessionDuration() } as LoginResponse);
    } catch (error) {
      sendError(res, error, '[Passkey] Login verify error:');
    }
  });

  router.post('/register/options', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
      const rp = relyingPartyOrRefuse(req, res);
      if (!rp) return;
      res.json(await (await service()).createRegistrationOptions(rp));
    } catch (error) {
      sendError(res, error, '[Passkey] Registration options error:');
    }
  });

  router.post('/register/verify', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
      const rp = relyingPartyOrRefuse(req, res);
      if (!rp) return;
      const passkey = await (await service()).finishRegistration(req.body?.challengeId, rp, req.body?.response);
      console.log(`[Auth] Passkey registered for ${rp.rpId}`);
      res.status(201).json({ passkey });
    } catch (error) {
      if (error instanceof AppError && error.code === ErrorCode.PASSKEY_VERIFICATION_FAILED) {
        // A failed registration by a logged-in user is a bad request, not an auth failure.
        res.status(400).json(createErrorResponse(error.code, error.message));
        return;
      }
      sendError(res, error, '[Passkey] Registration verify error:');
    }
  });

  router.get('/credentials', authMiddleware, async (_req: Request, res: Response): Promise<void> => {
    try {
      const instance = await service();
      res.json({ name: instance.getName(), passkeys: instance.list(), passkeyOnly: instance.isPasskeyOnly() });
    } catch (error) {
      sendError(res, error, '[Passkey] List error:');
    }
  });

  router.delete('/credentials/:id', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
      const removed = await (await service()).remove(String(req.params.id));
      if (!removed) {
        res.status(404).json(createErrorResponse(ErrorCode.PASSKEY_NOT_FOUND));
        return;
      }
      res.status(204).end();
    } catch (error) {
      sendError(res, error, '[Passkey] Delete error:');
    }
  });

  // @req FR-PASSKEY-002 AC-2
  router.put('/settings', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
      const passkeyOnly = await (await service()).setPasskeyOnly(req.body?.passkeyOnly);
      console.log(`[Auth] Passkey-only login ${passkeyOnly ? 'enabled' : 'disabled'}`);
      res.json({ passkeyOnly });
    } catch (error) {
      sendError(res, error, '[Passkey] Settings error:');
    }
  });

  router.put('/name', authMiddleware, async (req: Request, res: Response): Promise<void> => {
    try {
      const name = await (await service()).setName(req.body?.name);
      res.json({ name });
    } catch (error) {
      sendError(res, error, '[Passkey] Rename error:');
    }
  });

  return router;
}
