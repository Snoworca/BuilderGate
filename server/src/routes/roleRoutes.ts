// #287: the browser's side of the role registry. Reading the registry (on load and on WebSocket
// reconnect, FR-MEM-014 AC-3) and deciding a lead replacement request (FR-MEM-009 AC-8: only a
// signed-in browser user; mounted behind authMiddleware, and no MCP tool reaches it).
import { Router, Request, Response } from 'express';
import { presentRoleSnapshot, type RoleRegistry } from '../services/roles/RoleRegistry.js';

interface RoleRouteOptions {
  now?: () => Date;
}

// FR-MEM-010 AC-2: a decision that came too late is a conflict; an unknown request is not found.
const STATUS_OF_CODE: Record<string, number> = { APPROVAL_CLOSED: 409, TARGET_NOT_FOUND: 404 };

function unavailable(res: Response): void {
  res.status(503).json({ error: { code: 'MEMORY_STORE_UNAVAILABLE', message: 'The role registry could not be opened on this server.' } });
}

export function createRoleRoutes(roles: Pick<RoleRegistry, 'snapshot' | 'decide'> | undefined, options: RoleRouteOptions = {}): Router {
  const router = Router();
  const now = options.now ?? (() => new Date());

  router.get('/', (_req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    res.json(presentRoleSnapshot(roles.snapshot(), now()));
  });

  // @req FR-MEM-009 AC-2 AC-3 AC-8
  // @req FR-MEM-010 AC-2
  router.post('/approvals/:approvalId/decision', (req: Request, res: Response) => {
    if (!roles) return unavailable(res);
    const decision = (req.body ?? {}).decision;
    if (decision !== 'approve' && decision !== 'reject') {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'decision must be approve or reject' } });
      return;
    }
    const result = roles.decide(String(req.params.approvalId), decision);
    if (result.ok) {
      res.json(result);
      return;
    }
    const { ok: _ok, code, ...rest } = result as Record<string, unknown>;
    res.status(STATUS_OF_CODE[String(code)] ?? 400).json({ error: { code, ...rest } });
  });

  return router;
}
