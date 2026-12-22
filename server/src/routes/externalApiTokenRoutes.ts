// SEC-MCP-005 AC-6, OBS-MCP-002 AC-3: the signed-in user manages the external API tokens and reads the call record.
import { Router, type Request, type Response } from 'express';
import type { ExternalApiCallRecord } from '../services/externalApi/externalApiCallRecord.js';
import type { ExternalApiTokenStore, TokenStoreRefusal } from '../services/externalApi/externalApiTokenStore.js';

const STATUS_OF: Record<TokenStoreRefusal['code'], number> = {
  VALIDATION_ERROR: 400,
  EXTERNAL_TOKEN_NOT_FOUND: 404,
  EXTERNAL_TOKEN_REVOKED: 409,
  EXTERNAL_API_UNAVAILABLE: 503,
};

export interface ExternalApiTokenRoutesDeps {
  store: () => ExternalApiTokenStore;
  calls: ExternalApiCallRecord;
  /** The Workspaces a token can be limited to. */
  workspaces: () => Array<{ id: string; name: string }>;
}

/** Mount behind the web login. */
export function createExternalApiTokenRoutes(deps: ExternalApiTokenRoutesDeps): Router {
  const router = Router();
  const refuse = (res: Response, { code, message }: TokenStoreRefusal) => {
    res.status(STATUS_OF[code]).json({ error: { code, message } });
  };

  router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/tokens', (_req: Request, res: Response) => {
    const store = deps.store();
    if (!store.available) {
      res.status(503).json({ error: { code: 'EXTERNAL_API_UNAVAILABLE', message: 'The external API token store is unavailable' } });
      return;
    }
    res.json({ tokens: store.list(), workspaces: deps.workspaces() });
  });

  router.post('/tokens', async (req: Request, res: Response) => {
    const issued = await deps.store().issue((req.body ?? {}) as Record<string, unknown>);
    if (!issued.ok) return refuse(res, issued);
    res.status(201).json({ token: issued.token, details: issued.view });
  });

  router.post('/tokens/:id/rotate', async (req: Request, res: Response) => {
    const rotated = await deps.store().rotate(String(req.params.id));
    if (!rotated.ok) return refuse(res, rotated);
    res.json({ token: rotated.token, details: rotated.view });
  });

  router.post('/tokens/:id/revoke', async (req: Request, res: Response) => {
    const revoked = await deps.store().revoke(String(req.params.id));
    if (!revoked.ok) return refuse(res, revoked);
    res.json({ details: revoked.view });
  });

  router.get('/calls', (_req: Request, res: Response) => {
    res.json({ calls: deps.calls.list() });
  });

  return router;
}
