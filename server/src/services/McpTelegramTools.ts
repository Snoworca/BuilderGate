// FR-TGS-005: buildergate.telegram.send, the report of the calling session to the user's Telegram chat.
import type { TelegramReportRefusal, TelegramSessionChat } from './telegramSession/TelegramSessionChat.js';
import { TELEGRAM_REPORT_TOOL } from './telegramSession/telegramSessionMessage.js';

type Rec = Record<string, unknown>;

export type McpTelegramControl = Pick<TelegramSessionChat, 'report'>;

export const MCP_TELEGRAM_SEND_TOOL = TELEGRAM_REPORT_TOOL;

export const MCP_TELEGRAM_SEND_SCHEMA: Rec = {
  type: 'object',
  properties: {
    text: { type: 'string', minLength: 1, description: 'Plain text; markup is shown as typed. What matters first: the start is shown, a long rest is folded, and what does not fit in one message is cut.' },
    replyTo: { type: 'string', description: 'The replyTo value given with a text from Telegram, when this answers it. Leave it out for a report of your own.' },
  },
  required: ['text'],
  additionalProperties: false,
};

export const MCP_TELEGRAM_SEND_DESCRIPTION = 'Send a message from your session to the user\'s phone (Telegram). Use it to answer a text that came from Telegram, or when the user asked to be told there. '
  + 'Keep it short, and put no secrets, personal data or source code in it: it passes through Telegram\'s servers. '
  + 'Works only when the user turned it on and allowed your session in BuilderGate; at most 10 a minute.';

const REFUSALS: Readonly<Record<TelegramReportRefusal, string>> = {
  TELEGRAM_SESSION_CHAT_OFF: 'The user has not turned on working with sessions from Telegram. Answer in this session instead.',
  TELEGRAM_SESSION_NOT_ALLOWED: 'The user has not allowed this session to use Telegram. Answer in this session instead.',
  TELEGRAM_NOT_CONNECTED: 'Telegram is not connected right now. Nothing was sent.',
  TELEGRAM_RATE_LIMITED: 'A session may send 10 messages a minute. Nothing was sent; put what is left into one message later.',
  TELEGRAM_TEXT_EMPTY: 'The text is empty. Nothing was sent.',
  TELEGRAM_SEND_FAILED: 'Telegram did not take the message, or did not answer. Do not send it again and again.',
};

// @req FR-TGS-005 AC-1 AC-2 AC-3 AC-4 AC-6
// @req SEC-TGS-001 AC-5
/** The session is the one the connection is bound to, never one named in the arguments. */
export async function callMcpTelegramSendTool(control: McpTelegramControl | undefined, actor: Rec, args: Rec): Promise<Rec> {
  if (!Array.isArray(actor.scopes) || !actor.scopes.includes('mcp:status.write')) return { ok: false, code: 'INVALID_SCOPE' };
  if (typeof actor.sessionKey !== 'string' || actor.sessionKey === '') {
    return { ok: false, code: 'UNBOUND_ACTOR', message: 'This MCP connection is not bound to a session, and a report goes out under the name of one.' };
  }
  if (typeof args.text !== 'string') return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { text: 'must be text' } };
  if (!control) return { ok: false, code: 'MCP_TELEGRAM_CONTROL_UNAVAILABLE' };
  const result = await control.report(actor.sessionKey, { text: args.text, replyTo: typeof args.replyTo === 'string' ? args.replyTo : undefined });
  return result.ok ? result : { ...result, message: REFUSALS[result.code] };
}
