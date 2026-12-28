// @req FR-MSG-031 AC-1 AC-2 AC-3 AC-5 AC-6 FR-MSG-035 AC-3 AC-4 AC-5 AC-6 SEC-MSG-001 AC-1 AC-4 AC-5 AC-6
// @req FR-MSG-039 AC-2 AC-7 AC-8
// The room file routes (contract §9, §12). Mounted at /api/messenger behind the login: the upload (one file per request, raw
// bytes), the file address a message carries, and the one-use link a browser needs because a link carries no login header.
// The link route itself (/api/messenger/file-links/:token) is mounted before the login: the token is the permission.
import { Router, type Request, type Response } from 'express';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { DownloadTokenStore } from '../services/DownloadTokenStore.js';
import type { OpenedRoomFile, RoomService } from '../services/messenger/roomService.js';
import type { Attachment } from '../services/messenger/types.js';
import type { HtmlViewTokenStore } from '../services/HtmlViewTokenStore.js';
import { DECISION_VIEW_MAX_BYTES, isDecisionExport, isDecisionFileName } from '../services/messenger/attachments.js';
import { parseDecisionResultText } from '../services/decision/decisionResultCodec.js';
import { DECISION_SEND_ACTION_MARK, decisionResultFileName } from '../services/decision/decisionExportForm.js';
import { AppError } from '../utils/errors.js';
import { HTML_VIEW_BLOB_PATH, userOf } from './htmlViewRoutes.js';
import { contentDisposition } from './downloadRoutes.js';
import { handleMessengerRequest, messengerReply } from './messengerRoutes.js';

type Rec = Record<string, unknown>;

/** A messenger refusal; its codes are worded by the messenger catalog (messengerErrors.ts), not the REST error table. */
const refusal = (code: string): Rec => ({ ok: false, code });

/** @req FR-MSG-031 AC-3 */
export const MESSENGER_UPLOADS_MAX = 6;

export interface MessengerFileRoutesDeps {
  rooms: Pick<RoomService, 'uploadFile' | 'openRoomFile' | 'roomFile' | 'postFromUi'>;
  tokens: DownloadTokenStore;
  /** @req FR-MSG-039 AC-2: where a decision file's view token is issued; without it the route answers NOT_A_DECISION_FILE. */
  htmlViews?: Pick<HtmlViewTokenStore, 'beginIssue'>;
}

/** @req FR-MSG-039 AC-7: only the form script of a current export carries this mark; an older file has no send action. */
const SEND_ACTION_MARK = Buffer.from(DECISION_SEND_ACTION_MARK, 'utf8');

/** @req FR-MSG-039 AC-2: the bytes of an opened room file of at most DECISION_VIEW_MAX_BYTES, or null when it is larger. */
async function smallFileBytes(file: OpenedRoomFile): Promise<Buffer | null> {
  if (file.size > DECISION_VIEW_MAX_BYTES) return null;
  const parts: Buffer[] = [];
  for await (const chunk of file.read()) parts.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(parts);
}

/** @req SEC-MSG-001 AC-4 AC-5 AC-6: never sniffed, never cached, never active; inline only for a sniffed image. */
async function sendFile(res: Response, opened: OpenedRoomFile, inline: boolean): Promise<void> {
  const image = inline && opened.attachment.kind === 'image';
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader('Content-Type', image ? opened.attachment.mime : 'application/octet-stream');
  const disposition = contentDisposition(opened.attachment.name);
  res.setHeader('Content-Disposition', image ? disposition.replace(/^attachment/u, 'inline') : disposition);
  res.setHeader('Content-Length', String(opened.size));
  try {
    await pipeline(opened.read(), res);
  } finally {
    opened.release();
  }
}

async function serveRoomFile(rooms: MessengerFileRoutesDeps['rooms'], res: Response, roomId: string, fileId: string, inline: boolean): Promise<void> {
  const opened = await rooms.openRoomFile(roomId, fileId);
  if (opened.ok !== true) {
    messengerReply(res, opened);
    return;
  }
  await sendFile(res, opened as unknown as OpenedRoomFile, inline);
}

function declaredBytes(req: Request): number | undefined {
  const header = req.headers['content-length'];
  const value = typeof header === 'string' && /^\d+$/u.test(header) ? Number(header) : NaN;
  return Number.isSafeInteger(value) ? value : undefined;
}

function failed(error: unknown, res: Response): void {
  console.error('[Messenger] File request failed:', error instanceof Error ? error.message : error);
  if (!res.headersSent) res.status(500).json(refusal('INTERNAL_ERROR'));
  else res.destroy();
}

/** A route that issues a token. When the login ended meanwhile it answers the 401 the login itself would. @req SEC-BGSTAB-008 AC-7 */
function tokenRoute(work: (req: Request) => Promise<Rec>) {
  return async (req: Request, res: Response) => {
    try {
      messengerReply(res, await work(req));
    } catch (error) {
      if (error instanceof AppError) res.status(error.statusCode).json(refusal(error.code));
      else failed(error, res);
    }
  };
}

export function createMessengerFileRoutes(deps: MessengerFileRoutesDeps): Router {
  const router = Router();
  const { rooms, tokens } = deps;
  /** Uploads running now; a counter, read and changed in one synchronous step. */
  let uploads = 0;

  // @req FR-MSG-031 AC-1 AC-2 AC-3 AC-5 AC-6: raw bytes, one file, streamed into the store.
  router.put('/rooms/:id/files', async (req, res) => {
    if (uploads >= MESSENGER_UPLOADS_MAX) {
      res.setHeader('Connection', 'close');
      messengerReply(res, refusal('TOO_MANY_UPLOADS'));
      return;
    }
    uploads += 1;
    try {
      const declared = declaredBytes(req);
      const result = await rooms.uploadFile(req.params.id, req, declared === undefined ? {} : { declaredBytes: declared });
      // A refused body is not read: the connection closes instead of draining it.
      if (result.ok !== true && !req.complete) res.setHeader('Connection', 'close');
      messengerReply(res, result);
    } catch (error) {
      failed(error, res);
    } finally {
      uploads -= 1;
    }
  });

  // @req FR-MSG-035 AC-3: the address the message carries, for a logged-in member.
  router.get('/rooms/:id/files/:fileId', async (req, res) => {
    try {
      await serveRoomFile(rooms, res, req.params.id, req.params.fileId, req.query.inline === '1');
    } catch (error) {
      failed(error, res);
    }
  });

  // @req FR-MSG-035 AC-4 AC-6: a one-use 60 s link, only for a file that is here.
  router.post('/rooms/:id/files/:fileId/link', tokenRoute(async (req) => {
    const issue = tokens.beginIssue();
    const roomId = req.params.id as string;
    const fileId = req.params.fileId as string;
    const found = await rooms.roomFile(roomId, fileId);
    if (found.ok !== true) return found;
    // @req FR-MSG-036 AC-5 IR-MSG-001 AC-6 AC-9: roomFile fetched a missing file first; what is still missing says why.
    if (typeof found.refusal === 'string') return refusal(found.refusal);
    const name = (found.attachment as Attachment).name;
    const token = issue({ kind: 'room-file', roomId, fileId, name, inline: req.query.inline === '1' });
    return { ok: true, url: `/api/messenger/file-links/${token}` } as Rec;
  }));

  // @req FR-MSG-039 AC-2 AC-7: a view token only for a decision export of this room; canSend tells the window which way the result returns.
  router.post('/rooms/:id/files/:fileId/html-view', tokenRoute(async (req) => {
    const issue = deps.htmlViews?.beginIssue();
    const roomId = req.params.id as string;
    const fileId = req.params.fileId as string;
    const opened = await rooms.openRoomFile(roomId, fileId);
    if (opened.ok !== true) return opened;
    const file = opened as unknown as OpenedRoomFile;
    try {
      const name = file.attachment.name;
      const bytes = isDecisionFileName(name) && issue ? await smallFileBytes(file) : null;
      if (bytes === null || !issue || !isDecisionExport(name, bytes)) return refusal('NOT_A_DECISION_FILE');
      const token = issue({ kind: 'blob', userId: userOf(req), roomId, id: fileId }, req);
      return { ok: true, token, url: `/api/html-view/${token}/${HTML_VIEW_BLOB_PATH}`, canSend: bytes.includes(SEND_ACTION_MARK) } as Rec;
    } finally {
      file.release();
    }
  }));

  // @req FR-MSG-039 AC-8: the result from the window is untrusted: the one parser judges it before it becomes a file and a message.
  router.post('/rooms/:id/decision-result', handleMessengerRequest(async (req) => {
    const roomId = req.params.id as string;
    const body = (req.body ?? {}) as Rec;
    const parsed = parseDecisionResultText(body.text);
    if (!parsed.ok) return { ok: false, code: parsed.code, reason: parsed.reason } as Rec;
    const bytes = Buffer.from(body.text as string, 'utf8');
    const stored = await rooms.uploadFile(roomId, Readable.from([bytes]), { declaredBytes: bytes.length });
    if (stored.ok !== true) return stored;
    const name = decisionResultFileName(parsed.result.id, parsed.result.by);
    return await rooms.postFromUi(roomId, '', { clientMsgId: body.clientMsgId, attachments: [{ id: stored.id, name }] }) as unknown as Rec;
  }));

  return router;
}

/** @req FR-MSG-035 AC-4: spends a link token once; mounted without the login. */
export function createMessengerFileLinkRoutes(deps: MessengerFileRoutesDeps): Router {
  const router = Router();
  router.get('/:token', async (req, res) => {
    try {
      const target = deps.tokens.consume(req.params.token);
      if (target?.kind !== 'room-file') {
        messengerReply(res, refusal('LINK_NOT_FOUND'));
        return;
      }
      await serveRoomFile(deps.rooms, res, target.roomId, target.fileId, target.inline);
    } catch (error) {
      failed(error, res);
    }
  });
  return router;
}
