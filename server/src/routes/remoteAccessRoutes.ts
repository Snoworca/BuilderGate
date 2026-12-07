/**
 * Remote access (embedded WireGuard) routes, mounted at /api/remote-access.
 * @req FR-WG-001 AC-1 AC-6
 * @req FR-WG-002 AC-1 AC-3 AC-4 AC-5 AC-6
 *
 * Every route sits behind the auth middleware here, not at the mount point, so the router is
 * safe wherever it is mounted (FR-WG-002 AC-6).
 */
import { Router, type Request, type Response } from 'express';
import type { AuthService } from '../services/AuthService.js';
import type { RemoteAccessService } from '../services/RemoteAccessService.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { AppError, ErrorCode, createErrorResponse } from '../utils/errors.js';

interface RemoteAccessRouteAccessors {
  getAuthService: () => AuthService;
  getRemoteAccessService: () => RemoteAccessService;
}

function sendError(res: Response, error: unknown, fallbackLog: string): void {
  if (error instanceof AppError) {
    res.status(error.statusCode).json(createErrorResponse(error.code, error.message, error.details));
    return;
  }
  console.error(fallbackLog, error);
  res.status(500).json(createErrorResponse(ErrorCode.INTERNAL_ERROR));
}

export function createRemoteAccessRoutes(accessors: RemoteAccessRouteAccessors): Router {
  const router = Router();
  router.use(createAuthMiddleware(() => accessors.getAuthService()));

  const service = async (): Promise<RemoteAccessService> => {
    const instance = accessors.getRemoteAccessService();
    await instance.ensureInitialized();
    return instance;
  };

  router.get('/status', async (_req: Request, res: Response): Promise<void> => {
    try {
      const instance = await service();
      await instance.refreshPeerStatus().catch(() => undefined);
      res.json(instance.getStatus());
    } catch (error) {
      sendError(res, error, '[RemoteAccess] Status error:');
    }
  });

  router.put('/settings', async (req: Request, res: Response): Promise<void> => {
    try {
      res.json(await (await service()).updateSettings(req.body ?? {}));
    } catch (error) {
      sendError(res, error, '[RemoteAccess] Settings error:');
    }
  });

  router.post('/devices', async (req: Request, res: Response): Promise<void> => {
    try {
      res.status(201).json(await (await service()).addDevice(req.body?.name));
    } catch (error) {
      sendError(res, error, '[RemoteAccess] Add device error:');
    }
  });

  router.delete('/devices/:id', async (req: Request, res: Response): Promise<void> => {
    try {
      await (await service()).removeDevice(req.params.id);
      res.status(204).end();
    } catch (error) {
      sendError(res, error, '[RemoteAccess] Remove device error:');
    }
  });

  return router;
}
