// Test harness: BuilderGate servers in one process, linked through a fake peer transport that
// dispatches buildergate.room.peer.* exactly like the peer link does (actor 'mcp-peer').
import { createMemoryRoomStore, type RoomStore } from './roomStore.js';
import { createRoomService, HOST_ANSWER_WAIT_MS, type RoomService } from './roomService.js';
import { callRoomPeerTool } from './roomPeerTools.js';
import { createMemoryBlobFs, type MemoryBlobFs } from './blobFsMemory.js';
import { createBlobStore, type BlobStore } from './blobStore.js';
import type { AgentPresence } from '../sessionBoard/agentPresence.js';
import type { RoomServiceDeps, RoomStoragePort } from './roomService.js';
import { PEER_MAX_FRAME_BYTES } from '../peer/peerWsTransport.js';
import { createFileGrants, type FileGrants } from './fileGrant.js';
import { answerRoomFileRequest, type FileHttpGet } from './fileHttp.js';
import path from 'node:path';
import type { AgentFileHost } from './agentFiles.js';
import { isPathBlocked } from '../../utils/pathValidator.js';

type Rec = Record<string, unknown>;

export interface FakeServer {
  name: string;
  svc: RoomService;
  store: RoomStore;
  pastes: Array<{ sessionKey: string; text: string; submit: boolean }>;
  sessions: Array<{ sessionKey: string; name: string; agent: { kind: string; status: string } | null }>;
  /** @req FR-MSG-004 AC-1 AC-6: what a fresh look says of a session; by default what `sessions` shows. */
  presence: Map<string, AgentPresence>;
  /** @req FR-MSG-004 AC-1: the sessions looked at for typing, in order. */
  looks: string[];
  webhooks: string[];
  notes: Array<{ roomId?: string; reason: string }>;
  roomLinks: Array<{ hostNode: string; token: string }>;
  dropped: string[];
  revoked: Array<{ roomId: string; node: string }>;
  tickets: Array<{ roomId: string; invitee: string }>;
  /** Room keys this server gave out: node → rooms. */
  roomKeys: Map<string, string[]>;
  /** Pastes into these sessions fail. */
  failPaste: Set<string>;
  /** Pastes into these sessions answer this refusal (e.g. PASTE_MULTILINE_UNSUPPORTED). */
  refusePaste: Map<string, string>;
  /** Sessions whose program set DECSET 2004; others refuse multi-line text like buildRoomPaste. */
  bracketed: Set<string>;
  /** Real milliseconds one paste takes (text + Enter delay); 0 = at once. */
  pasteMs: number;
  /** Every wait the service asked for through deps.sleep. */
  sleeps: number[];
  /**
   * FR-MSG-024 AC-4, AC-5: the member's wait for the keeping PC's answer (HOST_ANSWER_WAIT_MS) is held here until
   * FakeNetwork.endHostWaits, so a post answers first, as on a working link; other waits end at once.
   */
  hostWaits: Array<() => void>;
  /** What ensureRoomLink answers (default ok). */
  roomLinkResult: Record<string, unknown>;
  /** LAN receiving: off means connectInfo() has no addresses. */
  lanOn: boolean;
  /** Every event the service logged. */
  logs: Rec[];
  /** Awaited before each paste is answered — holds a paste in flight, or changes the world mid-batch, without real time. */
  beforePaste: ((sessionKey: string, text: string) => void | Promise<void>) | null;
  /** How far this server's wall clock runs ahead of the shared clock (negative: behind); 0 by default. */
  clockSkewMs: number;
  /** FR-MSG-018: nodes this server consented to have as contacts (lower-cased), as contacts.ts keeps them. */
  consents: Set<string>;
  /** FR-MSG-018 AC-14: contacts the user removed. */
  removed: string[];
  /** FR-MSG-018: every addParticipantContact call, in order. */
  participantAdds: string[];
  /** FR-MSG-018: relay codes this server made, in order. */
  codes: string[];
  /** FR-MSG-018: codes this server redeemed, in order. */
  redeemed: string[];
  /** FR-MSG-018: 'connect' makes a redeemed code a connected contact at once; 'pending' never connects. */
  redeemOutcome: 'connect' | 'pending';
  /** FR-MSG-018 AC-7: why the link to a node fails, as contacts.ts linkFailure reports it. */
  linkErrors: Map<string, string>;
  /** FR-MSG-018 AC-7: relayed contact links withdrawn after a failure. */
  withdrawn: string[];
  /** FR-MSG-018: nodes whose addParticipantContact is refused with this code (e.g. PEER_HAS_MCP_LINK), as contacts.ts does. */
  participantAddRefusals: Map<string, string>;
  /** @req FR-MSG-031 FR-MSG-035: this server's file store, on a memory disk, when it was added with { files: true }. */
  files?: BlobStore;
  blobFs?: MemoryBlobFs;
  /** @req SEC-MSG-002 AC-2: this server's file grants, on the shared clock. */
  grants: FileGrants;
  /** @req IR-MSG-001 AC-1: the LAN listener's protocol; with http the grant offers no address. */
  lanProtocol: 'https' | 'http';
  /** @req FR-MSG-029: the storage limit of this server's file store, read at each removal. */
  storageLimitBytes: number;
  /** @req FR-MSG-037 FR-MSG-038: session key → working folder on this server's memory disk (servers added with { files: true }). */
  agentFolders: Map<string, string>;
  /** @req FR-MSG-038 AC-1: sessions that run in WSL while the server runs on Windows. */
  wslSessions: Set<string>;
}

/** @req SEC-MSG-002 AC-2 IR-MSG-001 AC-4: the file grants and HTTP getter of a test server that reaches no other server. */
export function standaloneFileTransfer(now: () => number): Pick<RoomServiceDeps, 'grants' | 'httpGet'> {
  return {
    grants: createFileGrants({ secret: () => Buffer.alloc(32, 1), now }),
    httpGet: async () => ({ ok: false, code: 'FILE_HTTP_UNREACHABLE' }),
  };
}

export class FakeNetwork {
  readonly servers = new Map<string, FakeServer>();
  readonly online = new Set<string>();
  readonly links = new Set<string>();
  clock = new Date(2026, 10, 7, 10, 0, 0).getTime();
  calls: Array<{ from: string; to: string; tool: string; args: Rec }> = [];
  /** Calls of these tools fail as if the link were down. */
  readonly dropTools = new Set<string>();
  /** Calls of these tools are answered with this code, as a server on an older build answers UNKNOWN_TOOL. */
  readonly refuseTools = new Map<string, string>();
  /** @req IR-MSG-001 AC-4: the https addresses of these servers do not answer. */
  readonly httpDown = new Set<string>();
  /** @req IR-MSG-001 AC-4: every request of the injected HTTP getter, by asking server, address and offset. */
  httpCalls: Array<{ from: string; to: string; url: string; offset: number }> = [];
  /** FR-MSG-024: calls this picks wait, unanswered, until releaseHeld — a half-dead link. */
  hold: ((call: { from: string; to: string; tool: string }) => boolean) | null = null;
  private readonly heldCalls: Array<(answer: boolean) => void> = [];

  /** How many picked calls are waiting now. */
  get heldCount(): number {
    return this.heldCalls.length;
  }

  /** Answers the waiting calls: true goes on as if nothing happened, false times out (PEER_CALL_TIMEOUT). */
  releaseHeld(answer: boolean): void {
    for (const resume of this.heldCalls.splice(0)) resume(answer);
  }

  /** Ends the member's wait for the keeping PC's answer on `name`; answers how many waits ended. */
  endHostWaits(name: string): number {
    const waits = this.servers.get(name)?.hostWaits.splice(0) ?? [];
    for (const end of waits) end();
    return waits.length;
  }
  /** FR-MSG-018 AC-5: when each relay code stops working (shared clock), as the 20-second pairing token in keys.ts does. */
  readonly codeExpiry = new Map<string, number>();

  link(a: string, b: string): void {
    this.links.add([a, b].sort().join('|'));
  }

  connected(a: string, b: string): boolean {
    return this.online.has(a) && this.online.has(b) && this.links.has([a, b].sort().join('|'));
  }

  contact(a: string, b: string): boolean {
    return this.contacts.has([a, b].sort().join('|'));
  }

  readonly contacts = new Set<string>();

  befriend(a: string, b: string): void {
    this.contacts.add([a, b].sort().join('|'));
    this.link(a, b);
  }

  async add(
    name: string,
    sessions: Array<{ sessionKey: string; name: string; agent?: { kind: string; status: string } | null }>,
    store = createMemoryRoomStore(),
    options: { files?: boolean; agentFolders?: Record<string, string> } = {},
  ): Promise<FakeServer> {
    const server: FakeServer = {
      name, store, pastes: [], presence: new Map(), looks: [], webhooks: [], notes: [], roomLinks: [], dropped: [], revoked: [], tickets: [],
      roomKeys: new Map(), failPaste: new Set(), refusePaste: new Map(), bracketed: new Set(), pasteMs: 0, sleeps: [], hostWaits: [], roomLinkResult: { ok: true }, lanOn: true, logs: [], beforePaste: null, clockSkewMs: 0,
      consents: new Set(), removed: [], participantAdds: [], codes: [], redeemed: [], redeemOutcome: 'connect', linkErrors: new Map(), withdrawn: [], participantAddRefusals: new Map(),
      sessions: sessions.map((s) => ({ agent: { kind: 'claude', status: 'ready' }, ...s })),
      svc: undefined as unknown as RoomService,
      grants: createFileGrants({ secret: () => Buffer.alloc(32, name.length + 1), now: () => this.clock }),
      lanProtocol: 'https', storageLimitBytes: 1_073_741_824,
      agentFolders: new Map(Object.entries(options.agentFolders ?? {}).map(([key, folder]) => [key, path.resolve(folder)])),
      wslSessions: new Set(),
    };
    let ids = 0;
    const storage = options.files ? await this.fileStorage(name, server) : undefined;
    server.svc = createRoomService({
      ...(storage ? { storage, agentFiles: this.agentHost(server) } : {}),
      grants: server.grants,
      httpGet: this.httpGetFor(name),
      store,
      transport: {
        nodeName: () => name,
        isConnected: (node) => this.connected(name, node),
        call: async (node, tool, args) => {
          this.calls.push({ from: name, to: node, tool, args: JSON.parse(JSON.stringify(args)) as Rec });
          if (!this.servers.has(node)) return { ok: false, code: 'PEER_NOT_FOUND', peer: node };
          // FR-MSG-032 AC-8: the receiver closes a link that carries a frame over the bound, so the call is lost.
          if (Buffer.byteLength(JSON.stringify(args)) > PEER_MAX_FRAME_BYTES) return { ok: false, code: 'PEER_DISCONNECTED', peer: node };
          if (!this.connected(name, node) || this.dropTools.has(tool)) return { ok: false, code: 'PEER_DISCONNECTED', peer: node };
          const refusal = this.refuseTools.get(tool);
          if (refusal !== undefined) return { ok: false, code: refusal };
          if (this.hold?.({ from: name, to: node, tool })) {
            const answer = await new Promise<boolean>((resume) => { this.heldCalls.push(resume); });
            if (!answer) return { ok: false, code: 'PEER_CALL_TIMEOUT', peer: node };
          }
          const target = this.servers.get(node)!;
          const actor = { type: 'mcp-peer', peer: name, scopes: ['mcp:room'] };
          return JSON.parse(JSON.stringify(await callRoomPeerTool(target.svc, tool, JSON.parse(JSON.stringify(args)) as Rec, actor))) as Rec;
        },
      },
      sessions: {
        list: () => server.sessions,
        agentForTyping: (sessionKey) => {
          server.looks.push(sessionKey);
          return server.presence.get(sessionKey) ?? (server.sessions.find((session) => session.sessionKey === sessionKey)?.agent ? 'here' : 'none');
        },
      },
      paster: {
        paste: async (sessionKey, text, submit) => {
          if (server.pasteMs > 0) await new Promise((resolve) => setTimeout(resolve, server.pasteMs));
          await server.beforePaste?.(sessionKey, text);
          if (server.failPaste.has(sessionKey)) return false;
          const refused = server.refusePaste.get(sessionKey)
            ?? (text.includes('\n') && !server.bracketed.has(sessionKey) ? 'PASTE_MULTILINE_UNSUPPORTED' : undefined);
          if (refused) return { ok: false as const, code: refused };
          server.pastes.push({ sessionKey, text, submit });
          return true;
        },
      },
      notify: (change) => { server.notes.push(change); },
      webhook: async (_url, text) => { server.webhooks.push(text); },
      net: {
        connectInfo: () => ({
          urls: server.lanOn ? [`${server.lanProtocol === 'https' ? 'wss' : 'ws'}://${name}:3333/mcp/peer`] : [],
          fp: server.lanProtocol === 'https' ? `fp-${name}` : '',
        }),
        ensureRoomLink: async (input) => {
          server.roomLinks.push({ hostNode: input.hostNode, token: input.token });
          if (server.roomLinkResult.ok === false) return server.roomLinkResult;
          const host = this.servers.get(input.hostNode);
          const rooms = host ? [...host.tickets].filter((t) => t.invitee === name || t.invitee === '').map((t) => t.roomId) : [];
          host?.roomKeys.set(name, rooms);
          this.link(name, input.hostNode);
          return { ok: true };
        },
        dropRoomLink: (hostNode) => { server.dropped.push(hostNode); },
        isContact: (node) => this.contact(name, node),
        // FR-MSG-020 AC-5: befriended servers are each other's contact scope; a plain link() (a room-key or MCP remote link) is not.
        // Like the port says, each name appears once without case; as in contacts.ts, a Map by lowercase name keeps the last spelling.
        contactScope: () => {
          const nodes = [...this.contacts].map((pair) => pair.split('|')).filter((pair) => pair.includes(name)).map((pair) => pair.find((node) => node !== name) ?? name);
          return [...new Map(nodes.map((node) => [node.toLowerCase(), node])).values()];
        },
        // FR-MSG-018: like contacts.ts, an add is my consent; over a connection that already exists (FR-MSG-008 AC-10) both
        // consents make the contact at once.
        addParticipantContact: async (node) => {
          server.participantAdds.push(node);
          server.consents.add(node.toLowerCase());
          const refusal = server.participantAddRefusals.get(node.toLowerCase());
          if (refusal !== undefined) return { ok: false, code: refusal };
          server.removed = server.removed.filter((removed) => removed.toLowerCase() !== node.toLowerCase());
          if (this.contact(name, node) || !this.connected(name, node)) return { ok: true, via: 'none' };
          if (!this.servers.get(node)?.consents.has(name.toLowerCase())) return { ok: true, via: 'peer', state: 'pending' };
          this.befriend(name, node);
          return { ok: true, via: 'peer' };
        },
        consentsTo: (node) => server.consents.has(node.toLowerCase()),
        removedContacts: () => [...server.removed],
        relayCode: () => {
          if (!server.lanOn) return { ok: false as const, code: 'LAN_OFF' as const };
          const code = `bgc1.${name}.${server.codes.length + 1}`;
          server.codes.push(code);
          this.codeExpiry.set(code, this.clock + 20_000);
          return { ok: true as const, code, expiresAt: new Date(this.clock + 20_000).toISOString() };
        },
        redeemCode: async (code, expectName) => {
          server.redeemed.push(code);
          const issuer = /^bgc1\.([^.]+)\./u.exec(code)?.[1];
          if (issuer === undefined || !this.servers.has(issuer)) return { ok: false, code: 'CODE_INVALID' };
          if (expectName !== undefined && issuer.toLowerCase() !== expectName.toLowerCase()) return { ok: false, code: 'CODE_INVALID' };
          // Like contacts.ts, an expired code still saves the link; its token is refused when it dials, so it never connects.
          const expired = this.clock > (this.codeExpiry.get(code) ?? Number.POSITIVE_INFINITY);
          if (server.redeemOutcome === 'connect' && !expired) this.befriend(name, issuer);
          return { ok: true, kind: 'contact' };
        },
        linkFailure: (node) => server.linkErrors.get(node),
        withdrawContactLink: async (node) => {
          server.withdrawn.push(node);
          return { ok: true };
        },
      },
      keys: {
        issueRoomTicket: (input) => {
          server.tickets.push(input);
          return { token: `ticket-${server.tickets.length}`, expiresAt: '2026-11-14T00:00:00.000Z' };
        },
        revokeRoomKey: (input) => { server.revoked.push(input); },
        // Like keys.ts: a contact key reaches every room; a room key only its rooms.
        allowedRooms: (node) => server.roomKeys.get(node) ?? (this.contact(name, node) ? 'all' : 'none'),
      },
      now: () => new Date(this.clock + server.clockSkewMs),
      randomId: () => `${name}${String(++ids).padStart(4, '0')}`,
      sleep: (ms) => {
        server.sleeps.push(ms);
        return ms === HOST_ANSWER_WAIT_MS ? new Promise<void>((end) => { server.hostWaits.push(end); }) : Promise.resolve();
      },
      log: (event) => { server.logs.push(event); },
    });
    await server.svc.start();
    await server.files?.start();
    await server.svc.patchSettings({ webhookUrl: 'https://chat.example/hook' });
    this.servers.set(name, server);
    this.online.add(name);
    return server;
  }

  /**
   * @req FR-MSG-037 AC-2: the session folders of a server, as index.ts binds them to FileService. Like resolveDownload it gives the
   * real path of a regular file; unlike it, it does not hold the path to the folder, so the rule of agentFiles.ts is what a test sees.
   */
  private agentHost(server: FakeServer): AgentFileHost {
    return {
      folderOf: async (sessionKey) => server.agentFolders.get(sessionKey) ?? null,
      // FR-MSG-038 AC-5: FileService's default blockedPaths (configTemplate).
      isBlockedFolder: (folder) => isPathBlocked(folder, ['.ssh', '.gnupg', '.aws']),
      inWsl: (sessionKey) => server.wslSessions.has(sessionKey),
      resolveFile: async (sessionKey, filePath) => {
        const folder = server.agentFolders.get(sessionKey);
        if (!folder) return { ok: false, code: 'SESSION_NOT_FOUND' };
        const real = await server.blobFs!.realpath(path.resolve(folder, filePath));
        return real === null ? { ok: false, code: 'PATH_NOT_FOUND' } : { ok: true, path: real };
      },
    };
  }

  /** A memory file store whose references and removals go to the server's room service, as index.ts wires them. */
  private async fileStorage(name: string, server: FakeServer): Promise<RoomStoragePort> {
    const dataDir = `/data/${name}`;
    const fs = createMemoryBlobFs({ now: () => this.clock });
    await fs.mkdir(dataDir);
    const files = createBlobStore({
      fs, root: `${dataDir}/files`, storageLimitBytes: () => server.storageLimitBytes, now: () => this.clock, schedule: () => () => undefined,
      references: { ready: () => server.svc.fileReferences().ready(), isReferenced: (id) => server.svc.fileReferences().isReferenced(id) },
      onRemoved: (ids) => server.svc.onFilesRemoved(ids),
    });
    server.files = files;
    server.blobFs = fs;
    return { fs, dataDir, files, status: { state: 'ready', dirs: { filesDir: `${dataDir}/files`, logsDir: dataDir, roomsDir: `${dataDir}/rooms` } } };
  }

  /**
   * @req IR-MSG-001 AC-3 AC-4: the HTTP getter of one server. An https address names the server by host; its certificate is
   * fp-<name>, and the request is answered by that server's own grants and files through answerRoomFileRequest.
   */
  private httpGetFor(name: string): FileHttpGet {
    return async (input) => {
      const url = new URL(input.url);
      const host = url.hostname;
      this.httpCalls.push({ from: name, to: host, url: input.url, offset: input.offset });
      if (url.protocol !== 'https:') return { ok: false, code: 'FILE_HTTP_INSECURE' };
      const target = this.servers.get(host);
      if (!target || this.httpDown.has(host) || !this.online.has(host)) return { ok: false, code: 'FILE_HTTP_UNREACHABLE' };
      if (input.fp !== `fp-${host}`) return { ok: false, code: 'TLS_FINGERPRINT_CHANGED' };
      const answer = await answerRoomFileRequest({ grants: target.grants, files: target.svc }, {
        authorization: `BG-File ${input.token}`,
        room: url.searchParams.get('room') ?? '',
        id: url.searchParams.get('id') ?? '',
        range: input.offset > 0 ? `bytes=${input.offset}-` : undefined,
      });
      return answer.ok ? { ok: true, status: answer.status, body: answer.body } : { ok: false, code: answer.code };
    };
  }

  async idle(): Promise<void> {
    for (let i = 0; i < 5; i += 1) {
      await Promise.all([...this.servers.values()].map((server) => server.svc.idle()));
    }
  }
}
