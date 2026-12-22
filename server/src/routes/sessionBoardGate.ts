// Lets the calls about the session board through while there is one. The error codes are literals because the browser's
// code table is checked against the files of this folder.
import { Router, type RequestHandler, type Response } from 'express';
import type { NoBoard } from '../services/sessionBoard/sessionBoardFeature.js';

// @req FR-SBOARD-024 AC-3
export function refuseWithoutBoard(res: Response, code: NoBoard, reason = 'sessions.db could not be opened on this server.'): void {
  res.status(503).json(code === 'SESSION_BOARD_DISABLED'
    ? { error: { code: 'SESSION_BOARD_DISABLED', message: 'The session board is switched off on this server (Settings).' } }
    : { error: { code: 'SESSION_BOARD_UNAVAILABLE', message: reason } });
}

/** Serves the routes over the board that is open now: it is another one after the board was switched off and on. */
export function overBoard<Port extends object>(board: () => Port | NoBoard, routesOf: (port: Port) => Router): RequestHandler {
  let built: { port: Port; routes: Router } | null = null;
  return (req, res, next) => {
    const port = board();
    if (typeof port === 'string') return refuseWithoutBoard(res, port);
    if (built?.port !== port) built = { port, routes: routesOf(port) };
    return built.routes(req, res, next);
  };
}
