// FR-TGS-005, FR-TGS-007: buildergate.telegram.send, the report of the calling session to the user's Telegram chat.
import type { TelegramReportRefusal, TelegramReportResult, TelegramSessionChat } from './telegramSession/TelegramSessionChat.js';
import type { SentFileRefusal } from './telegramSession/telegramSessionFiles.js';
import { TELEGRAM_REPORT_TOOL } from './telegramSession/telegramSessionMessage.js';

type Rec = Record<string, unknown>;

export type McpTelegramControl = Pick<TelegramSessionChat, 'report'>;

export const MCP_TELEGRAM_SEND_TOOL = TELEGRAM_REPORT_TOOL;

const FILES_AT_ONCE = 5;

export const MCP_TELEGRAM_SEND_SCHEMA: Rec = {
  type: 'object',
  properties: {
    text: { type: 'string', minLength: 1, description: 'Plain text; markup is shown as typed. What matters first: the start is shown, a long rest is folded, and what does not fit in one message is cut.' },
    replyTo: { type: 'string', description: 'The replyTo value given with a text from Telegram, when this answers it. Leave it out for a report of your own.' },
    files: {
      type: 'array', items: { type: 'string', minLength: 1 }, minItems: 1, maxItems: FILES_AT_ONCE,
      description: 'Paths of files in your session folder, sent after the text: html, pdf, png, jpg, webp, gif, svg, md, txt, csv, docx, xlsx or pptx, up to 50 MB each.',
    },
  },
  required: ['text'],
  additionalProperties: false,
};

export const MCP_TELEGRAM_SEND_DESCRIPTION = 'Send a message from your session to the user\'s phone (Telegram). Use it to answer a text that came from Telegram, or when the user asked to be told there. '
  + 'Keep it short, and put no secrets, personal data or source code in it: it passes through Telegram\'s servers. '
  + 'It can carry files. Make HTML one single file with its pictures and styles inside, or it does not show on a phone. Put no secrets, personal data or source code in it. '
  + 'The inside of a PDF or an Office file is not checked, so look for them yourself. '
  + 'All together it takes at most 50 seconds. If your call got no answer in time, the text and the files may have arrived: do not call again before you ask the user what did. '
  + 'Works only when the user turned it on and allowed your session in BuilderGate; at most 10 texts and files a minute.';

const REFUSALS: Readonly<Record<TelegramReportRefusal, string>> = {
  TELEGRAM_SESSION_CHAT_OFF: 'The user has not turned on working with sessions from Telegram. Answer in this session instead.',
  TELEGRAM_SESSION_NOT_ALLOWED: 'The user has not allowed this session to use Telegram. Answer in this session instead.',
  TELEGRAM_NOT_CONNECTED: 'Telegram is not connected right now. Nothing was sent.',
  TELEGRAM_RATE_LIMITED: 'At most 10 texts and files can be sent in a minute. Nothing was sent; put what is left into one message later.',
  TELEGRAM_TEXT_EMPTY: 'The text is empty. Nothing was sent.',
  TELEGRAM_SEND_FAILED: 'Telegram did not take the message. Nothing was sent. Do not send it again and again.',
  TELEGRAM_SEND_UNSURE: 'Telegram gave no clear answer, so the text may have arrived; files were not sent. Ask the user before you send it again.',
  TELEGRAM_FILES_OFF: 'Sending files is off. Nothing was sent. Send the text without files, and say where the files are.',
};

const FILE_REFUSALS: Readonly<Record<SentFileRefusal, string>> = {
  TYPE: 'this type cannot be sent. Nothing was sent. Make a PDF, an HTML or a picture of it, without source code.',
  OUTSIDE: 'outside the work folder, or a blocked path. Nothing was sent. Do not look for another way to send it.',
  TOO_LARGE: 'over 50 MB. Nothing was sent. Make it smaller.',
  PRIVATE_KEY: 'it contains a secret key. Nothing was sent. Take the key out, and tell the user that it was there.',
  NOT_FOUND: 'no such file in the work folder. Nothing was sent. Check the path.',
  EMPTY: 'the file is empty. Nothing was sent.',
  UNREADABLE: 'it could not be read. Nothing was sent.',
};

function whyNot(result: Extract<TelegramReportResult, { ok: false }>): string {
  if (result.code === 'TELEGRAM_FILE_REFUSED') return `${result.file}: ${FILE_REFUSALS[result.reason]}`;
  if (result.code !== 'TELEGRAM_FILES_NOT_SENT') return REFUSALS[result.code];
  const { sent, notSent, unsure = [] } = result;
  return [
    `Sent: ${['the text', ...sent].join(', ')}.`,
    ...(notSent.length > 0 ? [`Not sent: ${notSent.join(', ')}.`] : []),
    ...(unsure.length > 0 ? [`No answer, so it may have arrived: ${unsure.join(', ')}; ask the user before you send it again.`] : []),
    'Do not send again what was sent; try the rest once more later, with a short text.',
  ].join(' ');
}

// @req FR-TGS-005 AC-1 AC-2 AC-3 AC-4 AC-6
// @req FR-TGS-007 AC-1 AC-4 AC-6
// @req SEC-TGS-001 AC-5
/** The session is the one the connection is bound to, never one named in the arguments. */
export async function callMcpTelegramSendTool(control: McpTelegramControl | undefined, actor: Rec, args: Rec): Promise<Rec> {
  if (!Array.isArray(actor.scopes) || !actor.scopes.includes('mcp:status.write')) return { ok: false, code: 'INVALID_SCOPE' };
  if (typeof actor.sessionKey !== 'string' || actor.sessionKey === '') {
    return { ok: false, code: 'UNBOUND_ACTOR', message: 'This MCP connection is not bound to a session, and a report goes out under the name of one.' };
  }
  if (typeof args.text !== 'string') return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { text: 'must be text' } };
  const { files } = args;
  if (Array.isArray(files) && files.length > FILES_AT_ONCE) return { ok: false, code: 'TELEGRAM_TOO_MANY_FILES', message: `At most ${FILES_AT_ONCE} files can be sent at once. Nothing was sent.` };
  if (files !== undefined && !isPaths(files)) return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { files: `must be a list of 1 to ${FILES_AT_ONCE} paths` } };
  if (!control) return { ok: false, code: 'MCP_TELEGRAM_CONTROL_UNAVAILABLE' };
  const result = await control.report(actor.sessionKey, { text: args.text, replyTo: typeof args.replyTo === 'string' ? args.replyTo : undefined, ...(files === undefined ? {} : { files }) });
  return result.ok ? result : { ...result, message: whyNot(result) };
}

const isPaths = (files: unknown): files is string[] => Array.isArray(files) && files.length > 0 && files.every((file) => typeof file === 'string' && file !== '');
