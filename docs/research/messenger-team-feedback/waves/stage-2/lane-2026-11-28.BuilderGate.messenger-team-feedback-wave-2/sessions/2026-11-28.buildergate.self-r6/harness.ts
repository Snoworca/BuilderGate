// FR-MCP-016..FR-MCP-019 (#233): the peer link protocol, driven over an in-memory transport with a
// fake clock. The WebSocket transport itself is covered by peerWsTransport.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerNet, MESSENGER_CONTACT_KEY_TOOL, MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, MESSENGER_CONTACT_REQUEST_TOOL, type MessengerNet, type PeerHello } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.js';
import { createMessengerKeys, type MessengerKeyStore } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/keys.js';
import { acceptedThroughLanListener, createPeerLinkManager, type PeerClock, type PeerDialHandlers, type PeerLinkManager, type PeerLinkManagerDeps } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkManager.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkSettings.js';

type Rec = Record<string, unknown>;

class FakeClock implements PeerClock {
  t = 0;
  private nextId = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = this.nextId++;
    this.timers.set(id, { at: this.t + Math.max(0, ms), fn });
    return id;
  };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await settle();
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const entry of this.timers) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.timers.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
    }
    this.t = end;
    await settle();
  }
}

async function settle() {
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** One in-memory wire between a dialer and an acceptor; frames arrive on a later tick. */
class Wire {
  open = true;
  /** Frames the dialer sent, as parsed objects (for assertions). */
  fromDialer: Rec[] = [];
  fromAcceptor: Rec[] = [];
  dropToAcceptor = false;
  dropToDialer = false;
  dialerHandlers?: { onOpen(): void; onText(t: string): void; onClose(r?: string): void };
  acceptorHandlers?: { onText(t: string): void; onClose(r?: string): void };
  close() {
    if (!this.open) return;
    this.open = false;
    setImmediate(() => { this.dialerHandlers?.onClose('closed'); this.acceptorHandlers?.onClose('closed'); });
  }
}

interface Node {
  manager: PeerLinkManager;
  calls: Array<{ tool: string; args: Rec; actor: Rec }>;
}

/** Opens one in-memory wire from a dialer's handlers to an acceptor; frames arrive on a later tick. */
function connectWire(handlers: PeerDialHandlers, acceptor: Pick<PeerLinkManager, 'accept'>, request: Rec, wires?: Wire[]) {
  const wire = new Wire();
  wires?.push(wire);
  wire.dialerHandlers = handlers;
  setImmediate(() => {
    if (!wire.open) return;
    wire.acceptorHandlers = acceptor.accept({
      send: (text) => {
        if (!wire.open) return;
        wire.fromAcceptor.push(JSON.parse(text));
        // Like a real socket, a frame sent before close still arrives.
        if (!wire.dropToDialer) setImmediate(() => handlers.onText(text));
      },
      close: () => wire.close(),
    }, request);
    handlers.onOpen();
  });
  return {
    send: (text: string) => {
      if (!wire.open) return;
      wire.fromDialer.push(JSON.parse(text));
      if (!wire.dropToAcceptor) setImmediate(() => wire.acceptorHandlers?.onText(text));
    },
    close: () => wire.close(),
  };
}

function makeNode(clock: FakeClock, opts: {
  name: string;
  settings?: Partial<PeerLinkSettings>;
  acceptor?: () => Node;
  wires?: Wire[];
  toolResult?: (tool: string, args: Rec) => Rec | Promise<Rec>;
  authenticate?: PeerLinkManagerDeps['authenticate'];
  onConnected?: PeerLinkManagerDeps['onConnected'];
  onRefused?: PeerLinkManagerDeps['onRefused'];
  onDisconnected?: PeerLinkManagerDeps['onDisconnected'];
  /** The upgrade request the acceptor sees for this node's dials (who opened it, through which listener). */
  acceptRequest?: Rec;
}): Node {
  const calls: Node['calls'] = [];
  let epochCounter = 0;
  const node: Node = { calls, manager: undefined as unknown as PeerLinkManager };
  node.manager = createPeerLinkManager({
    clock,
    random: () => 0.5,
    createEpoch: () => `${opts.name}-e${++epochCounter}`,
    dial: (_link, handlers) => connectWire(handlers, opts.acceptor!().manager, opts.acceptRequest ?? { remoteAddress: '10.0.0.1' }, opts.wires),
    authenticate: opts.authenticate ?? (async (key) => (key === 'good-key'
      ? { ok: true, scopes: ['mcp:sessions.list', 'mcp:message.paste', 'mcp:message.submit'] }
      : { ok: false, code: 'PEER_AUTH_FAILED' })),
    callTool: async (tool, args, actor) => {
      calls.push({ tool, args, actor: actor as unknown as Rec });
      return opts.toolResult ? opts.toolResult(tool, args) : { ok: true, status: 'delivered' };
    },
    onConnected: opts.onConnected,
    onRefused: opts.onRefused,
    onDisconnected: opts.onDisconnected,
  }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: opts.name, ...opts.settings });
  return node;
}

const LINK = { name: 'azure', url: 'wss://azure.example/mcp/peer', accessKey: 'good-key', enabled: true };
const ALL = ['mcp:sessions.list', 'mcp:message.paste', 'mcp:message.submit'];

function pair(clock: FakeClock, extra: {
  dialer?: Partial<PeerLinkSettings>;
  acceptor?: Partial<PeerLinkSettings>;
  toolResult?: (tool: string, args: Rec) => Rec | Promise<Rec>;
  dialerToolResult?: (tool: string, args: Rec) => Rec | Promise<Rec>;
} = {}) {
  const wires: Wire[] = [];
  const azure = makeNode(clock, { name: 'azure', settings: extra.acceptor, toolResult: extra.toolResult });
  const corp = makeNode(clock, {
    name: 'corp', acceptor: () => azure, wires, toolResult: extra.dialerToolResult,
    settings: { links: [LINK], ...extra.dialer },
  });
  return { azure, corp, wires };
}

const statusOf = (manager: PeerLinkManager, name: string) => manager.list().find((peer) => peer.name === name);
const OFFLINE = { manager: { accept: (socket: { close(): void }) => { setImmediate(() => socket.close()); return { onText() {}, onClose() {} }; } } } as unknown as Node;
export const ALL_WIRES: Wire[] = [];

interface MessengerServer {
  manager: PeerLinkManager;
  net: MessengerNet;
  keys: MessengerKeyStore;
  settings: () => PeerLinkSettings;
}

/** A BuilderGate server: real messenger keys and contacts over a peer link manager; peers are found by the host of a link's address. */
async function messengerServer(clock: FakeClock, name: string, address: string, network: Map<string, MessengerServer>): Promise<MessengerServer> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'peer-277-'));
  let settings: PeerLinkSettings = { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: name };
  let keyCount = 0;
  let epochCount = 0;
  const keys = createMessengerKeys({ path: path.join(dir, 'keys.json'), now: () => clock.now(), random: () => `${name}-key-${++keyCount}` });
  let net: MessengerNet | undefined;
  // Wired as server/src/index.ts wires them: hellos noted on connect, contact-request tools routed to the messenger.
  const hellos = new Map<string, PeerHello>();
  const manager = createPeerLinkManager({
    clock,
    random: () => 0.5,
    createEpoch: () => `${name}-e${++epochCount}`,
    dial: (link, handlers) => connectWire(handlers, (network.get(new URL(link.url).hostname) ?? OFFLINE).manager, { via: 'lan', remoteAddress: address }, ALL_WIRES),
    authenticate: async (key, request, node) => {
      const auth = keys.authenticate(key, node);
      if (!auth) {
        hellos.delete(node);
        return { ok: false, code: 'PEER_AUTH_FAILED' };
      }
      const bound = keys.bound(key);
      const messengerKey = bound?.node.toLowerCase() === node.toLowerCase();
      hellos.set(node, { listener: acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey });
      return { ok: true, scopes: auth.scopes };
    },
    callTool: async (tool, args, actor) => {
      if (tool === MESSENGER_CONTACT_REQUEST_TOOL) return net!.receiveContactRequest(actor.peer, args);
      if (tool === MESSENGER_CONTACT_REQUEST_ANSWER_TOOL) return net!.receiveContactRequestAnswer(actor.peer, args);
      if (tool === MESSENGER_CONTACT_KEY_TOOL) return net!.receiveContactKeyRequest(actor.peer, args);
      return { ok: true };
    },
    onConnected: (info) => {
      const hello = info.direction === 'inbound' ? hellos.get(info.name) : undefined;
      if (hello) {
        hellos.delete(info.name);
        net?.notePeerHello(info.name, hello);
      }
      net?.onPeerConnected(info);
    },
    onRefused: (info) => net?.onPeerRefused(info),
    onDisconnected: (info) => net?.onPeerDisconnected(info),
  }, settings);
  net = createMessengerNet({
    keys,
    peers: { nodeName: () => manager.nodeName(), list: () => manager.list(), dropPeer: (peer) => manager.dropPeer(peer), call: (input) => manager.call(input) },
    peerSettings: {
      get: () => settings,
      update: async (patch) => {
        const checked = validatePeerLinkSettings(patch, settings);
        if (!checked.ok) return { ok: false, fieldErrors: checked.fieldErrors };
        settings = checked.settings;
        manager.applySettings(settings);
        return { ok: true };
      },
    },
    lan: {
      status: () => ({ receiving: true, port: 3334, protocol: 'http' as const, allowList: ['10.0.0.0/8'] }),
      set: async () => ({ ok: true as const, receiving: true, port: 3334, protocol: 'http' as const, allowList: ['10.0.0.0/8'] }),
    },
    certificateFingerprint: () => '',
    lanAddresses: () => [address],
    http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    dataPath: path.join(dir, 'contacts.json'),
    now: () => clock.now(),
  });
  const server = { manager, net, keys, settings: () => settings };
  network.set(address, server);
  return server;
}

const linkState = (server: MessengerServer, name: string) => statusOf(server.manager, name)?.state;
const contactState = (server: MessengerServer, name: string) => server.net.contactsView().find((contact) => contact.name === name)?.state;

/** alpha joined zulu's room, so alpha holds a room link to zulu and zulu sees alpha connected inbound with alpha's room key. */
async function roomGuestAndHost() {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  const alpha = await messengerServer(clock, 'alpha', '10.0.0.1', network);
  const zulu = await messengerServer(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start();
  zulu.manager.start();
  const ticket = zulu.keys.issueRoomTicket({ roomId: 'r1', invitee: 'alpha' });
  assert.equal((await alpha.net.ensureRoomLink({ hostNode: 'zulu', urls: zulu.net.connectInfo().urls, fp: '', token: ticket.token })).ok, true);
  await clock.advance(2_000);
  return { clock, alpha, zulu };
}

const settleBoth = async (clock: FakeClock, ...servers: MessengerServer[]) => {
  await clock.advance(10 * 60_000);
  for (const server of servers) await server.net.whenIdle();
};

// FR-MSG-008 AC-10 (FND-501): the receiver fetches the key and converts its link after its answer to the request leaves,
export { FakeClock, messengerServer, roomGuestAndHost, settleBoth, statusOf, type MessengerServer };
