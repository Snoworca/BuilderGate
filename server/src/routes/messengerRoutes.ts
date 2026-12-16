// FR-MSG-001..013, 015, 017, 018 (contract §9): the messenger REST surface for the window, mounted at
// /api/messenger behind the JWT middleware. Contacts, codes and LAN live in messengerNetRoutes.ts
// (same prefix); /state merges their views. Every result is { ok, ... } or { ok: false, code }.
import { Router, type Request, type Response } from 'express';
import type { RoomService } from '../services/messenger/roomService.js';
import type { LabelStore } from '../services/messenger/labels.js';

type Rec = Record<string, unknown>;

export interface MessengerRoutesDeps {
  rooms: RoomService;
  net?: { contactsView(): unknown[]; requestsView(): unknown[] };
  lan?: () => { receiving: boolean; error?: string } | Promise<{ receiving: boolean; error?: string }>;
  /** FR-MSG-021: the names this server shows for rooms and people. */
  labels?: LabelStore;
}

export const MESSENGER_STATUS_BY_CODE: Readonly<Record<string, number>> = {
  ROOM_NOT_FOUND: 404,
  INVITE_NOT_FOUND: 404,
  APPROVAL_NOT_FOUND: 404,
  NOT_CREATOR: 403,
  REQUEST_NOT_FOUND: 404,
  JOIN_CARD_NOT_FOUND: 404,
  ROOM_NOT_PUBLIC: 404,
  HOST_OFFLINE: 409,
  TARGET_OFFLINE: 409,
  // @req FR-MSG-030 AC-11 AC-16 AC-4: a second move conflicts; a store that is missing or closed for a move is retryable.
  MOVE_IN_PROGRESS: 409,
  STORAGE_UNAVAILABLE: 503,
  /** @req IR-MSG-001 AC-9: the PC that has the file is off; asked again on the next request. */
  FILE_UNAVAILABLE: 503,
  /** @req IR-MSG-001 AC-5: the PC that has the file answered with bytes that are not the file; nothing was stored. */
  FILE_HASH_MISMATCH: 502,
  STORAGE_MOVING: 503,
  // @req FR-MSG-031 AC-9: the file codes.
  FILE_TOO_LARGE: 413,
  FILE_NOT_FOUND: 404,
  FILE_NOT_ON_THIS_PC: 409,
  FILE_REMOVED: 410,
  TOO_MANY_FILES: 400,
  TOO_MANY_UPLOADS: 429,
  FILE_TOO_LARGE_FOR_ROOM: 413,
  MESSAGE_NOT_FOUND: 404,
  LINK_NOT_FOUND: 404,
};

export function messengerReply(res: Response, result: Rec): void {
  if (result.ok === false) {
    res.status(MESSENGER_STATUS_BY_CODE[String(result.code)] ?? 400).json(result);
    return;
  }
  res.json(result.ok === true ? result : { ok: true, ...result });
}

export function handleMessengerRequest(work: (req: Request) => Promise<Rec> | Rec) {
  return async (req: Request, res: Response) => {
    try {
      messengerReply(res, await work(req));
    } catch (error) {
      console.error('[Messenger] Request failed:', error instanceof Error ? error.message : error);
      res.status(500).json({ ok: false, code: 'INTERNAL_ERROR' });
    }
  };
}

function body(req: Request): Rec {
  return req.body !== null && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body as Rec : {};
}

/**
 * FR-MSG-020 AC-5: the storage PC a directory join or cancel names. Two storage PCs may list the same room id, so a body
 * without a non-empty string hostNode is refused rather than guessed; the failure is returned, not thrown.
 */
function hostNodeOf(req: Request): string | Rec {
  const hostNode = body(req).hostNode;
  if (typeof hostNode === 'string' && hostNode !== '') return hostNode;
  return { ok: false, code: 'VALIDATION_ERROR', fieldErrors: { hostNode: 'the storage PC of the row chosen' } };
}

/** Runs `action` with the parsed hostNode, or returns the VALIDATION_ERROR of hostNodeOf without calling it. */
function withHostNode<T>(req: Request, action: (hostNode: string) => T): T | Rec {
  const hostNode = hostNodeOf(req);
  return typeof hostNode === 'string' ? action(hostNode) : hostNode;
}

function numberQuery(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && value !== '' ? Number(value) : NaN;
  return Number.isFinite(parsed) ? parsed : undefined;
}

const handle = handleMessengerRequest;

export function createMessengerRoutes(deps: MessengerRoutesDeps): Router {
  const router = Router();
  const { rooms } = deps;

  router.get('/state', handle(async () => ({
    ok: true,
    ...rooms.state(),
    lan: deps.lan ? await deps.lan() : { receiving: false },
    contacts: deps.net?.contactsView() ?? [],
    requests: deps.net?.requestsView() ?? [],
    labels: deps.labels?.view() ?? { rooms: {}, people: {} },
  })));

  // @req FR-MSG-021 AC-1 AC-2 AC-4
  if (deps.labels) {
    const labels = deps.labels;
    router.put('/labels/rooms/:id', handle((req) => labels.setRoom(String(req.params.id), body(req).name)));
    router.put('/labels/people/:node', handle((req) => labels.setPerson(String(req.params.node), body(req).name)));
  }

  router.post('/rooms', handle((req) => rooms.createRoom(body(req) as Parameters<RoomService['createRoom']>[0])));
  router.get('/rooms/:id', handle((req) => rooms.getRoom(req.params.id, { before: numberQuery(req.query.before), limit: numberQuery(req.query.limit) })));
  // @req FR-MSG-024 AC-7: the web client's clientMsgId makes a retry safe (FR-MSG-025 AC-8).
  // @req FR-MSG-033 AC-12: the files of the message, uploaded before.
  // @req FR-MSG-040 AC-3: the targets the sender turned to cc.
  router.post('/rooms/:id/messages', handle((req) => rooms.postFromUi(req.params.id, body(req).text, { clientMsgId: body(req).clientMsgId, attachments: body(req).attachments, cc: body(req).cc })));
  // @req FR-MSG-031 AC-8: the sender removes a row the keeping PC refused.
  router.delete('/rooms/:id/outbox/:clientMsgId', handle((req) => rooms.discardFailed(req.params.id, req.params.clientMsgId)));
  router.post('/rooms/:id/read', handle((req) => rooms.markRead(req.params.id, body(req).seq)));
  router.post('/rooms/:id/invite', handle((req) => rooms.invite(req.params.id, body(req))));
  router.post('/rooms/:id/invite-code', handle((req) => rooms.inviteCode(req.params.id, body(req).message)));
  router.delete('/rooms/:id/members/:memberId', handle((req) => rooms.removeMember(req.params.id, req.params.memberId)));
  router.post('/rooms/:id/leave', handle((req) => rooms.leave(req.params.id)));
  router.patch('/rooms/:id/settings', handle(async (req) => {
    const result = await rooms.updateSettings(req.params.id, body(req));
    if (result.ok === false) return result;
    const view = await rooms.getRoom(req.params.id, { limit: 1 });
    return { ok: true, room: view.room };
  }));
  router.patch('/rooms/:id/sessions/:sessionKey', handle((req) => rooms.updateSession(req.params.id, req.params.sessionKey, body(req))));
  router.post('/rooms/:id/resume', handle((req) => rooms.resume(req.params.id)));
  router.post('/rooms/:id/transfer', handle((req) => rooms.transfer(req.params.id, String(body(req).node ?? ''))));
  router.post('/rooms/:id/continue', handle((req) => rooms.continueRoom(req.params.id)));
  // FR-MSG-020: the public-room directory.
  router.post('/directory/seen', handle(() => rooms.markDirectorySeen()));
  // AC-5: two storage PCs may list the same room id; the body's hostNode names the row chosen.
  router.post('/directory/:roomId/join', handle((req) => withHostNode(req, (hostNode) => rooms.joinPublic(req.params.roomId, hostNode))));
  router.post('/directory/:roomId/cancel', handle((req) => withHostNode(req, (hostNode) => rooms.cancelJoinRequest(req.params.roomId, hostNode))));
  router.post('/rooms/:id/join-notice/dismiss', handle((req) => rooms.dismissJoinNotice(req.params.id)));
  // FR-MSG-018: the join contacts dialog, its per-person Retry, the room notice and the acceptance cards.
  router.post('/rooms/:id/join-contacts', handle((req) => rooms.answerJoinContacts(req.params.id, body(req).action)));
  router.post('/rooms/:id/join-contacts/notice/dismiss', handle((req) => rooms.dismissJoinContactsNotice(req.params.id)));
  router.post('/rooms/:id/join-contacts/:node/retry', handle((req) => rooms.retryJoinContact(req.params.id, req.params.node)));
  router.post('/join-cards/:node/accept', handle((req) => rooms.decideJoinCard(req.params.node, true)));
  router.post('/join-cards/:node/decline', handle((req) => rooms.decideJoinCard(req.params.node, false)));
  router.post('/invites/:id/accept', handle((req) => rooms.acceptInvite(req.params.id, body(req))));
  router.post('/invites/:id/decline', handle((req) => rooms.declineInvite(req.params.id)));
  router.post('/approvals/:id', handle((req) => rooms.decideApproval(req.params.id, body(req).approve === true)));
  // @req FR-MSG-026 AC-3 AC-4: the messenger settings (data/messenger/settings.json), one writer.
  router.get('/settings', handle(() => rooms.settingsView()));
  // @req FR-MSG-026 AC-2: the settings owner judges the raw body, so a body that is not an object is refused, not read as {}.
  router.patch('/settings', handle((req) => rooms.patchSettings(req.body)));
  // @req FR-MSG-030 AC-16: try the configured directories again after storage-unavailable.
  router.post('/settings/storage/retry', handle(() => rooms.retryStorage()));
  router.get('/search', handle((req) => rooms.search(typeof req.query.q === 'string' ? req.query.q : '')));

  return router;
}
