// #300: the browser reads the memory search state (FR-MEM-021 AC-1 AC-3) on load and on WebSocket
// reconnect; changes arrive as memory:search-status. Mounted behind authMiddleware.
import { Router, type Request, type Response } from 'express';
import type { SearchStatus } from '../services/memory/search/MemorySearch.js';

// @req FR-MEM-021 AC-1 AC-3
export function createMemoryRoutes(statusOf: () => SearchStatus): Router {
  const router = Router();
  router.get('/search-status', (_req: Request, res: Response) => {
    res.json(statusOf());
  });
  return router;
}
