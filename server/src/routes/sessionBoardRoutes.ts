// FR-SBOARD-003: the waiting sessions over REST, for the session board panel.
import { Router, type Request, type Response } from 'express';
import { SESSION_BOARD_UNAVAILABLE, type SessionBoardFeature } from '../services/sessionBoard/sessionBoardFeature.js';

// @req FR-SBOARD-003 AC-1 AC-5
export function createSessionBoardRoutes(feature: () => SessionBoardFeature | undefined): Router {
  const router = Router();
  router.get('/waiting', (_req: Request, res: Response) => {
    const board = feature();
    if (!board?.ok) {
      res.status(503).json({ error: { code: SESSION_BOARD_UNAVAILABLE, message: board?.reason ?? 'sessions.db has not been opened' } });
      return;
    }
    // The browser counts the waiting time from this clock, not from its own.
    res.json({ sessions: board.waiting(), now: new Date().toISOString() });
  });
  return router;
}
