// OBS-SBOARD-001: how much is typed for reports, per hour. Mounted behind authMiddleware.
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { AgentDesk } from '../services/sessionBoard/agentDesk.js';
import type { NoBoard } from '../services/sessionBoard/sessionBoardFeature.js';
import { overBoard } from './sessionBoardGate.js';

type LeadInputPort = Pick<AgentDesk, 'leadInput'>;

const DEFAULT_HOURS = '24';
const HOURS_LIMIT = 720;

// @req OBS-SBOARD-001 AC-2
export const createLeadInputRoutes = (desk: () => LeadInputPort | NoBoard): RequestHandler => overBoard(desk, leadInputRoutes);

function leadInputRoutes(port: LeadInputPort): Router {
  const router = Router();
  router.get('/lead-input', (req: Request, res: Response) => {
    const asked = req.query.hours ?? DEFAULT_HOURS;
    const hours = typeof asked === 'string' && /^\d+$/.test(asked) ? Number(asked) : 0;
    if (hours < 1 || hours > HOURS_LIMIT) {
      res.status(400).json({ error: { code: 'SESSION_META_INVALID', message: `hours is a whole number from 1 to ${HOURS_LIMIT}.` } });
      return;
    }
    res.json(port.leadInput(hours));
  });
  return router;
}
