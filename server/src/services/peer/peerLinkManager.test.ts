// FR-MCP-016..FR-MCP-019 (#233): the peer link protocol, driven over an in-memory transport with a
// fake clock. The WebSocket transport itself is covered by peerWsTransport.test.ts.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createMessengerNet, MESSENGER_CONTACT_KEY_TOOL, MESSENGER_CONTACT_REQUEST_ANSWER_TOOL, MESSENGER_CONTACT_REQUEST_TOOL, type MessengerNet, type PeerHello } from '../messenger/contacts.js';
import { createMessengerKeys, type MessengerCredential, type MessengerKeyStore } from '../messenger/keys.js';
import { ROOM_PEER, type RoomService } from '../messenger/roomService.js';
import { callRoomPeerTool } from '../messenger/roomPeerTools.js';
import { createPeerChallenge, peerKeyHash } from './peerKeyExchange.js';
import { acceptedThroughLanListener, createPeerLinkManager, type PeerClock, type PeerDialHandlers, type PeerLinkManager, type PeerLinkManagerDeps } from './peerLinkManager.js';
import { DEFAULT_PEER_LINK_SETTINGS, validatePeerLinkSettings, type PeerLinkSettings } from './peerLinkSettings.js';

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
function connectWire(handlers: PeerDialHandlers, acceptor: Pick<PeerLinkManager, 'accept' | 'createChallenge'>, request: Rec, wires?: Wire[]) {
  const wire = new Wire();
  wires?.push(wire);
  wire.dialerHandlers = handlers;
  setImmediate(() => {
    if (!wire.open) return;
    const challenge = acceptor.createChallenge();
    wire.acceptorHandlers = acceptor.accept({
      send: (text) => {
        if (!wire.open) return;
        wire.fromAcceptor.push(JSON.parse(text));
        // Like a real socket, a frame sent before close still arrives.
        if (!wire.dropToDialer) setImmediate(() => handlers.onText(text));
      },
      close: () => wire.close(),
    }, request, challenge);
    handlers.onOpen(challenge?.text);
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
  deps?: Partial<PeerLinkManagerDeps>;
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
    ...opts.deps,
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

test('FR-MCP-016 AC-3/AC-6: the dialer sends hello with the key first, the acceptor answers welcome and names the link after the node', async () => {
  const clock = new FakeClock();
  const { azure, corp, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  assert.equal(wires[0]!.fromDialer[0]!.t, 'hello');
  assert.equal(wires[0]!.fromDialer[0]!.key, 'good-key');
  assert.equal(wires[0]!.fromDialer[0]!.node, 'corp');
  assert.equal(wires[0]!.fromAcceptor[0]!.t, 'welcome');
  assert.equal(statusOf(corp.manager, 'azure')?.state, 'connected');
  assert.equal(statusOf(corp.manager, 'azure')?.direction, 'outbound');
  assert.equal(statusOf(azure.manager, 'corp')?.state, 'connected');
  assert.equal(statusOf(azure.manager, 'corp')?.direction, 'inbound');
});

test('FR-MCP-016 AC-4: a wrong key gets bye and nothing else, and the link is not registered', async () => {
  const clock = new FakeClock();
  const { azure, corp, wires } = pair(clock, { dialer: { links: [{ ...LINK, accessKey: 'bad' }] } });
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(wires[0]!.fromAcceptor.map((f) => f.t), ['bye']);
  assert.equal(wires[0]!.fromAcceptor[0]!.code, 'PEER_AUTH_FAILED');
  assert.equal(statusOf(azure.manager, 'corp'), undefined);
  assert.equal(statusOf(corp.manager, 'azure')?.lastError, 'PEER_AUTH_FAILED');
});

test('FR-MCP-016 AC-4: a connection that sends no hello within 10 s is closed', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  let closed = false;
  azure.manager.accept({ send: () => {}, close: () => { closed = true; } }, { remoteAddress: '10.0.0.1' });
  await clock.advance(9_999);
  assert.equal(closed, false);
  await clock.advance(1);
  assert.equal(closed, true);
});

test('FR-MCP-016 AC-7: a malformed frame gets bye PEER_PROTOCOL_ERROR', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const sent: Rec[] = [];
  let closed = false;
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => { closed = true; } }, {});
  handlers.onText('not json');
  await settle();
  assert.equal(sent[0]?.code, 'PEER_PROTOCOL_ERROR');
  assert.equal(closed, true);
});

test('FR-MCP-016 AC-6: a node name that breaks the rule is refused', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const sent: Rec[] = [];
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, {});
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'a b', epoch: 'e', heartbeatMs: 15000, key: 'good-key' }));
  await settle();
  assert.equal(sent[0]?.t, 'bye');
});

test('FR-MCP-017 AC-1: heartbeats go out at the shorter of the two intervals', async () => {
  const clock = new FakeClock();
  const { wires, corp } = pair(clock, { dialer: { heartbeatMs: 15_000 }, acceptor: { heartbeatMs: 5_000 } });
  corp.manager.start();
  await clock.advance(0);
  await clock.advance(10_000);
  const hbFromDialer = wires[0]!.fromDialer.filter((f) => f.t === 'hb').length;
  const hbFromAcceptor = wires[0]!.fromAcceptor.filter((f) => f.t === 'hb').length;
  assert.equal(hbFromDialer, 2);
  assert.equal(hbFromAcceptor, 2);
});

test('FR-MCP-017 AC-2/AC-3: silence past the timeout closes the link, and the dialer reconnects with backoff', async () => {
  const clock = new FakeClock();
  const { corp, wires } = pair(clock, { dialer: { heartbeatMs: 4_000 }, acceptor: { heartbeatMs: 4_000 } });
  corp.manager.start();
  await clock.advance(0);
  wires[0]!.dropToDialer = true;
  await clock.advance(9_999);
  assert.equal(statusOf(corp.manager, 'azure')?.state, 'connected');
  await clock.advance(1);
  assert.notEqual(statusOf(corp.manager, 'azure')?.state, 'connected');
  assert.equal(wires[0]!.open, false);
  // backoff 1 s (random 0.5 means no jitter)
  await clock.advance(999);
  assert.equal(wires.length, 1);
  await clock.advance(1);
  assert.equal(wires.length, 2);
  assert.equal(statusOf(corp.manager, 'azure')?.state, 'connected');
});

test('FR-MCP-017 AC-3: the reconnect wait doubles to 30 s and resets after a welcome', async () => {
  const clock = new FakeClock();
  const wires: Wire[] = [];
  let refuse = true;
  const azure = makeNode(clock, {
    name: 'azure',
    authenticate: async () => (refuse ? { ok: false, code: 'PEER_AUTH_FAILED' } : { ok: true, scopes: ALL }),
  });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, wires, settings: { links: [LINK] } });
  corp.manager.start();
  await clock.advance(0);
  // FR-MCP-017 AC-4: an auth failure waits the longest
  assert.equal(wires.length, 1);
  await clock.advance(29_999);
  assert.equal(wires.length, 1);
  await clock.advance(1);
  assert.equal(wires.length, 2);
  refuse = false;
  await clock.advance(30_000);
  assert.equal(statusOf(corp.manager, 'azure')?.state, 'connected');
  wires[wires.length - 1]!.close();
  await clock.advance(0);
  const before = wires.length;
  await clock.advance(1_000);
  assert.equal(wires.length, before + 1);
});

test('FR-MCP-017 AC-5: removing the link stops reconnecting and closes it', async () => {
  const clock = new FakeClock();
  const { corp, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  corp.manager.applySettings({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [] });
  await clock.advance(60_000);
  assert.equal(wires.length, 1);
  assert.equal(wires[0]!.open, false);
  assert.equal(statusOf(corp.manager, 'azure'), undefined);
});

test('FR-MCP-018 AC-1/AC-3, FR-MCP-019 AC-2: a message runs on the other side and its result comes back', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  const result = await corp.manager.sendMessage({ peer: 'azure', args: { target: 'worker', prompt: 'hi' }, scopes: ALL, hasKeys: false });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.status, 'delivered');
  assert.equal(typeof result.messageId, 'string');
  const msg = wires[0]!.fromDialer.find((f) => f.t === 'msg')!;
  assert.equal(msg.seq, 1);
  assert.equal(msg.epoch, 'corp-e1');
  assert.equal(azure.calls[0]!.tool, 'buildergate.message.send');
  assert.deepEqual(azure.calls[0]!.args, { target: 'worker', prompt: 'hi' }, 'the receiver tags it from peerSender (FR-MCP-011 AC-8)');
  assert.equal(azure.calls[0]!.actor.type, 'mcp-peer');
  assert.equal(azure.calls[0]!.actor.peer, 'corp');
});

test('FR-MCP-023 AC-5: a terminal.input message runs terminal.input on the other side; other tools are not run', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  const result = await corp.manager.sendMessage({ peer: 'azure', tool: 'buildergate.terminal.input', args: { target: 'w', keys: ['down'] }, scopes: ALL, hasKeys: true });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(wires[0]!.fromDialer.find((f) => f.t === 'msg')!.tool, 'buildergate.terminal.input');
  assert.equal(azure.calls[0]!.tool, 'buildergate.terminal.input');
  assert.deepEqual(azure.calls[0]!.args, { target: 'w', keys: ['down'] });
  const unknown = await corp.manager.sendMessage({ peer: 'azure', tool: 'buildergate.session.close' as never, args: { target: 'w', prompt: 'x' }, scopes: ALL, hasKeys: false });
  assert.equal(unknown.ok, false, 'review L1: an unknown tool in a frame is refused, not run as message.send');
  assert.equal((unknown.result as Rec | undefined)?.code ?? unknown.code, 'PEER_UNKNOWN_TOOL', JSON.stringify(unknown));
  assert.equal(azure.calls.length, 1);
});

test('FR-MCP-023 AC-5 (review M1): a frame from an older server with keys and no tool runs terminal.input', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', keys: ['ctrl+c'] }, scopes: ALL, hasKeys: true });
  assert.equal(azure.calls[0]!.tool, 'buildergate.terminal.input');
  assert.deepEqual(azure.calls[0]!.args, { target: 'w', keys: ['ctrl+c'] });
});

test('FR-MCP-011 AC-8 (review H2): a call over a link cannot run message.send or terminal.input', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  for (const tool of ['buildergate.message.send', 'buildergate.terminal.input']) {
    const result = await corp.manager.call({ peer: 'azure', tool, arguments: { target: 'w', prompt: 'x', peerSender: { sessionKey: 'k-lead' } }, scopes: ALL });
    assert.equal(result.code, 'PEER_QUEUED_TOOL', JSON.stringify(result));
  }
  assert.equal(azure.calls.length, 0);
});

test('FR-MCP-018 AC-2/AC-7, FR-MCP-019 AC-2/AC-3: while disconnected a message is queued, then sent in order on reconnect', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock);
  const first = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'one' }, scopes: ALL, hasKeys: false });
  const second = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'two' }, scopes: ALL, hasKeys: false });
  await clock.advance(3_000);
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(r1.status, 'queued');
  assert.equal(r2.status, 'queued');
  assert.equal(corp.manager.messageStatus(r1.messageId as string)?.status, 'queued');
  assert.equal(statusOf(corp.manager, 'azure')?.queued, 2);
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(azure.calls.map((c) => c.args.prompt), ['one', 'two']);
  assert.deepEqual(wires[0]!.fromDialer.filter((f) => f.t === 'msg').map((f) => f.seq), [1, 2]);
  assert.equal(corp.manager.messageStatus(r1.messageId as string)?.status, 'delivered');
  assert.equal(statusOf(corp.manager, 'azure')?.queued, 0);
  assert.equal(corp.manager.messageStatus('nope'), undefined);
});

test('FR-MCP-018 AC-3: the receiver runs one message at a time, in order', async () => {
  const clock = new FakeClock();
  const order: string[] = [];
  const { corp } = pair(clock, {
    toolResult: async (_tool, args) => {
      order.push(`start ${args.prompt}`);
      await new Promise<void>((resolve) => clock.setTimeout(resolve, args.prompt === 'slow' ? 500 : 10));
      order.push(`end ${args.prompt}`);
      return { ok: true, status: 'delivered' };
    },
  });
  corp.manager.start();
  await clock.advance(0);
  void corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'slow' }, scopes: ALL, hasKeys: false });
  void corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'fast' }, scopes: ALL, hasKeys: false });
  await clock.advance(1_000);
  assert.deepEqual(order, ['start slow', 'end slow', 'start fast', 'end fast']);
});

test('FR-MCP-018 AC-4: a message resent after a reconnect is not run twice', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock, { dialer: { heartbeatMs: 4_000 }, acceptor: { heartbeatMs: 4_000 } });
  corp.manager.start();
  await clock.advance(0);
  wires[0]!.dropToDialer = true; // the result never comes back
  const pending = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'once' }, scopes: ALL, hasKeys: false });
  await clock.advance(3_000);
  assert.equal((await pending).status, 'queued');
  assert.equal(azure.calls.length, 1);
  assert.equal(corp.manager.messageStatus((await pending).messageId as string)?.status, 'sent');
  await clock.advance(10_000); // timeout, reconnect after 1 s
  await clock.advance(1_000);
  assert.equal(wires.length, 2);
  assert.equal(wires[1]!.fromDialer.filter((f) => f.t === 'msg').length, 1, 'resent');
  assert.equal(azure.calls.length, 1, 'not run again');
  assert.equal(corp.manager.messageStatus((await pending).messageId as string)?.status, 'delivered');
});

test('FR-MCP-018 AC-5: a message never sent expires, one sent without a result becomes unknown; keys expire sooner', async () => {
  const clock = new FakeClock();
  const { corp } = pair(clock, {
    toolResult: (_tool, args) => (args.prompt === 'lost' ? new Promise<Rec>(() => {}) : { ok: true, status: 'delivered' }),
  });
  const keys = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', keys: ['down'] }, scopes: ALL, hasKeys: true });
  await clock.advance(3_000);
  const text = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 't' }, scopes: ALL, hasKeys: false });
  await clock.advance(3_000);
  assert.equal(corp.manager.messageStatus((await keys).messageId as string)?.status, 'expired');
  assert.equal(corp.manager.messageStatus((await text).messageId as string)?.status, 'queued');
  corp.manager.start();
  await clock.advance(0);
  assert.equal(corp.manager.messageStatus((await text).messageId as string)?.status, 'delivered');
  const lost = corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'lost' }, scopes: ALL, hasKeys: false });
  await clock.advance(3_000);
  assert.equal((await lost).status, 'queued');
  await clock.advance(57_000);
  assert.equal(corp.manager.messageStatus((await lost).messageId as string)?.status, 'unknown');
  assert.equal(statusOf(corp.manager, 'azure')?.queued, 0);
});

test('FR-MCP-018 AC-6: the queue holds at most maxQueuedMessages', async () => {
  const clock = new FakeClock();
  const { corp } = pair(clock, { dialer: { maxQueuedMessages: 2 } });
  const results = [1, 2, 3].map((n) => corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: `m${n}` }, scopes: ALL, hasKeys: false }));
  await clock.advance(3_000);
  const settled = await Promise.all(results);
  assert.deepEqual(settled.map((r) => r.status ?? r.code), ['queued', 'queued', 'PEER_QUEUE_FULL']);
});

test('FR-MCP-018 AC-7: a refused message is failed and carries the remote result', async () => {
  const clock = new FakeClock();
  const { corp } = pair(clock, { toolResult: () => ({ ok: false, code: 'TARGET_NOT_FOUND' }) });
  corp.manager.start();
  await clock.advance(0);
  const result = await corp.manager.sendMessage({ peer: 'azure', args: { target: 'x', prompt: 'p' }, scopes: ALL, hasKeys: false });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.code, 'TARGET_NOT_FOUND');
});

test('FR-MCP-019 AC-4: peer.call returns the remote result, fails fast when disconnected, and times out after 30 s', async () => {
  const clock = new FakeClock();
  let hang = false;
  const { corp, azure } = pair(clock, {
    toolResult: (tool) => (hang ? new Promise<Rec>(() => {}) : { ok: true, tool }),
  });
  const offline = await corp.manager.call({ peer: 'azure', tool: 'buildergate.session.list', arguments: {}, scopes: ALL });
  assert.equal(offline.code, 'PEER_DISCONNECTED');
  assert.equal((await corp.manager.call({ peer: 'ghost', tool: 'x', arguments: {}, scopes: ALL })).code, 'PEER_NOT_FOUND');
  corp.manager.start();
  await clock.advance(0);
  const result = await corp.manager.call({ peer: 'azure', tool: 'buildergate.session.list', arguments: { includeSelf: true }, scopes: ALL });
  assert.deepEqual(result, { ok: true, tool: 'buildergate.session.list' });
  assert.deepEqual(azure.calls[0]!.args, { includeSelf: true });
  hang = true;
  const slow = corp.manager.call({ peer: 'azure', tool: 'buildergate.session.list', arguments: {}, scopes: ALL });
  await clock.advance(30_000);
  assert.equal((await slow).code, 'PEER_CALL_TIMEOUT');
});

test('FR-MCP-019 AC-5: the remote runs with the link scopes intersected with the caller scopes', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock, { dialer: { inboundScopes: ['mcp:sessions.list'] } });
  corp.manager.start();
  await clock.advance(0);
  // corp -> azure: azure's link scopes come from the key (all three); the caller only has paste
  await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'p' }, scopes: ['mcp:message.paste', 'mcp:terminals.exec'], hasKeys: false });
  assert.deepEqual(azure.calls[0]!.actor.scopes, ['mcp:message.paste']);
  // azure -> corp: corp's link scopes are its inboundScopes
  await azure.manager.call({ peer: 'corp', tool: 'buildergate.session.list', arguments: {}, scopes: ALL });
  assert.deepEqual(corp.calls[0]!.actor.scopes, ['mcp:sessions.list']);
});

test('FR-MCP-019 AC-6: a peer tool is refused when it arrives over a link', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  const result = await corp.manager.call({ peer: 'azure', tool: 'buildergate.peer.call', arguments: {}, scopes: ALL });
  assert.equal(result.code, 'PEER_RELAY_REFUSED');
  assert.equal(azure.calls.length, 0);
});

test('FR-MCP-016 AC-6: a reconnect under the same name replaces the older connection on the acceptor', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  // a second dialer that claims the same node name
  const other = makeNode(clock, { name: 'corp', acceptor: () => azure, wires, settings: { links: [LINK] } });
  other.manager.start();
  await clock.advance(0);
  assert.equal(wires[0]!.open, false);
  assert.equal(azure.manager.list().filter((p) => p.name === 'corp').length, 1);
});

// ---- review round 1 (#233) ----

test('FR-MCP-018 AC-4: turning a link off and on again does not make later messages look like duplicates', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'before' }, scopes: ALL, hasKeys: false });
  corp.manager.applySettings({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [{ ...LINK, enabled: false }] });
  await clock.advance(0);
  corp.manager.applySettings({ ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [LINK] });
  await clock.advance(0);
  const after = await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'after' }, scopes: ALL, hasKeys: false });
  assert.equal(after.status, 'delivered');
  assert.deepEqual(azure.calls.map((c) => c.args.prompt), ['before', 'after']);
});

test('FR-MCP-016: dropInbound closes the links remotes opened here, so they must authenticate again', async () => {
  const clock = new FakeClock();
  const { corp, azure, wires } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  azure.manager.dropInbound();
  await clock.advance(0);
  assert.equal(wires[0]!.open, false);
  await clock.advance(1_000);
  assert.equal(wires.length, 2);
  assert.equal(statusOf(azure.manager, 'corp')?.state, 'connected');
});

test('FR-MCP-016 AC-9: dropInbound keeps a messenger link that came in over the company-network (LAN) listener', async () => {
  const clock = new FakeClock();
  const wires: Wire[] = [];
  const azure = makeNode(clock, { name: 'azure' });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, wires, settings: { links: [LINK] } });
  const lanWires: Wire[] = [];
  const office = makeNode(clock, {
    name: 'office', acceptor: () => azure, wires: lanWires, settings: { links: [LINK] },
    acceptRequest: { remoteAddress: '192.168.0.7', via: 'lan' },
  });
  corp.manager.start();
  office.manager.start();
  await clock.advance(0);
  assert.equal(statusOf(azure.manager, 'corp')?.state, 'connected');
  assert.equal(statusOf(azure.manager, 'office')?.state, 'connected');
  azure.manager.dropInbound();
  await clock.advance(0);
  assert.equal(wires[0]!.open, false, 'the link that came through the MCP listener must authenticate again');
  assert.equal(lanWires[0]!.open, true, 'the link that came through the LAN listener stays open');
  assert.equal(lanWires.length, 1);
  assert.equal(statusOf(azure.manager, 'office')?.state, 'connected');
});

test('FR-MCP-019 AC-1: an inbound peer that is gone with nothing queued is forgotten', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(0);
  assert.equal(azure.manager.hasPeer('corp'), true);
  corp.manager.stop();
  await clock.advance(0);
  assert.equal(azure.manager.hasPeer('corp'), false);
  assert.equal(statusOf(azure.manager, 'corp'), undefined);
});

test('FR-MCP-017 AC-4: a certificate fingerprint mismatch waits the longest before trying again', async () => {
  const clock = new FakeClock();
  let dials = 0;
  const manager = createPeerLinkManager({
    clock,
    random: () => 0.5,
    dial: (_link, handlers) => {
      dials += 1;
      setImmediate(() => handlers.onClose('PEER_TLS_FINGERPRINT_MISMATCH'));
      return { send: () => {}, close: () => {} };
    },
    authenticate: async () => ({ ok: false, code: 'x' }),
    callTool: async () => ({}),
  }, { ...DEFAULT_PEER_LINK_SETTINGS, nodeName: 'corp', links: [LINK] });
  manager.start();
  await clock.advance(0);
  await clock.advance(29_999);
  assert.equal(dials, 1);
  await clock.advance(1);
  assert.equal(dials, 2);
  assert.equal(manager.list()[0]!.lastError, 'PEER_TLS_FINGERPRINT_MISMATCH');
});

test('FR-MCP-017 AC-1: a heartbeat interval below 1 s from the other side is raised to 1 s', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const sent: Rec[] = [];
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, {});
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'corp', epoch: 'e', heartbeatMs: 1, key: 'good-key' }));
  await clock.advance(999);
  assert.equal(sent.filter((f) => f.t === 'hb').length, 0);
  await clock.advance(1);
  assert.equal(sent.filter((f) => f.t === 'hb').length, 1);
});

test('FR-MCP-020 AC-2: a link without a key (one that could not be decrypted) is not dialed', async () => {
  const clock = new FakeClock();
  const { corp, wires } = pair(clock, { dialer: { links: [{ ...LINK, accessKey: '' }] } });
  corp.manager.start();
  await clock.advance(60_000);
  assert.equal(wires.length, 0);
  assert.equal(statusOf(corp.manager, 'azure')?.lastError, 'PEER_KEY_MISSING');
});

test('FR-MSG-008/009: authenticate is told which node the hello came from, so a key can be bound to it', async () => {
  const clock = new FakeClock();
  const seen: Array<{ key: string; node: string }> = [];
  const azure = makeNode(clock, {
    name: 'azure',
    authenticate: async (key, _request, node) => {
      seen.push({ key, node });
      return { ok: true, scopes: ['mcp:room'] };
    },
  });
  const corp = makeNode(clock, { name: '김철수_대리', acceptor: () => azure, settings: { links: [LINK] } });
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(seen, [{ key: 'good-key', node: '김철수_대리' }]);
  assert.equal(statusOf(azure.manager, '김철수_대리')?.state, 'connected');
});

test('FR-MSG-008 (contract 1): the dialer learns the name the remote calls itself when the link comes up', async () => {
  const clock = new FakeClock();
  const connected: Array<Record<string, unknown>> = [];
  const azure = makeNode(clock, { name: 'real-name' });
  const corp = makeNode(clock, {
    name: 'corp',
    acceptor: () => azure,
    settings: { links: [LINK] },
    onConnected: (info) => connected.push({ ...info }),
  });
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(connected, [{ name: 'azure', direction: 'outbound', remoteNode: 'real-name' }]);
});

test('FR-MSG-008 AC-6 / FR-MSG-009 AC-4: dropPeer closes the connection of one peer and leaves the others', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, settings: { links: [LINK] } });
  const home = makeNode(clock, { name: 'home', acceptor: () => azure, settings: { links: [LINK] } });
  corp.manager.start();
  home.manager.start();
  await clock.advance(0);
  assert.equal(statusOf(azure.manager, 'corp')?.state, 'connected');
  azure.manager.dropPeer('corp');
  await clock.advance(0);
  assert.equal(statusOf(azure.manager, 'corp'), undefined);
  assert.equal(statusOf(azure.manager, 'home')?.state, 'connected');
});

test('review H2/M4: a room link gives the other side room scope only, and the actor carries the link scopes', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, settings: { links: [{ ...LINK, kind: 'room' }] } });
  corp.manager.start();
  await clock.advance(0);
  await azure.manager.call({ peer: 'corp', tool: 'buildergate.session.list', arguments: {}, scopes: ['mcp:sessions.list', 'mcp:room'] });
  assert.deepEqual(corp.calls[0]!.actor.scopes, ['mcp:room']);
  assert.deepEqual(corp.calls[0]!.actor.linkScopes, ['mcp:room']);
});

test('IR-MSG-001 AC-1: over a contact link this server dialed, the file calls of the other side reach the room service', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, settings: { links: [{ ...LINK, kind: 'contact' }] } });
  corp.manager.start();
  await clock.advance(0);
  const args = { roomId: 'rm_1', id: 'a'.repeat(64), offset: 0 };
  await azure.manager.call({ peer: 'corp', tool: ROOM_PEER.fileGrant, arguments: args, scopes: ['mcp:room'] });
  const actor = corp.calls[0]!.actor;
  const reached: string[] = [];
  const rooms = {
    peerFileGrant: async () => { reached.push('fileGrant'); return { ok: true }; },
    peerFileChunk: async () => { reached.push('fileChunk'); return { ok: true }; },
  } as unknown as RoomService;
  assert.deepEqual(await callRoomPeerTool(rooms, ROOM_PEER.fileGrant, args, actor), { ok: true }, JSON.stringify(actor));
  assert.deepEqual(await callRoomPeerTool(rooms, ROOM_PEER.fileChunk, args, actor), { ok: true });
  assert.deepEqual(reached, ['fileGrant', 'fileChunk']);
});

test('IR-MSG-001 AC-1: a dialed link that is not a messenger contact link gives the other side no room scope', async () => {
  const clock = new FakeClock();
  const azure = makeNode(clock, { name: 'azure' });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, settings: { links: [LINK] } });
  corp.manager.start();
  await clock.advance(0);
  await azure.manager.call({ peer: 'corp', tool: ROOM_PEER.fileGrant, arguments: {}, scopes: ['mcp:room'] });
  assert.deepEqual(corp.calls[0]!.actor.scopes, []);
  assert.deepEqual(await callRoomPeerTool({} as RoomService, ROOM_PEER.fileGrant, {}, corp.calls[0]!.actor), { ok: false, code: 'INVALID_SCOPE' });
});

test('FR-MCP-016 AC-10: a hello under this server\'s own name (any case) gets bye PEER_NAME_IS_SELF before the key is checked, and nothing is registered', async () => {
  for (const node of ['azure', 'AZURE', 'Azure']) {
    const clock = new FakeClock();
    let checked = 0;
    const azure = makeNode(clock, { name: 'azure', authenticate: async () => { checked += 1; return { ok: true, scopes: ALL }; } });
    const sent: Rec[] = [];
    let closed = false;
    const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => { closed = true; } }, { via: 'lan', remoteAddress: '10.0.0.9' });
    handlers.onText(JSON.stringify({ t: 'hello', v: 1, node, epoch: 'x', heartbeatMs: 15_000, key: 'bgc1-pairing-token' }));
    await settle();
    assert.deepEqual(sent, [{ t: 'bye', code: 'PEER_NAME_IS_SELF' }], node);
    assert.equal(closed, true, node);
    assert.equal(checked, 0, `${node}: a one-time pairing token must not be spent on a hello from myself`);
    assert.deepEqual(azure.manager.list(), [], node);
  }
});

test('FR-MCP-016 AC-10: a hello from another name still authenticates (boundary)', async () => {
  const clock = new FakeClock();
  let checked = 0;
  const azure = makeNode(clock, { name: 'azure', authenticate: async () => { checked += 1; return { ok: true, scopes: ALL }; } });
  const sent: Rec[] = [];
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { remoteAddress: '10.0.0.9' });
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'azure2', epoch: 'x', heartbeatMs: 15_000, key: 'good-key' }));
  await settle();
  assert.equal(checked, 1);
  assert.equal(sent[0]?.t, 'welcome');
});

test('FR-MCP-017 AC-6: a dialer refused with PEER_NAME_IS_SELF retries at the longest wait', async () => {
  const clock = new FakeClock();
  const wires: Wire[] = [];
  const azure = makeNode(clock, { name: 'azure' });
  const twin = makeNode(clock, { name: 'Azure', acceptor: () => azure, wires, settings: { links: [{ ...LINK, name: 'corp' }] } });
  twin.manager.start();
  await clock.advance(0);
  assert.equal(wires[0]!.fromAcceptor[0]!.code, 'PEER_NAME_IS_SELF');
  assert.equal(statusOf(twin.manager, 'corp')?.lastError, 'PEER_NAME_IS_SELF');
  await clock.advance(29_999);
  assert.equal(wires.length, 1);
  await clock.advance(1);
  assert.equal(wires.length, 2);
});

// ---- #267 review: a hello never takes the place of a link this server dials (guards HEAD) ----

/** A server that refuses every connection: the real azure is offline. */
const OFFLINE = { manager: { accept: (socket: { close(): void }) => { setImmediate(() => socket.close()); return { onText() {}, onClose() {} }; }, createChallenge: () => undefined } } as unknown as Node;

test('FR-MCP-016 AC-6 / FR-MSG-008 AC-18: a hello under the name of a link this server dials is refused with PEER_NAME_IN_USE, so another holder of a valid key never gets its traffic', async () => {
  const clock = new FakeClock();
  const { corp, azure } = pair(clock);
  corp.manager.start();
  await clock.advance(2_000);
  const impostor = makeNode(clock, { name: 'azure', acceptor: () => corp, settings: { links: [{ ...LINK, name: 'corp' }] } });
  impostor.manager.start();
  await clock.advance(10 * 60_000);
  assert.equal((await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'secret' }, scopes: ALL, hasKeys: false })).status, 'delivered');
  assert.equal(azure.calls.length, 1);
  assert.equal(impostor.calls.length, 0);
  assert.equal(statusOf(impostor.manager, 'corp')?.lastError, 'PEER_NAME_IN_USE');
});

test('FR-MCP-016 AC-6 / FR-MSG-008 AC-18: while that link is down, a hello under its name is still refused and the queued message waits for the real server', async () => {
  const clock = new FakeClock();
  let corp: Node | undefined;
  corp = makeNode(clock, { name: 'corp', acceptor: () => OFFLINE, settings: { links: [LINK] } });
  corp.manager.start();
  await clock.advance(2_000);
  const impostor = makeNode(clock, { name: 'azure', acceptor: () => corp!, settings: { links: [{ ...LINK, name: 'corp' }] } });
  impostor.manager.start();
  await clock.advance(10 * 60_000);
  assert.equal((await corp.manager.sendMessage({ peer: 'azure', args: { target: 'w', prompt: 'secret' }, scopes: ALL, hasKeys: false })).status, 'queued');
  await clock.advance(5_000);
  assert.equal(impostor.calls.length, 0);
  assert.equal(statusOf(impostor.manager, 'corp')?.lastError, 'PEER_NAME_IN_USE');
});


test('FR-MSG-008 AC-9: an inbound connection with a valid key never takes the place of this server\'s outbound link, connected or not', async () => {
  for (const azureOnline of [true, false]) {
    const clock = new FakeClock();
    const azure = makeNode(clock, { name: 'azure' });
    const corp = makeNode(clock, { name: 'corp', acceptor: () => (azureOnline ? azure : OFFLINE), settings: { links: [{ ...LINK, kind: 'contact' as const }] } });
    corp.manager.start();
    await clock.advance(2_000);
    const sent: Rec[] = [];
    const handlers = corp.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { via: 'lan', remoteAddress: '10.0.0.9' });
    handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'azure', epoch: 'x', heartbeatMs: 15_000, key: 'good-key' }));
    await settle();
    assert.equal(sent[0]?.code, 'PEER_NAME_IN_USE');
    assert.deepEqual(corp.manager.list().map((peer) => [peer.name, peer.direction, peer.state]), [['azure', 'outbound', azureOnline ? 'connected' : 'disconnected']]);
  }
});

/** corp dials azure while azure holds its own outbound link named corp of `kind`. */
async function refusedDial(kind: 'contact' | 'room' | undefined) {
  const clock = new FakeClock();
  const refusals: Rec[] = [];
  const wires: Wire[] = [];
  const azure = makeNode(clock, { name: 'azure', acceptor: () => OFFLINE, settings: { links: [{ ...LINK, name: 'corp', ...(kind ? { kind } : {}) }] } });
  azure.manager.start();
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, wires, settings: { links: [{ ...LINK, kind: 'contact' as const }] }, onRefused: (info) => refusals.push({ ...info }) });
  corp.manager.start();
  await clock.advance(0);
  return { bye: wires[0]!.fromAcceptor[0]!, refusals };
}

test('FR-MSG-008 AC-15: a PEER_NAME_IN_USE bye names the refusing link kind (contact, room, none) and the refusal hook reports code, link name and kind', async () => {
  for (const [kind, named] of [['contact', 'contact'], ['room', 'room'], [undefined, 'none']] as const) {
    const { bye, refusals } = await refusedDial(kind);
    assert.deepEqual(bye, { t: 'bye', code: 'PEER_NAME_IN_USE', kind: named });
    assert.deepEqual(refusals, [{ code: 'PEER_NAME_IN_USE', name: 'azure', refusingKind: named }]);
  }
});

test('FR-MSG-008 AC-15: a bye without the kind field (a server not yet upgraded) reads as unknown, and other refusals carry unknown too', async () => {
  const clock = new FakeClock();
  const refusals: Rec[] = [];
  const oldServer = { manager: { createChallenge: () => undefined, accept: (socket: { send(t: string): void; close(): void }) => ({
    onText: () => { socket.send(JSON.stringify({ t: 'bye', code: 'PEER_NAME_IN_USE' })); socket.close(); },
    onClose() {},
  }) } } as unknown as Node;
  const corp = makeNode(clock, { name: 'corp', acceptor: () => oldServer, settings: { links: [LINK] }, onRefused: (info) => refusals.push({ ...info }) });
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(refusals, [{ code: 'PEER_NAME_IN_USE', name: 'azure', refusingKind: 'unknown' }]);

  const wrongKey: Rec[] = [];
  const azure2 = makeNode(clock, { name: 'azure' });
  const corp2 = makeNode(clock, { name: 'corp2', acceptor: () => azure2, settings: { links: [{ ...LINK, accessKey: 'bad' }] }, onRefused: (info) => wrongKey.push({ ...info }) });
  corp2.manager.start();
  await clock.advance(0);
  assert.deepEqual(wrongKey, [{ code: 'PEER_AUTH_FAILED', name: 'azure', refusingKind: 'unknown' }]);
});

// ---- #277: one link per server pair, at the messenger level with real keys ----

interface MessengerServer {
  manager: PeerLinkManager;
  net: MessengerNet;
  keys: MessengerKeyStore;
  settings: () => PeerLinkSettings;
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
  const checkHello = async (credential: MessengerCredential, request: unknown, node: string) => {
    const auth = keys.authenticate(credential, node);
    if (!auth) {
      hellos.delete(node);
      return { ok: false as const, code: 'PEER_AUTH_FAILED' };
    }
    const bound = keys.bound(credential);
    const messengerKey = bound?.node.toLowerCase() === node.toLowerCase();
    hellos.set(node, { listener: acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey, contactKey: messengerKey && bound?.kind === 'contact' });
    return { ok: true as const, scopes: auth.scopes };
  };
  const manager = createPeerLinkManager({
    clock,
    random: () => 0.5,
    createEpoch: () => `${name}-e${++epochCount}`,
    dial: (link, handlers) => connectWire(handlers, (network.get(new URL(link.url).hostname) ?? OFFLINE).manager, { via: 'lan', remoteAddress: address }, wires),
    authenticate: (key, request, node) => checkHello(key, request, node),
    authenticateProof: (proof, request, node) => checkHello(proof, request, node),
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

test('FR-MCP-016 AC-10 repro 2026-12-11 (bg-itest): a hello carrying my own name and my own bgc1 token is refused, I never become my own contact, and the token still pairs another node', async () => {
  const clock = new FakeClock();
  const network = new Map<string, MessengerServer>();
  const self = await messengerServer(clock, 'bg-itest', '10.0.0.5', network);
  const issued = self.net.connectionCode();
  assert.equal(issued.ok, true);
  const token = JSON.parse(Buffer.from((issued as { code: string }).code.split('.')[1]!, 'base64url').toString('utf8')).token as string;
  const hello = (node: string) => JSON.stringify({ t: 'hello', v: 1, node, epoch: 'x', heartbeatMs: 15_000, key: token });

  const sent: Rec[] = [];
  self.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { via: 'lan', remoteAddress: '10.0.0.5' }).onText(hello('bg-itest'));
  await settle();
  assert.deepEqual(sent, [{ t: 'bye', code: 'PEER_NAME_IS_SELF' }]);
  assert.equal(self.net.contactsView().some((contact) => contact.name.toLowerCase() === 'bg-itest'), false);
  assert.equal(self.manager.list().length, 0);

  const other: Rec[] = [];
  self.manager.accept({ send: (t) => other.push(JSON.parse(t)), close: () => {} }, { via: 'lan', remoteAddress: '10.0.0.6' }).onText(hello('corp'));
  await settle();
  assert.equal(other[0]?.t, 'welcome', 'the refused self hello did not spend the one-time pairing token');
});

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

// FR-MSG-008 AC-10 (FND-501): the receiver fetches the key and converts its link after its answer to the request leaves,
// so restarting that link never loses the answer.
test('FR-MSG-008 AC-10 (FND-501): on the real stack a participant that consented first is told accepted, fetches the key over the same connection and ends a connected contact', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.equal((await alpha.net.addParticipantContact('zulu')).via, 'none');
  const added = await zulu.net.addParticipantContact('alpha');
  assert.deepEqual(added, { ok: true, via: 'peer', state: 'accepted' });
  await settleBoth(clock, alpha, zulu);
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
  assert.equal(zulu.keys.allowedRooms('alpha'), 'all');
  assert.deepEqual(alpha.settings().links.map((link) => link.kind), ['contact']);
});

test('FR-MSG-008 AC-10: on the real stack a request waits as a card, issues no key, and accepting it fetches the key and converts the room link', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  assert.deepEqual(zulu.keys.contactNodes(), [], 'no key before alpha accepts');
  const [card] = alpha.net.requestsView();
  assert.equal((await alpha.net.acceptRequest(card!.id)).ok, true);
  await settleBoth(clock, alpha, zulu);
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
  assert.deepEqual(alpha.settings().links.map((link) => link.kind), ['contact']);
});

// FR-MSG-008 AC-10 (FND-602): a room-key holder gets no contact key on demand once the request it declined is gone.
test('FR-MSG-008 AC-10 (FND-602): on the real stack, after the receiver declined, a key request over its connection gets no contact key', async () => {
  const { clock, alpha, zulu } = await roomGuestAndHost();
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  const [card] = alpha.net.requestsView();
  assert.equal((await alpha.net.declineRequest(card!.id)).ok, true);
  await settleBoth(clock, alpha, zulu);
  const answer = await alpha.manager.call({ peer: 'zulu', tool: MESSENGER_CONTACT_KEY_TOOL, arguments: { name: 'alpha' }, scopes: [] });
  assert.equal(answer.ok, false);
  assert.deepEqual(zulu.keys.contactNodes(), []);
});

// FR-MSG-008 AC-10 (FND-601): the key answer is lost, so the receiver keeps its card; accepting again fetches the same key.
test('FR-MSG-008 AC-10 (FND-601): on the real stack a key answer that is lost leaves the card, and accepting it again gets the same key and ends a connected contact', async () => {
  const wires: Wire[] = [];
  const { clock, alpha, zulu } = await roomGuestAndHost(wires);
  assert.deepEqual(await zulu.net.addParticipantContact('alpha'), { ok: true, via: 'peer', state: 'pending' });
  const [card] = alpha.net.requestsView();
  for (const wire of wires) wire.dropToDialer = true;
  const accepting = alpha.net.acceptRequest(card!.id);
  await clock.advance(31_000);
  assert.equal((await accepting).ok, false);
  for (const wire of wires) wire.dropToDialer = false;
  await settleBoth(clock, alpha, zulu);
  const [still] = alpha.net.requestsView();
  assert.ok(still, 'the card stays after a failed accept');
  assert.equal((await alpha.net.acceptRequest(still!.id)).ok, true);
  await settleBoth(clock, alpha, zulu);
  assert.deepEqual([contactState(alpha, 'zulu'), contactState(zulu, 'alpha')], ['connected', 'connected']);
  assert.deepEqual(zulu.keys.contactNodes(), ['alpha']);
});

test('FR-MSG-008 AC-9 (review K1): a hello under the name of my outbound link written in other letter case is refused too', async () => {
  const clock = new FakeClock();
  const corp = makeNode(clock, { name: 'corp', acceptor: () => OFFLINE, settings: { links: [{ ...LINK, kind: 'contact' as const }] } });
  corp.manager.start();
  await clock.advance(0);
  const sent: Rec[] = [];
  const handlers = corp.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { remoteAddress: '10.0.0.9' });
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'AZURE', epoch: 'x', heartbeatMs: 15_000, key: 'good-key' }));
  await settle();
  assert.deepEqual([sent[0]?.code, sent[0]?.kind], ['PEER_NAME_IN_USE', 'contact']);
  assert.deepEqual(corp.manager.list().map((peer) => peer.name), ['azure']);
});

test('FR-MSG-008 AC-17 (review FND-003): an admitted inbound connection reports connect and, when it ends, disconnect; a hello refused PEER_NAME_IN_USE reports neither', async () => {
  const clock = new FakeClock();
  const events: string[] = [];
  const azure = makeNode(clock, {
    name: 'azure',
    onConnected: (info) => events.push(`up ${info.direction} ${info.name}`),
    onDisconnected: (info) => events.push(`down ${info.direction} ${info.name}`),
  });
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, settings: { links: [LINK] } });
  corp.manager.start();
  await clock.advance(0);
  assert.deepEqual(events, ['up inbound corp']);
  azure.manager.dropPeer('corp');
  await clock.advance(0);
  assert.deepEqual(events, ['up inbound corp', 'down inbound corp']);

  const refusing = makeNode(clock, {
    name: 'refusing',
    acceptor: () => OFFLINE,
    settings: { links: [{ ...LINK, kind: 'contact' as const }] },
    onConnected: (info) => events.push(`up ${info.direction} ${info.name}`),
    onDisconnected: (info) => events.push(`down ${info.direction} ${info.name}`),
  });
  refusing.manager.start();
  await clock.advance(0);
  events.length = 0;
  const sent: Rec[] = [];
  const handlers = refusing.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { remoteAddress: '10.0.0.9' });
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'azure', epoch: 'x', heartbeatMs: 15_000, key: 'good-key' }));
  await settle();
  assert.equal(sent[0]?.code, 'PEER_NAME_IN_USE');
  assert.deepEqual(events, []);
});

// FR-MSG-008 AC-10/AC-17 (review FND-102, declared limit): server/src/index.ts hands how a hello authenticated to
// onConnected through a map keyed by node name, written when authenticate resolves. That needs the manager to
// admit the connection in the same turn as authenticate resolves, with no await in between: another hello of the
// same name could otherwise rewrite the entry first. (Two hellos of one name whose checks finish in the same batch
// of microtasks can still mix it up; that part stays a declared limit.) Characterization test of the ordering.
test('FR-MSG-008 AC-10 AC-17 (FND-102): onConnected runs in the same turn as authenticate resolves, before any other continuation of that resolution', async () => {
  const clock = new FakeClock();
  const handOff = new Map<string, string>();
  let release!: (value: { ok: true; scopes: string[] }) => void;
  let authenticated: Promise<{ ok: true; scopes: string[] }> | undefined;
  const seen: string[] = [];
  const azure = makeNode(clock, {
    name: 'azure',
    authenticate: (_key, _request, node) => {
      authenticated = new Promise<{ ok: true; scopes: string[] }>((resolve) => { release = resolve; })
        .then((result) => { handOff.set(node, 'this hello'); return result; });
      return authenticated;
    },
    onConnected: (info) => { seen.push(handOff.get(info.name) ?? 'nothing'); },
  });
  const sent: Rec[] = [];
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, { remoteAddress: '10.0.0.9' });
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'corp', epoch: 'x', heartbeatMs: 15_000, key: 'k' }));
  assert.ok(authenticated, 'the hello is checked as soon as it arrives');
  // A second hello of the same name whose check finishes right after: its continuation is queued behind the manager's.
  void authenticated.then(() => { handOff.set('corp', 'a later hello'); });
  release({ ok: true, scopes: [] });
  await settle();
  assert.equal(sent[0]?.t, 'welcome');
  assert.deepEqual(seen, ['this hello']);
});

test('SEC-BGSTAB-002 AC-1: a frame whose fields are not of their type closes one connection and throws nothing', async () => {
  // JSON can carry an object that String() throws on.
  const odd = { toString: 1, valueOf: 1 };
  for (const frame of [
    { t: 'welcome', heartbeatMs: 5_000, node: 'azure', epoch: odd },
    { t: 'welcome', heartbeatMs: 5_000, node: odd, epoch: 'e', newKey: true, proof: odd },
    { t: 'bye', code: 'PEER_NAME_IN_USE', newKey: true, node: odd, epoch: 'e', heartbeatMs: 5_000 },
    { t: 'bye', code: 'PEER_NAME_IN_USE', newKey: true, node: 'azure', epoch: 'e', heartbeatMs: odd },
  ]) {
    let remote!: PeerDialHandlers;
    const corp = makeNode(new FakeClock(), {
      name: 'corp', settings: { links: [LINK] },
      deps: { dial: (_link, handlers) => { remote = handlers; return { send: () => {}, close: () => {} }; } },
    });
    corp.manager.start();
    remote.onOpen(createPeerChallenge().text);
    assert.doesNotThrow(() => remote.onText(JSON.stringify(frame)), JSON.stringify(frame));
    assert.notEqual(statusOf(corp.manager, 'azure')?.state, 'connected');
  }
  const azure = makeNode(new FakeClock(), { name: 'azure' });
  const sent: Rec[] = [];
  const handlers = azure.manager.accept({ send: (t) => sent.push(JSON.parse(t)), close: () => {} }, {});
  handlers.onText(JSON.stringify({ t: 'hello', v: 1, node: 'corp', epoch: 'e', heartbeatMs: 15_000, key: 'good-key' }));
  await settle();
  assert.doesNotThrow(() => handlers.onText(JSON.stringify({ t: 'msg', epoch: 'e', seq: 1, args: {}, tool: odd })));
  await settle();
  assert.equal((sent.at(-1)?.result as Rec).code, 'PEER_UNKNOWN_TOOL');
  assert.doesNotThrow(() => handlers.onText(JSON.stringify({ t: 'key-saved', sealed: odd })));
  assert.equal(sent.at(-1)?.code, 'PEER_PROTOCOL_ERROR');
});

test('SEC-MSG-003 AC-6: a new key that could not be saved is saved later, while the link stays up', async () => {
  const clock = new FakeClock();
  let kept = 0;
  const azure = makeNode(clock, { name: 'azure', deps: {
    authenticateProof: async (proof) => (proof.matches(peerKeyHash('good-key')) ? { ok: true, scopes: ALL, offersNewKey: true } : { ok: false, code: 'PEER_AUTH_FAILED' }),
    onNewKeyKept: () => { kept += 1; },
  } });
  const saves: boolean[] = [];
  const wires: Wire[] = [];
  const corp = makeNode(clock, { name: 'corp', acceptor: () => azure, wires, settings: { links: [LINK] }, deps: {
    onKeyReplaced: async (link, newKey) => { assert.deepEqual([link.url, newKey === link.accessKey], [LINK.url, false]); saves.push(saves.length > 0); return saves.at(-1)!; },
  } });
  corp.manager.start();
  await clock.advance(0);
  assert.equal(statusOf(corp.manager, 'azure')?.state, 'connected');
  assert.deepEqual([saves, kept], [[false], 0]);
  await clock.advance(60_000);
  assert.deepEqual([saves, kept], [[false, true], 1]);
  await clock.advance(120_000);
  assert.deepEqual([saves, kept, wires.length], [[false, true], 1, 1]);
});
