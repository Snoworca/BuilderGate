// SEC-DEC-004: the agent HTML background frame on the window side. The server builds the document and serves it at a
// short-lived token address; this side picks the blocked or the allowed one, keeps the user's choice to always allow
// scripts, and reads the height the frame reports.
import type { DecisionBackgroundFrameResult } from './decisionModel.ts';
import { createDecisionStoredFlag } from './decisionStoredFlag.ts';

// @req SEC-DEC-004 AC-1
/** An opaque origin: scripts and new tabs, and nothing that reaches the app, its storage or its navigation. */
export const DECISION_HTML_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

// @req SEC-DEC-004 AC-9
export const DECISION_HTML_FRAME_MAX_HEIGHT = 20_000;

// @req SEC-DEC-004 AC-7 AC-8
/** Always allow: one value for the whole browser, missing, invalid or blocked meaning ask each time (never kept in memory). */
export const decisionHtmlScriptsAlways = createDecisionStoredFlag('buildergate.decision.htmlScripts', false, { rememberWhenBlocked: false });

// @req SEC-DEC-004 AC-1
/** The frame route address of one issued token. */
export function decisionFrameUrl(decisionId: string, token: string): string {
  return '/api/decision-frames/' + encodeURIComponent(decisionId) + '/' + encodeURIComponent(token);
}

// @req SEC-DEC-004 AC-1
/** The answer of the background-frame route with its tokens turned into frame addresses, or the refusal. */
export function readDecisionBackgroundFrameAnswer(decisionId: string, status: number, data: unknown, message: string): DecisionBackgroundFrameResult {
  const body = (typeof data === 'object' && data !== null ? data : {}) as { frame?: unknown; error?: { code?: unknown } };
  if (status >= 200 && status < 300 && 'frame' in body) {
    if (body.frame === null) return { ok: true, frame: null };
    const frame = body.frame as { scripted?: unknown; blocked?: unknown; allowed?: unknown };
    if (typeof frame === 'object' && frame !== null && typeof frame.blocked === 'string') {
      return {
        ok: true,
        frame: {
          scripted: frame.scripted === true,
          blocked: decisionFrameUrl(decisionId, frame.blocked),
          allowed: typeof frame.allowed === 'string' ? decisionFrameUrl(decisionId, frame.allowed) : null,
        },
      };
    }
  }
  const code = body.error?.code;
  return { ok: false, code: typeof code === 'string' ? code : 'HTTP_' + status, message };
}

// @req FR-DEC-003 AC-23
/** The HTML background of a request, or null when it has none (blank HTML counts as none), as the server reads it. */
export function decisionBackgroundHtmlOf(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return null;
  const html = (request as { backgroundHtml?: unknown }).backgroundHtml;
  return typeof html === 'string' && html.trim() !== '' ? html : null;
}

// @req SEC-DEC-004 AC-9
/** The height in a message from the frame window, clamped to 0..20,000 px; null for any other message. */
export function readDecisionHtmlHeight(event: Pick<MessageEvent, 'data' | 'source'>, frameWindow: Window | null): number | null {
  if (frameWindow === null || event.source !== frameWindow) return null;
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null) return null;
  const { type, h } = data as { type?: unknown; h?: unknown };
  if (type !== 'bgdr-html-height' || typeof h !== 'number' || !Number.isFinite(h)) return null;
  return Math.min(DECISION_HTML_FRAME_MAX_HEIGHT, Math.max(0, h));
}
