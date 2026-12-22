// #300: the browser reads the memory search state (FR-MEM-021 AC-1 AC-3) on load and on WebSocket
// reconnect; changes arrive as memory:search-status. #411: the memory window lists, adds, replaces and
// deletes memories through the service the MCP tools use (IR-MEM-001), whatever memory.enabled says.
// Mounted behind authMiddleware.
import { Router, type NextFunction, type Request, type Response } from 'express';
import type { MemoryAnswer, MemoryService } from '../services/memory/MemoryService.js';
import type { SearchStatus } from '../services/memory/search/MemorySearch.js';

type ItemStore = Pick<MemoryService, 'browse' | 'addByUser' | 'replaceByUser' | 'removeByUser' | 'removeAllByUser'>;

// @req IR-MEM-001 AC-3 AC-4
const STATUS_OF_CODE: Record<string, number> = { MEMORY_DUPLICATE: 409, MEMORY_FULL: 409, MEMORY_CHANGED: 409, MEMORY_BLOCKED: 422, TARGET_NOT_FOUND: 404, WORKSPACE_REQUIRED: 400 };

function answer(res: Response, result: MemoryAnswer, status = 200): void {
  const { ok, code, ...rest } = result as Record<string, unknown>;
  if (ok) res.status(status).json(rest);
  else res.status(STATUS_OF_CODE[String(code)] ?? 400).json({ error: { code, ...rest } });
}

// @req FR-MEM-021 AC-1 AC-3
// @req IR-MEM-001 AC-1 AC-2 AC-3 AC-4 AC-5 AC-6 AC-7
// @req FR-MEM-034 AC-5
export function createMemoryRoutes(statusOf: () => SearchStatus, memory?: ItemStore): Router {
  const router = Router();
  router.get('/search-status', (_req: Request, res: Response) => {
    res.json(statusOf());
  });
  if (!memory) {
    router.all(['/items', '/items/:id'], (_req: Request, res: Response) => {
      res.status(503).json({ error: { code: 'MEMORY_STORE_UNAVAILABLE', message: 'The memory store could not be opened on this server.', reason: statusOf().reason } });
    });
    return router;
  }
  router.get('/items', (req: Request, res: Response, next: NextFunction) => {
    const { q, scope, workspaceId, cursor } = req.query;
    memory.browse({ query: q, scope, workspaceId, cursor }).then((result) => answer(res, result)).catch(next);
  });
  router.post('/items', (req: Request, res: Response) => {
    answer(res, memory.addByUser(req.body ?? {}), 201);
  });
  router.patch('/items/:id', (req: Request, res: Response) => {
    const { content, expectedUpdatedAt } = req.body ?? {};
    answer(res, memory.replaceByUser({ id: Number(req.params.id), content, expectedUpdatedAt }));
  });
  router.delete('/items', (req: Request, res: Response) => {
    const body: Record<string, unknown> = req.body ?? {};
    if (!('all' in body)) answer(res, memory.removeByUser(body.ids));
    else if (body.all === true && !('ids' in body)) answer(res, memory.removeAllByUser());
    else answer(res, { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { all: 'true, and without ids' } });
  });
  return router;
}
