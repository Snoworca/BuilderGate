import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as C from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/contacts.ts';
import * as K from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/messenger/keys.ts';
import * as P from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkManager.ts';
import * as S from '/home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-2/server/src/services/peer/peerLinkSettings.ts';
type Rec = Record<string, unknown>;
async function settle() { for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r)); }
class FakeClock {
  t = 0; private nextId = 1; private timers = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => { const id = this.nextId++; this.timers.set(id, { at: this.t + Math.max(0, ms), fn }); return id; };
  clearTimeout = (id: unknown) => { this.timers.delete(id as number); };
  async advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      await settle();
      let next: [number, { at: number; fn: () => void }] | undefined;
      for (const e of this.timers) if (e[1].at <= end && (!next || e[1].at < next[1].at)) next = e;
      if (!next) break;
      this.timers.delete(next[0]); this.t = next[1].at; next[1].fn();
    }
    this.t = end; await settle();
  }
}
const OFFLINE = { manager: { accept: (socket: any) => { setImmediate(() => socket.close()); return { onText() {}, onClose() {} }; } } };
function connectWire(handlers: any, acceptor: any, request: Rec) {
  let open = true; let acc: any;
  const close = () => { if (!open) return; open = false; setImmediate(() => { handlers.onClose('closed'); acc?.onClose('closed'); }); };
  setImmediate(() => {
    if (!open) return;
    acc = acceptor.accept({ send: (t: string) => { if (!open) return; setImmediate(() => handlers.onText(t)); }, close }, request);
    handlers.onOpen();
  });
  return { send: (t: string) => { if (!open) return; setImmediate(() => acc?.onText(t)); }, close };
}
export interface Srv { manager: any; net: any; keys: any; settings: () => any }
export const via: Record<string, string | undefined> = {};
export async function server(clock: FakeClock, name: string, address: string, network: Map<string, Srv>): Promise<Srv> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'r5-'));
  let settings = { ...S.DEFAULT_PEER_LINK_SETTINGS, nodeName: name };
  let n = 0; let e = 0;
  const keys = K.createMessengerKeys({ path: path.join(dir, 'keys.json'), now: () => clock.now(), random: () => `${name}-key-${++n}` });
  let net: any;
  const hellos = new Map<string, any>();
  const manager = P.createPeerLinkManager({
    clock, random: () => 0.5, createEpoch: () => `${name}-e${++e}`,
    dial: (link: any, handlers: any) => connectWire(handlers, (network.get(new URL(link.url).hostname) ?? OFFLINE).manager, (via[name] === 'mcp' ? { remoteAddress: address } : { via: 'lan', remoteAddress: address })),
    authenticate: async (key: string, request: unknown, node: string) => {
      const auth = keys.authenticate(key, node);
      const result = auth ? { ok: true, scopes: auth.scopes } : { ok: false, code: 'PEER_AUTH_FAILED' };
      if (result.ok) {
        const bound = keys.bound(key);
        const messengerKey = bound?.node.toLowerCase() === node.toLowerCase();
        hellos.set(node, { listener: P.acceptedThroughLanListener(request) ? 'lan' : 'mcp', messengerKey, contactKey: messengerKey && bound?.kind === 'contact' });
      } else hellos.delete(node);
      return result;
    },
    callTool: async (tool: string, args: Rec, actor: any) => {
      if (tool === C.MESSENGER_CONTACT_OFFER_TOOL) return net.receiveContactOffer(actor.peer, args);
      if (tool === C.MESSENGER_CONTACT_OFFER_ANSWER_TOOL) return net.receiveContactOfferAnswer(actor.peer, args);
      return { ok: true };
    },
    onConnected: (info: any) => {
      const h = info.direction === 'inbound' ? hellos.get(info.name) : undefined;
      if (h) { hellos.delete(info.name); net?.notePeerHello(info.name, h); }
      net?.onPeerConnected(info);
    },
    onRefused: (info: any) => net?.onPeerRefused(info),
    onDisconnected: (info: any) => net?.onPeerDisconnected(info),
  }, settings);
  net = C.createMessengerNet({
    keys,
    peers: { nodeName: () => manager.nodeName(), list: () => manager.list(), dropPeer: (p: string) => manager.dropPeer(p), call: (input: any) => manager.call(input) },
    peerSettings: { get: () => settings, update: async (patch: any) => { const c = S.validatePeerLinkSettings(patch, settings); if (!c.ok) return { ok: false, fieldErrors: c.fieldErrors }; settings = c.settings; manager.applySettings(settings); return { ok: true }; } },
    lan: { status: () => ({ receiving: true, port: 3334, protocol: 'http' as const, allowList: ['10.0.0.0/8'] }), set: async () => ({ ok: true as const, receiving: true, port: 3334, protocol: 'http' as const, allowList: ['10.0.0.0/8'] }) },
    certificateFingerprint: () => '', lanAddresses: () => [address],
    http: async () => ({ status: 0, body: {}, fingerprint: '' }),
    dataPath: path.join(dir, 'contacts.json'), now: () => clock.now(),
  });
  const s = { manager, net, keys, settings: () => settings };
  network.set(address, s);
  return s;
}
export async function roomPair() {
  const clock = new FakeClock();
  const network = new Map<string, Srv>();
  const alpha = await server(clock, 'alpha', '10.0.0.1', network);
  const zulu = await server(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start(); zulu.manager.start();
  const ticket = zulu.keys.issueRoomTicket({ roomId: 'r1', invitee: 'alpha' });
  assert.equal((await alpha.net.ensureRoomLink({ hostNode: 'zulu', urls: zulu.net.connectInfo().urls, fp: '', token: ticket.token })).ok, true);
  await clock.advance(2_000);
  return { clock, alpha, zulu };
}
const contact = (s: Srv, name: string) => s.net.contactsView().find((c: any) => c.name.toLowerCase() === name);
const link = (s: Srv, name: string) => s.manager.list().find((p: any) => p.name === name);

test('E2E AC-10: host adds a room participant connected inbound; participant accepts the offer card; both end as connected contacts on one link', async () => {
  const { clock, alpha, zulu } = await roomPair();
  const added = await zulu.net.addParticipantContact('alpha');
  assert.deepEqual([added.ok, added.via, added.state], [true, 'peer', 'pending']);
  const card = alpha.net.requestsView().find((r: any) => r.kind === 'offer');
  assert.ok(card);
  assert.equal((await alpha.net.acceptRequest(card.id)).ok, true);
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle(); await zulu.net.whenIdle();
  console.log('zulu peers', JSON.stringify(zulu.manager.list()), 'alpha peers', JSON.stringify(alpha.manager.list()));
  console.log('zulu contacts', JSON.stringify(zulu.net.contactsView()), 'alpha contacts', JSON.stringify(alpha.net.contactsView()));
  assert.equal(contact(zulu, 'alpha')?.state, 'connected');
  assert.equal(contact(alpha, 'zulu')?.state, 'connected');
  assert.equal(zulu.keys.allowedRooms('alpha'), 'all');
  assert.deepEqual(alpha.settings().links.map((l: any) => l.kind), ['contact']);
});

test('E2E AC-10: participant consented first (clicked add), then host adds: converted at once', async () => {
  const { clock, alpha, zulu } = await roomPair();
  assert.equal((await alpha.net.addParticipantContact('zulu')).via, 'none');
  const added = await zulu.net.addParticipantContact('alpha');
  console.log('ADDED', JSON.stringify(added));
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle(); await zulu.net.whenIdle();
  console.log('AFTER zulu contacts', JSON.stringify(zulu.net.contactsView()), 'alpha contacts', JSON.stringify(alpha.net.contactsView()));
  // The pair did convert, yet the adder was told the add failed.
  assert.deepEqual([added.ok, added.state], [true, 'converted']);
  assert.equal(contact(zulu, 'alpha')?.state, 'connected');
  assert.equal(contact(alpha, 'zulu')?.state, 'connected');
  assert.equal(zulu.keys.allowedRooms('alpha'), 'all');
});

test('E2E AC-10: participant declines; host takes back the key and shows no contact', async () => {
  const { clock, alpha, zulu } = await roomPair();
  await zulu.net.addParticipantContact('alpha');
  const card = alpha.net.requestsView().find((r: any) => r.kind === 'offer');
  assert.equal((await alpha.net.declineRequest(card.id)).ok, true);
  await clock.advance(5_000);
  assert.equal(zulu.keys.contactNodes().length, 0);
  assert.equal(contact(zulu, 'alpha'), undefined);
  assert.equal(link(zulu, 'alpha')?.state, 'connected');
});

test('E2E AC-17: a contact connecting through the MCP port shows the note; the new code moves it to the LAN port and replaces its key', async () => {
  const clock = new FakeClock();
  const network = new Map<string, Srv>();
  const alpha = await server(clock, 'alpha', '10.0.0.1', network);
  const zulu = await server(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start(); zulu.manager.start();
  via.alpha = 'mcp';
  const code = zulu.net.connectionCode();
  assert.equal((await alpha.net.redeemCode(code.code)).ok, true);
  await clock.advance(5_000);
  assert.equal(contact(zulu, 'alpha')?.viaMcpPort, true);
  const fresh = zulu.net.reconnectCode('alpha');
  assert.equal(fresh.ok, true);
  via.alpha = 'lan';
  const redeemed = await alpha.net.redeemCode(fresh.code);
  console.log('REDEEM', JSON.stringify(redeemed));
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle(); await zulu.net.whenIdle();
  console.log('Z', JSON.stringify(zulu.net.contactsView()), JSON.stringify(zulu.manager.list()), 'A', JSON.stringify(alpha.net.contactsView()));
  assert.equal(contact(zulu, 'alpha')?.state, 'connected');
  assert.equal(contact(zulu, 'alpha')?.viaMcpPort, undefined);
  assert.equal(contact(alpha, 'zulu')?.state, 'connected');
  via.alpha = undefined;
});

test('probe AC-19: codes redeemed in the other order (zulu first) still end connected on both sides', async () => {
  const clock = new FakeClock();
  const network = new Map<string, Srv>();
  const alpha = await server(clock, 'alpha', '10.0.0.1', network);
  const zulu = await server(clock, 'zulu', '10.0.0.2', network);
  alpha.manager.start(); zulu.manager.start();
  const a = alpha.net.connectionCode(); const z = zulu.net.connectionCode();
  assert.equal((await zulu.net.redeemCode(a.code)).ok, true);
  await clock.advance(5_000);
  assert.equal((await alpha.net.redeemCode(z.code)).ok, true);
  await clock.advance(10 * 60_000);
  await alpha.net.whenIdle(); await zulu.net.whenIdle();
  assert.equal(contact(alpha, 'zulu')?.state, 'connected');
  assert.equal(contact(zulu, 'alpha')?.state, 'connected');
});
