/**
 * OBS-BGSTAB-012 AC-6 (#327) — the browser's periodic input latency summary.
 *
 * A REST route rather than a WebSocket message: a new message type would mean editing
 * WsRouter.ts, one of the sealed authority sources. The browser posts once a minute at
 * most, and only when it measured something.
 */
import { Router, type Request, type Response } from 'express';
import {
  formatInputLatencyLog,
  parseBrowserInputLatencyReport,
  summarizeBrowserInputLatencyReport,
} from '../services/inputLatencyTelemetry.js';

export interface InputLatencyRoutesOptions {
  log: (line: string) => void;
  now?: () => number;
  /** Process-wide: every browser together. One per tab per minute is the normal rate. */
  maxReportsPerMinute?: number;
}

const DEFAULT_MAX_REPORTS_PER_MINUTE = 120;
const RATE_WINDOW_MS = 60_000;

function remoteAddressOf(req: Request): string {
  const address = req.ip ?? req.socket.remoteAddress;
  if (!address) return 'unknown';
  return address.startsWith('::ffff:') ? address.slice('::ffff:'.length) : address;
}

export function createInputLatencyRoutes(options: InputLatencyRoutesOptions): Router {
  const router = Router();
  const now = options.now ?? (() => Date.now());
  const maxReports = options.maxReportsPerMinute ?? DEFAULT_MAX_REPORTS_PER_MINUTE;
  let rateWindowStartedAt = now();
  let acceptedInWindow = 0;
  let droppedSinceLastLine = 0;
  router.post('/', (req: Request, res: Response) => {
    // @req OBS-BGSTAB-012 AC-6 — a bound on how many lines browsers can add to the log.
    const at = now();
    if (at - rateWindowStartedAt >= RATE_WINDOW_MS) {
      rateWindowStartedAt = at;
      acceptedInWindow = 0;
    }
    if (acceptedInWindow >= maxReports) {
      droppedSinceLastLine += 1;
      res.status(429).json({ error: { code: 'INPUT_LATENCY_REPORT_RATE_LIMITED' } });
      return;
    }
    acceptedInWindow += 1;
    const parsed = parseBrowserInputLatencyReport(req.body);
    if (!parsed.ok) {
      res.status(400).json({ error: { code: 'INVALID_INPUT_LATENCY_REPORT', reason: parsed.reason } });
      return;
    }
    options.log(formatInputLatencyLog({
      ...summarizeBrowserInputLatencyReport(parsed.report, remoteAddressOf(req)),
      droppedReports: droppedSinceLastLine,
    }));
    droppedSinceLastLine = 0;
    res.status(204).send();
  });
  return router;
}
