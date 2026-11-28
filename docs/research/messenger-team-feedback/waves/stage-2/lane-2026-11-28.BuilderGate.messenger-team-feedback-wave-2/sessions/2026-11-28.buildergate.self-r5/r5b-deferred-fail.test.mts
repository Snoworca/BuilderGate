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
export const failUpdates: Record<string, boolean> = {};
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
    peerSettings: { get: () => settings, update: async (patch: any) => { if (failUpdates[name]) return { ok: false, fieldErrors: { links: "disk" } }; const c = S.validatePeerLinkSettings(patch, settings); if (!c.ok) return { ok: false, fieldErrors: c.fieldErrors }; settings = c.settings; manager.applySettings(settings); return { ok: true }; } },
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

test('r5b: a consented conversion that fails after the converted answer; the receiver then declines the held card; the sender must take back its key', async () => {
  const { clock, alpha, zulu } = await roomPair();
  assert.equal((await alpha.net.addParticipantContact('zulu')).via, 'none');
  failUpdates.alpha = true; // alpha's next link save fails (settings write/validation failure)
  const added = await zulu.net.addParticipantContact('alpha');
  await clock.advance(5_000);
  await alpha.net.whenIdle(); await zulu.net.whenIdle();
  failUpdates.alpha = false;
  console.log('ADDED', JSON.stringify(added));
  console.log('ZULU contacts', JSON.stringify(zulu.net.contactsView()), 'keys', JSON.stringify(zulu.keys.contactNodes()));
  const card = alpha.net.requestsView().find((r: any) => r.kind === 'offer');
  console.log('ALPHA card', JSON.stringify(card), 'links', JSON.stringify(alpha.settings().links.map((l: any) => l.kind)));
  assert.ok(card);
  assert.equal((await alpha.net.declineRequest(card.id)).ok, true);
  await clock.advance(5_000);
  console.log('AFTER DECLINE zulu keys', JSON.stringify(zulu.keys.contactNodes()), 'contacts', JSON.stringify(zulu.net.contactsView()));
  await clock.advance(25 * 60 * 60_000); await zulu.net.tick();
  console.log('AFTER 25h zulu keys', JSON.stringify(zulu.keys.contactNodes()));
  assert.equal(zulu.keys.contactNodes().length, 0, 'decline of the held offer must take back the sender key (as before this round, and as the plain decline path does)');
});
