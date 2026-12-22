// #287, #304: the browser's side of the role registry. Reading it (on load and on WebSocket reconnect,
// FR-MEM-014 AC-3) and the session context menu's set and clear (FR-MEM-025). Mounted behind
// authMiddleware, so only a signed-in browser user reaches it (FR-MEM-025 AC-11).
import { Router, Request, Response } from 'express';
import { presentRoleSnapshot, type RoleRegistry, type RoleAnswer, type RoleSnapshot, type SessionRole } from '../services/roles/RoleRegistry.js';

interface RoleRouteOptions {
  now?: () => Date;
}

// @req FR-MEM-025 AC-14
const STATUS_OF_CODE: Record<string, number> = { ROLE_TAKEN: 409, ROLE_ALREADY_ASSIGNED: 409, TARGET_NOT_FOUND: 404, VALIDATION_ERROR: 400 };

function unavailable(res: Response): void {
  res.status(503).json({ error: { code: 'MEMORY_STORE_UNAVAILABLE', message: 'The role registry could not be opened on this server.' } });
}

export function createRoleRoutes(roles: Pick<RoleRegistry, 'snapshot' | 'history' | 'setByUser' | 'clearByUser'> | undefined, options: RoleRouteOptions = {}): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());

  const answer = (res: Response, result: RoleAnswer): void => {
    const { ok, code, snapshot, ...rest } = result as Record<string, unknown>;
    if (ok) {
      res.json(presentRoleSnapshot(snapshot as RoleSnapshot, now()));
      return;
    }
    res.status(STATUS_OF_CODE[String(code)] ?? 400).json({ error: { code, ...rest } });
  };

  router.get('/', (_req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    res.json(presentRoleSnapshot(roles.snapshot(), now()));
  });

  // @req FR-MEM-032 AC-1
  router.get('/history', (req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    const page = roles.history(req.query.cursor === undefined ? undefined : String(req.query.cursor));
    if (!page) return answer(res, { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { cursor: 'the nextCursor of a page' } });
    res.json(page);
  });

  // @req FR-MEM-025 AC-1 AC-4 AC-8 AC-13 AC-14
  router.post('/', (req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    const { sessionKey, role } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof sessionKey !== 'string' || !sessionKey) {
      return answer(res, { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { sessionKey: 'required' } });
    }
    answer(res, roles.setByUser(sessionKey, role as SessionRole));
  });

  // @req FR-MEM-025 AC-3 AC-5 AC-13 AC-14
  router.delete('/:sessionKey', (req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    answer(res, roles.clearByUser(String(req.params.sessionKey), req.query.role as SessionRole));
  });

  return router;
}
