// SEC-DEC-004: the agent HTML background frame on the window side. The server builds the document; this side picks the
// blocked or the allowed one, keeps the user's choice to always allow scripts, and reads the height the frame reports.
import { createDecisionStoredFlag } from './decisionStoredFlag.ts';

// @req SEC-DEC-004 AC-1
/** An opaque origin: scripts and new tabs, and nothing that reaches the app, its storage or its navigation. */
export const DECISION_HTML_FRAME_SANDBOX = 'allow-scripts allow-popups allow-popups-to-escape-sandbox';

// @req SEC-DEC-004 AC-9
export const DECISION_HTML_FRAME_MAX_HEIGHT = 20_000;

// @req SEC-DEC-004 AC-7 AC-8
/** Always allow: one value for the whole browser, missing, invalid or blocked meaning ask each time. */
export const decisionHtmlScriptsAlways = createDecisionStoredFlag('buildergate.decision.htmlScripts');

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
