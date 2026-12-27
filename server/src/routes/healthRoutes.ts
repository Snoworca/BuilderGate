/**
 * What the server answers about itself: GET /health for the daemon and scripts, and
 * GET /api/runtime-config for the logged-in browser.
 */
import { Router, type Request } from 'express';
import type { AuthService } from '../services/AuthService.js';
import { createAuthMiddleware } from '../middleware/authMiddleware.js';
import { createNoCacheMiddleware } from '../middleware/securityHeaders.js';
import type { RuntimeProvenanceHealthView } from '../utils/runtimeProvenance.js';

export interface HealthRouteDeps {
  isLocalRequest: (req: Request) => boolean;
  startAttemptId: string | null;
  stateGeneration: number | null;
  getProvenance: () => RuntimeProvenanceHealthView;
  getAuthService: () => AuthService;
  getPublicRuntimeConfig: () => unknown;
}

export function createHealthRoutes(deps: HealthRouteDeps): Router {
  const router = Router();
  const noCacheMiddleware = createNoCacheMiddleware();

  router.get('/health', noCacheMiddleware, (req, res) => {
    // @req SEC-BGSTAB-014 AC-1
    if (!deps.isLocalRequest(req)) {
      res.json({ status: 'ok' });
      return;
    }

    // @req SEC-BGSTAB-014 AC-2: tools/daemon reads these to tell its own server from another one.
    res.setHeader('X-BuilderGate-Pid', String(process.pid));
    if (deps.startAttemptId) {
      res.setHeader('X-BuilderGate-Start-Attempt-Id', deps.startAttemptId);
    }
    if (deps.stateGeneration !== null) {
      res.setHeader('X-BuilderGate-State-Generation', String(deps.stateGeneration));
    }
    res.json({
      status: 'ok',
      timestamp: new Date().toISOString(),
      https: true,
      authenticated: false,
      pid: process.pid,
      startAttemptId: deps.startAttemptId,
      stateGeneration: deps.stateGeneration,
      // FR-BGSTAB-030 AC-2. A 200 says a server is up; it has never said WHICH.
      // These two fields are what a scripted preflight needs to tell this build
      // from another one: a verdict and a digest rather than paths.
      ...deps.getProvenance(),
    });
  });

  // @req SEC-BGSTAB-014 AC-3: no screen shown before the login reads any of it.
  router.get('/api/runtime-config', noCacheMiddleware, createAuthMiddleware(() => deps.getAuthService()), (_req, res) => {
    res.json(deps.getPublicRuntimeConfig());
  });

  return router;
}
