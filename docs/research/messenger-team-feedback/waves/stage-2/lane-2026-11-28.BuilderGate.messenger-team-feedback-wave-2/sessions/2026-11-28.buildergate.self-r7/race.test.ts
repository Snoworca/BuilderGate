// Repro attempt: the consented receiver's accepted answer and its key request reach the adder in one read (one TCP chunk).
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
  /** Frames to the acceptor wait here and arrive together in one tick, as two frames read from one TCP chunk do. */
  batchToAcceptor?: string[];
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
      if (wire.batchToAcceptor) { wire.batchToAcceptor.push(text); return; }
      if (!wire.dropToAcceptor) setImmediate(() => wire.acceptorHandlers?.onText(text));
    },
    close: () => wire.close(),
  };
}

const statusOf = (manager: PeerLinkManager, name: string) => manager.list().find((peer) => peer.name === name);
const OFFLINE = { manager: { accept: (socket: { close(): void }) => { setImmediate(() => socket.close()); return { onText() {}, onClose() {} }; } } } as unknown as Node;
// ---- #277: one link per server pair, at the messenger level with real keys ----

interface MessengerServer {
  manager: PeerLinkManager;
  net: MessengerNet;
  keys: MessengerKeyStore;
  settings: () => PeerLinkSettings;
  setLinks: (links: PeerLinkSettings['links']) => void;
}

/** A BuilderGate server: real messenger keys and contacts over a peer link manager; peers are found by the host of a link's address. */
async function messengerServer(clock: FakeClock, name: string, address: string, network: Map<string, MessengerServer>, wires?: Wire[]): Promise<MessengerServer> {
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
    dial: (link, handlers) => connectWire(handlers, (network.get(new URL(link.url).hostname) ?? OFFLINE).manager, { via: 'lan', remoteAddress: address }, wires),
    authenticate: async (key, request, node) => {
      if (key === 'FIXED') {
        // The fixed MCP key, as index.ts's fixedKey path: authenticated, no messenger key bound to the node.
        hellos.set(node, { listener: acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey: false, contactKey: false });
        return { ok: true, scopes: ['*'] };
      }
      const auth = keys.authenticate(key, node);
      if (!auth) {
        hellos.delete(node);
        return { ok: false, code: 'PEER_AUTH_FAILED' };
      }
      const bound = keys.bound(key);
      const messengerKey = bound?.node.toLowerCase() === node.toLowerCase();
      hellos.set(node, { listener: acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey, contactKey: messengerKey && bound?.kind === 'contact' });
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
  const server = { manager, net, keys, settings: () => settings, setLinks: (links: PeerLinkSettings['links']) => { settings = { ...settings, links }; manager.applySettings(settings); } };
  network.set(address, server);
  return server;
}

const linkState = (server: MessengerServer, name: string) => statusOf(server.manager, name)?.state;
const contactState = (server: MessengerServer, name: string) => server.net.contactsView().find((contact) => contact.name === name)?.state;

test('FR-MSG-008 AC-19 repro #277: two servers that redeemed each other\'s connection codes end connected', async () => {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  const alpha = await messengerServer(clock, 'alpha', '10.0.0.1', network);
  const zulu = await messengerServer(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start();
  zulu.manager.start();
  const alphaCode = alpha.net.connectionCode();
  const zuluCode = zulu.net.connectionCode();
  assert.ok(alphaCode.ok && zuluCode.ok);
  assert.equal((await alpha.net.redeemCode(zuluCode.code)).ok, true);
  assert.equal((await zulu.net.redeemCode(alphaCode.code)).ok, true);
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle();
  await zulu.net.whenIdle();
  assert.deepEqual([linkState(alpha, 'zulu'), linkState(zulu, 'alpha')], ['connected', 'connected']);
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
});

test('FR-MSG-008 AC-19 repro #277: a room link plus a contact added by code end as one connected link, the room link yielding whatever the names', async () => {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  // alpha joined zulu's room (alpha holds the room link); alpha's name sorts first, so only the kind rule makes it yield.
  const alpha = await messengerServer(clock, 'alpha', '10.0.0.1', network);
  const zulu = await messengerServer(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start();
  zulu.manager.start();
  const ticket = zulu.keys.issueRoomTicket({ roomId: 'r1', invitee: 'alpha' });
  assert.equal((await alpha.net.ensureRoomLink({ hostNode: 'zulu', urls: zulu.net.connectInfo().urls, fp: '', token: ticket.token })).ok, true);
  await clock.advance(2_000);
  assert.equal(linkState(zulu, 'alpha'), 'connected');
  const alphaCode = alpha.net.connectionCode();
  assert.ok(alphaCode.ok);
  assert.equal((await zulu.net.redeemCode(alphaCode.code)).ok, true);
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle();
  await zulu.net.whenIdle();
  assert.deepEqual([linkState(alpha, 'zulu'), linkState(zulu, 'alpha')], ['connected', 'connected']);
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
  assert.equal(alpha.settings().links.some((link) => link.kind === 'room'), false);
});

/** alpha joined zulu's room, so alpha holds a room link to zulu and zulu sees alpha connected inbound with alpha's room key. */
async function roomGuestAndHost(alphaWires?: Wire[]) {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  const alpha = await messengerServer(clock, 'alpha', '10.0.0.1', network, alphaWires);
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

test('race: answer + key request delivered in one tick still end a connected contact', async () => {
  const wires: Wire[] = [];
  const { clock, alpha, zulu } = await roomGuestAndHost(wires);
  assert.equal((await alpha.net.addParticipantContact('zulu')).via, 'none'); // alpha consents
  const live = wires.filter((w) => w.open);
  for (const w of live) w.batchToAcceptor = [];
  const adding = zulu.net.addParticipantContact('alpha');
  // let zulu's request reach alpha, alpha answer and (a turn later) send its key request; both wait in the batch
  for (let i = 0; i < 50; i += 1) await new Promise<void>((r) => setImmediate(r));
  const batched = live.flatMap((w) => w.batchToAcceptor!.map((t) => JSON.parse(t).t));
  console.log('batched frames to zulu:', JSON.stringify(batched));
  for (const w of live) { const frames = w.batchToAcceptor!; w.batchToAcceptor = undefined; for (const t of frames) w.acceptorHandlers?.onText(t); }
  console.log('add ->', JSON.stringify(await adding));
  await settleBoth(clock, alpha, zulu);
  console.log('links', JSON.stringify(alpha.settings().links.map((l) => l.kind)), 'requests at alpha', alpha.net.requestsView().length, 'zulu keys', JSON.stringify(zulu.keys.contactNodes()));
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
});
