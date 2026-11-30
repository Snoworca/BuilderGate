// FR-MSG-017 AC-4: a room whose log survived but which rooms.json no longer lists (a power failure
// during a save zeroed the file on 2026-11-30) is rebuilt by replaying its log in sequence order.
// The first message is the creator's; `host-moved` moves the storage PC. People come from the
// invited/joined/left/removed/declined events. Sessions are only partly in the log — the ones a
// room was created or joined with leave no `session-added` line — so they are also taken from what
// the log shows of them: agent senders, mention targets and, on the host, the sessions a receipt
// names. A member gets the whole room from the host at its next sync; a host adopts each member's
// own sessions at that member's first sync (`meta.rebuiltFrom`, see RoomService.peerSync).
import type { ReceiptEntry, RoomMeta, RoomRecord } from './roomStore.js';
import { DEFAULT_HOLD_LIMIT, sameNode, type Room, type RoomMessage, type RoomPerson, type RoomSession } from './types.js';

const PASTED_KEEP = 2_000;

export function rebuiltRoomName(roomId: string): string {
  return `Recovered room ${roomId.slice(3, 9)}`;
}

export function rebuildRoomFromLog(
  roomId: string,
  log: RoomMessage[],
  self: string,
  options: {
    sessionName?: (node: string, sessionKey: string) => string | undefined;
    receipts?: Record<string, ReceiptEntry>;
  } = {},
): RoomRecord | null {
  const ordered = log.filter((message) => typeof message.seq === 'number').sort((a, b) => a.seq! - b.seq!);
  const first = ordered[0];
  if (!first) return null;
  let createdBy = first.from.node;
  let hostNode = createdBy;
  let people: RoomPerson[] = [{ node: createdBy, joinedAt: first.at, state: 'joined' }];
  let sessions: RoomSession[] = [];
  // FR-MSG-020 AC-9: people removed from the room stay refused by the storage PC until invited again.
  let refused: string[] = [];
  const person = (node: string) => people.find((candidate) => sameNode(candidate.node, node));
  const drop = (node: string) => {
    people = people.filter((candidate) => !sameNode(candidate.node, node));
    sessions = sessions.filter((session) => !sameNode(session.node, node));
  };
  const addSession = (id: string) => {
    const separator = id.indexOf('::');
    if (separator <= 0 || sessions.some((session) => session.id === id)) return;
    const node = id.slice(0, separator);
    const sessionKey = id.slice(separator + 2);
    if (!sessionKey || person(node)?.state !== 'joined') return;
    const name = options.sessionName?.(node, sessionKey) ?? sessionKey;
    sessions.push({ id, node, sessionKey, name, enter: true, pasteAll: false, agent: null });
  };

  for (const message of ordered) {
    if (message.from.kind !== 'system' && message.from.sessionKey) addSession(`${message.from.node}::${message.from.sessionKey}`);
    for (const target of message.to) addSession(target);
    const receipt = options.receipts?.[String(message.seq)];
    for (const id of [...(receipt?.sessions ?? []), ...Object.keys(receipt?.skippedBy ?? {})]) addSession(id);

    const system = message.system;
    if (!system) continue;
    const { event, actor, subject } = system;
    switch (event) {
      case 'invited':
        if (subject) refused = refused.filter((node) => !sameNode(node, subject));
        if (subject && !person(subject)) people.push({ node: subject, ...(actor ? { invitedBy: actor } : {}), joinedAt: message.at, state: 'invited' });
        break;
      case 'joined': {
        if (!actor) break;
        const found = person(actor);
        if (found) Object.assign(found, { state: 'joined', joinedAt: message.at });
        else people.push({ node: actor, joinedAt: message.at, state: 'joined' });
        break;
      }
      case 'left':
      case 'removed': {
        const who = subject ?? actor;
        if (who) drop(who);
        if (event === 'removed' && who && !refused.some((node) => sameNode(node, who))) refused.push(who);
        break;
      }
      case 'declined':
        if (actor) drop(actor);
        break;
      case 'session-added':
        if (subject) addSession(subject);
        break;
      case 'session-removed':
        if (subject) sessions = sessions.filter((session) => session.id !== subject);
        break;
      case 'host-moved':
        if (subject) hostNode = subject;
        break;
      case 'continued':
        // RoomService.continueRoom copies the old log as it was, then the PC that continued the
        // room becomes its creator and host, invites the old members again and keeps only its own
        // live sessions. The copied lines before this one describe the old room.
        if (!actor) break;
        createdBy = actor;
        hostNode = actor;
        people = [
          { node: actor, joinedAt: message.at, state: 'joined' },
          ...people.filter((candidate) => candidate.state === 'joined' && !sameNode(candidate.node, actor))
            .map((candidate) => ({ node: candidate.node, invitedBy: actor, joinedAt: message.at, state: 'invited' as const })),
        ];
        sessions = sessions.filter((session) => sameNode(session.node, actor));
        refused = [];
        break;
      default:
        break;
    }
  }

  const lastSeq = ordered[ordered.length - 1]!.seq!;
  const member = person(self)?.state === 'joined';
  const isHost = sameNode(hostNode, self);
  const waitFor = isHost
    ? people.filter((candidate) => candidate.state === 'joined' && !sameNode(candidate.node, self)).map((candidate) => candidate.node)
    : [hostNode];
  const room: Room = {
    id: roomId,
    name: rebuiltRoomName(roomId),
    hostNode,
    createdBy,
    createdAt: first.at,
    settings: { invitePolicy: 'auto', holdLimit: DEFAULT_HOLD_LIMIT },
    people,
    sessions,
    agentRun: 0,
    held: false,
    lastSeq,
  };
  const meta: RoomMeta = {
    readSeq: lastSeq,
    mySeq: lastSeq,
    pasted: ordered.map((message) => message.clientMsgId).slice(-PASTED_KEEP),
    greeted: sessions.filter((session) => sameNode(session.node, self)).map((session) => session.sessionKey),
    pendingInvites: [],
    ...(member ? {} : { left: true }),
    ...(member && waitFor.length > 0 ? { rebuiltFrom: waitFor } : {}),
    ...(isHost && refused.length > 0 ? { refused } : {}),
  };
  return { room, meta };
}
