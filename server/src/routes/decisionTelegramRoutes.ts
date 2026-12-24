// IR-DEC-009, IR-TGS-001: the settings of answering decision requests and of working with sessions in Telegram, and the browsers' screen use reports.
import { Router, type Response } from 'express';
import type { ScreenActivity } from '../services/decision/telegram/screenActivity.js';
import { TelegramSettingsError, type TelegramDecisionBridge } from '../services/decision/telegram/TelegramDecisionBridge.js';
import type { TelegramSessionChat } from '../services/telegramSession/TelegramSessionChat.js';
import { AppError, ErrorCode } from '../utils/errors.js';

function handleError(res: Response, error: unknown): void {
  if (error instanceof TelegramSettingsError) {
    const refused = new AppError(ErrorCode.INVALID_INPUT, undefined, { field: error.field });
    res.status(refused.statusCode).json(refused.toJSON());
    return;
  }
  console.error('[Telegram decisions] request failed:', error instanceof Error ? error.message : error);
  res.status(500).json({ error: { code: 'INTERNAL_ERROR', message: 'Telegram settings request failed' } });
}

// @req IR-DEC-009 AC-1 AC-2 AC-3
export function createDecisionTelegramRoutes(
  bridge: Pick<TelegramDecisionBridge, 'getState' | 'updateSettings' | 'testMessage'>, activity: Pick<ScreenActivity, 'report'>,
  sessionChat: Pick<TelegramSessionChat, 'getState' | 'updateSettings'>,
): Router {
  const router = Router();

  router.get('/', (_req, res) => {
    res.json(bridge.getState());
  });

  router.put('/settings', async (req, res) => {
    try {
      await bridge.updateSettings(req.body ?? {});
      res.json(bridge.getState());
    } catch (error) {
      handleError(res, error);
    }
  });

  router.post('/test', async (req, res) => {
    try {
      res.json(await bridge.testMessage(req.body ?? {}));
    } catch (error) {
      handleError(res, error);
    }
  });

  // @req FR-DEC-024 AC-1
  router.post('/activity', (_req, res) => {
    activity.report();
    res.status(204).end();
  });

  // @req IR-TGS-001 AC-1 AC-2
  // @req SEC-TGS-001 AC-5
  router.get('/session-chat', (_req, res) => {
    res.json(sessionChat.getState());
  });

  router.put('/session-chat', async (req, res) => {
    try {
      await sessionChat.updateSettings(req.body ?? {});
      res.json(sessionChat.getState());
    } catch (error) {
      handleError(res, error);
    }
  });

  return router;
}
