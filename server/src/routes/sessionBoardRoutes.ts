// FR-SBOARD-003, FR-SBOARD-023: the waiting sessions and the timeline over REST, for the session board.
import { Router, type Request, type Response } from 'express';
import type { SessionBoardFeature } from '../services/sessionBoard/sessionBoardFeature.js';
import { refuseWithoutBoard } from './sessionBoardGate.js';

// @req FR-SBOARD-003 AC-1 AC-5
// @req FR-SBOARD-023 AC-1 AC-6
export function createSessionBoardRoutes(feature: () => SessionBoardFeature): Router {
  const router = Router();
  const openBoard = (res: Response) => {
    const board = feature();
    if (board.ok) return board;
    refuseWithoutBoard(res, board.code, board.reason);
    return null;
  };
  router.get('/waiting', (_req: Request, res: Response) => {
    const board = openBoard(res);
    if (!board) return;
    // The browser counts the waiting time from this clock, not from its own.
    res.json({ sessions: board.waiting(), now: new Date().toISOString() });
  });
  router.get('/timeline', async (req: Request, res: Response) => {
    const board = openBoard(res);
    if (!board) return;
    // The browser knows when its user's day began.
    const from = new Date(typeof req.query.from === 'string' ? req.query.from : Number.NaN);
    if (Number.isNaN(from.getTime())) {
      res.status(400).json({ error: { code: 'VALIDATION_ERROR', message: 'from must be an ISO 8601 time' } });
      return;
    }
    try {
      res.json(await board.timeline(from));
    } catch (error) {
      console.warn('[SessionBoard] could not put the timeline together:', error);
      res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'The timeline could not be read' } });
    }
  });
  return router;
}
