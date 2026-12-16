// FR-MSG-001/002/010/015 (contract §9): the messenger REST surface the window uses. Served over
// withLocalHttpServer's pipe/socket, so no TCP port is opened.
import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { withLocalHttpServer } from '../testing/localHttpTestServer.js';
import { createMessengerRoutes } from './messengerRoutes.js';
import { FakeNetwork } from '../services/messenger/testHarness.js';

type Req = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;

/** FR-MSG-029 AC-11: the size keys of the settings view, at their defaults. */
// FR-MSG-034 AC-1: with the photo resize switch, on by default.
const SIZES = { maxFileBytes: 26_214_400, storageLimitBytes: 1_073_741_824, photoResize: true, ccMaxDelayMinutes: 30 } as const;

async function withRoutes(run: (req: Req, net: FakeNetwork) => Promise<void>) {
  const net = new FakeNetwork();
  const alice = await net.add('alice', [{ sessionKey: 'a1', name: 'worker' }]);
  await net.add('bob', [{ sessionKey: 'b1', name: 'api' }]);
  net.befriend('alice', 'bob');
  const app = express();
  app.use(express.json());
  app.use('/api/messenger', createMessengerRoutes({
    rooms: alice.svc,
    net: {
      contactsView: () => [{ name: 'bob', state: 'connected' }],
      requestsView: () => [],
    },
    lan: () => ({ receiving: false }),
  }));
  await withLocalHttpServer(app, async (fixture) => {
    await run(async (method, p, data) => {
      const response = await fixture.request({
        method,
        path: p,
        headers: data === undefined ? {} : { 'content-type': 'application/json' },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      return { status: response.statusCode, json: JSON.parse(response.body || 'null') };
    }, net);
  });
}

test('FR-MSG-001 AC-1, contract §9: create a room, read it, post, read state', async () => {
  await withRoutes(async (req, net) => {
    const created = await req('POST', '/api/messenger/rooms', { name: '결제팀', sessions: ['a1'], people: ['bob'] });
    assert.equal(created.status, 200);
    const id = created.json.room.id as string;
    await net.idle();
    const posted = await req('POST', `/api/messenger/rooms/${id}/messages`, { text: '안녕 @worker' });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.status, 'sequenced');
    const room = await req('GET', `/api/messenger/rooms/${id}?limit=50`);
    assert.equal(room.status, 200);
    assert.deepEqual(room.json.messages.map((m: any) => m.text), ['', '안녕 @worker']);
    assert.equal(room.json.host.online, true);
    const state = await req('GET', '/api/messenger/state');
    assert.equal(state.json.me.name, 'alice');
    assert.deepEqual(state.json.lan, { receiving: false });
    assert.deepEqual(state.json.contacts, [{ name: 'bob', state: 'connected' }]);
    assert.deepEqual(state.json.requests, []);
    assert.equal(state.json.rooms[0].name, '결제팀');
    assert.deepEqual(state.json.sessionRooms, { a1: ['결제팀'] });
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/read`, { seq: 2 })).json.ok, true);
    const search = await req('GET', `/api/messenger/search?q=${encodeURIComponent('안녕')}`);
    assert.equal(search.json.messages.length, 1);
  });
});

test('contract §9: errors carry their code and an HTTP status', async () => {
  await withRoutes(async (req) => {
    const missing = await req('GET', '/api/messenger/rooms/rm_nothere');
    assert.equal(missing.status, 404);
    assert.equal(missing.json.code, 'ROOM_NOT_FOUND');
    const created = await req('POST', '/api/messenger/rooms', { name: 'r', sessions: [], people: [] });
    const bad = await req('POST', `/api/messenger/rooms/${created.json.room.id}/messages`, { text: '@ghost hi' });
    assert.equal(bad.status, 400);
    assert.deepEqual(bad.json, { ok: false, code: 'TARGET_NOT_FOUND', name: 'ghost' });
    assert.equal((await req('POST', '/api/messenger/rooms', { name: '' })).status, 400);
  });
});

// @req FR-MSG-024 AC-7 AC-8
test('FR-MSG-024 AC-7/AC-8: a message carries an optional clientMsgId; a bad one is refused, a repeat answers the stored message', async () => {
  await withRoutes(async (req, net) => {
    const created = await req('POST', '/api/messenger/rooms', { name: 'r', sessions: ['a1'], people: [] });
    const id = created.json.room.id as string;
    await net.idle();
    for (const bad of ['cm_short', 'xx_abcdefgh12', 'cm_has space1', 'cm_' + 'a'.repeat(41), 7]) {
      const refused = await req('POST', `/api/messenger/rooms/${id}/messages`, { text: '안녕', clientMsgId: bad });
      assert.equal(refused.status, 400, String(bad));
      assert.equal(refused.json.code, 'VALIDATION_ERROR', String(bad));
    }
    const posted = await req('POST', `/api/messenger/rooms/${id}/messages`, { text: '안녕', clientMsgId: 'cm_Browser0001' });
    assert.equal(posted.status, 200);
    assert.equal(posted.json.messageId, 'cm_Browser0001');
    const again = await req('POST', `/api/messenger/rooms/${id}/messages`, { text: '안녕', clientMsgId: 'cm_Browser0001' });
    assert.deepEqual([again.status, again.json.messageId, again.json.seq], [200, 'cm_Browser0001', posted.json.seq]);
    const room = await req('GET', `/api/messenger/rooms/${id}?limit=50`);
    assert.equal(room.json.messages.filter((m: any) => m.clientMsgId === 'cm_Browser0001').length, 1);
    const plain = await req('POST', `/api/messenger/rooms/${id}/messages`, { text: '아이디 없이' });
    assert.equal(plain.status, 200, 'clientMsgId stays optional');
  });
});

test('FR-MSG-015: the webhook URL is stored but never returned', async () => {
  await withRoutes(async (req) => {
    const saved = await req('PATCH', '/api/messenger/settings', { webhookUrl: 'https://chat.example/hook?key=SECRET' });
    assert.deepEqual(saved.json, { ok: true, hasWebhook: true, hideMoveSuggestion: false, ...SIZES, agentDownloadDir: '' });
    const state = await req('GET', '/api/messenger/state');
    assert.equal(state.json.hasWebhook, true);
    assert.ok(!JSON.stringify(state.json).includes('SECRET'));
  });
});

test('FR-MSG-026 AC-3 AC-4, FR-MSG-027 AC-4: GET answers the settings view; PATCH changes one key and keeps the others', async () => {
  await withRoutes(async (req, net) => {
    const first = await req('GET', '/api/messenger/settings');
    assert.equal(first.status, 200);
    assert.deepEqual(first.json, { ok: true, hasWebhook: true, hideMoveSuggestion: false, ...SIZES, agentDownloadDir: '' });
    const hidden = await req('PATCH', '/api/messenger/settings', { hideMoveSuggestion: true });
    assert.deepEqual(hidden.json, { ok: true, hasWebhook: true, hideMoveSuggestion: true, ...SIZES, agentDownloadDir: '' });
    const after = await req('GET', '/api/messenger/settings');
    assert.deepEqual(after.json, { ok: true, hasWebhook: true, hideMoveSuggestion: true, ...SIZES, agentDownloadDir: '' }, 'the webhook stays set');
    assert.ok(net.servers.get('alice')!.notes.some((note) => note.reason === 'settings'), 'messenger:changed is sent');
  });
});

test('FR-MSG-026 AC-2: PATCH /settings refuses an unknown key or a bad value with 400 VALIDATION_ERROR naming the key', async () => {
  await withRoutes(async (req) => {
    const unknown = await req('PATCH', '/api/messenger/settings', { colour: 'red' });
    assert.equal(unknown.status, 400);
    assert.deepEqual([unknown.json.code, Object.keys(unknown.json.fieldErrors)], ['VALIDATION_ERROR', ['colour']]);
    const bad = await req('PATCH', '/api/messenger/settings', { hideMoveSuggestion: 1 });
    assert.deepEqual([bad.status, Object.keys(bad.json.fieldErrors)], [400, ['hideMoveSuggestion']]);
    assert.deepEqual((await req('GET', '/api/messenger/settings')).json, { ok: true, hasWebhook: true, hideMoveSuggestion: false, ...SIZES, agentDownloadDir: '' });
  });
});

test('FR-MSG-026 AC-2: PATCH /settings judges the raw body; a body that is not an object is refused, not saved and not broadcast', async () => {
  await withRoutes(async (req, net) => {
    const alice = net.servers.get('alice')!;
    const notes = alice.notes.length;
    let saves = 0;
    const save = alice.store.saveSettings;
    alice.store.saveSettings = async (settings) => { saves += 1; await save(settings); };
    for (const notObject of [[true], []]) {
      const refused = await req('PATCH', '/api/messenger/settings', notObject);
      assert.deepEqual([refused.status, refused.json?.code], [400, 'VALIDATION_ERROR'], JSON.stringify(notObject));
    }
    assert.equal(saves, 0, 'nothing is saved');
    assert.equal(alice.notes.slice(notes).some((note) => note.reason === 'settings'), false, 'no messenger:changed');
    assert.deepEqual((await req('GET', '/api/messenger/settings')).json, { ok: true, hasWebhook: true, hideMoveSuggestion: false, ...SIZES, agentDownloadDir: '' });
  });
});

test('FR-MSG-010 AC-2, FR-MSG-005 AC-3, FR-MSG-012: invite, session settings, resume, transfer, continue, leave', async () => {
  await withRoutes(async (req, net) => {
    const created = await req('POST', '/api/messenger/rooms', { name: '팀', sessions: [], people: [] });
    const id = created.json.room.id as string;
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/invite`, { sessions: ['a1'], people: ['bob'] })).json.ok, true);
    await net.idle();
    const bob = net.servers.get('bob')!;
    assert.equal(bob.svc.state().invites.length, 1);
    assert.equal((await req('PATCH', `/api/messenger/rooms/${id}/sessions/a1`, { enter: false })).json.ok, true);
    const room = await req('GET', `/api/messenger/rooms/${id}`);
    assert.equal(room.json.room.sessions[0].enter, false);
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/resume`)).json.ok, true);
    assert.equal((await req('PATCH', `/api/messenger/rooms/${id}/settings`, { holdLimit: 5 })).json.room.settings.holdLimit, 5);
    assert.match((await req('POST', `/api/messenger/rooms/${id}/invite-code`, {})).json.code, /^bgi1\./);
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/transfer`, { node: 'bob' })).json.code, 'TARGET_NOT_FOUND');
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/continue`)).json.ok, true);
    assert.equal((await req('DELETE', `/api/messenger/rooms/${id}/members/${encodeURIComponent('alice::a1')}`)).json.ok, true);
    assert.equal((await req('POST', `/api/messenger/rooms/${id}/leave`)).json.ok, true);
    assert.equal((await req('POST', '/api/messenger/invites/inv_none/accept', { sessions: [], personOnly: true })).status, 404);
    assert.equal((await req('POST', '/api/messenger/approvals/apr_none', { approve: true })).status, 404);
  });
});

test('FR-MSG-020 AC-7, AC-14, AC-15, AC-20: the directory in /state, join, cancel, seen and closing the person-only notice', async () => {
  await withRoutes(async (req, net) => {
    const bob = net.servers.get('bob')!;
    const open = (await bob.svc.createRoom({ name: '릴리즈', sessions: [], people: [] }) as { room: { id: string } }).room.id;
    const gated = (await bob.svc.createRoom({ name: '보안', sessions: [], people: [] }) as { room: { id: string } }).room.id;
    await bob.svc.updateSettings(gated, { invitePolicy: 'approve' });
    await net.idle();
    const state = await req('GET', '/api/messenger/state');
    assert.deepEqual(state.json.directory.map((entry: any) => entry.roomId).sort(), [open, gated].sort());
    assert.equal(state.json.directory.every((entry: any) => entry.isNew === true), true);
    assert.deepEqual((await req('POST', '/api/messenger/directory/seen')).json, { ok: true });
    assert.equal((await req('GET', '/api/messenger/state')).json.directory.some((entry: any) => entry.isNew), false);

    const joined = await req('POST', `/api/messenger/directory/${open}/join`, { hostNode: 'bob' });
    assert.equal(joined.status, 200);
    assert.equal(joined.json.room.id, open);
    await net.idle();
    assert.equal((await req('GET', '/api/messenger/state')).json.rooms.find((room: any) => room.id === open).joinNotice, true);
    assert.deepEqual((await req('POST', `/api/messenger/rooms/${open}/join-notice/dismiss`)).json, { ok: true });

    assert.equal((await req('POST', `/api/messenger/directory/${gated}/join`, { hostNode: 'bob' })).json.pending, true);
    await net.idle();
    assert.deepEqual((await req('POST', `/api/messenger/directory/${gated}/cancel`, { hostNode: 'bob' })).json, { ok: true });
    assert.equal((await req('POST', '/api/messenger/directory/rm_none/join', { hostNode: 'bob' })).status, 404);
    net.online.delete('bob');
    const offline = await req('POST', `/api/messenger/directory/${gated}/join`, { hostNode: 'bob' });
    assert.equal(offline.status, 409);
    assert.equal(offline.json.code, 'HOST_OFFLINE');
  });
});

test('FR-MSG-020 AC-1, AC-3: a room made over REST is public unless hidden is chosen, and its visibility changes in the settings', async () => {
  await withRoutes(async (req) => {
    const open = await req('POST', '/api/messenger/rooms', { name: '공개', sessions: [], people: [] });
    assert.equal(open.json.room.visibility, 'public');
    const hidden = await req('POST', '/api/messenger/rooms', { name: '숨김', sessions: [], people: [], visibility: 'hidden' });
    assert.equal(hidden.json.room.visibility, 'hidden');
    const changed = await req('PATCH', `/api/messenger/rooms/${hidden.json.room.id}/settings`, { visibility: 'public' });
    assert.equal(changed.json.room.settings.visibility, 'public');
  });
});

test('FR-MSG-020 AC-5, AC-7: a directory join or cancel names the storage PC of the row chosen', async () => {
  await withRoutes(async (req, net) => {
    const bob = net.servers.get('bob')!;
    const gated = (await bob.svc.createRoom({ name: '보안', sessions: [], people: [] }) as { room: { id: string } }).room.id;
    await bob.svc.updateSettings(gated, { invitePolicy: 'approve' });
    await net.idle();
    assert.equal((await req('POST', `/api/messenger/directory/${gated}/join`, { hostNode: 'carol' })).status, 404);
    assert.equal((await req('POST', `/api/messenger/directory/${gated}/join`, { hostNode: 'bob' })).json.pending, true);
    await net.idle();
    assert.equal((await req('POST', `/api/messenger/directory/${gated}/cancel`, { hostNode: 'carol' })).status, 404);
    assert.deepEqual((await req('POST', `/api/messenger/directory/${gated}/cancel`, { hostNode: 'bob' })).json, { ok: true });
  });
});

test('FR-MSG-020 AC-5: a directory join or cancel without a storage PC name is refused as a validation error', async () => {
  await withRoutes(async (req, net) => {
    const bob = net.servers.get('bob')!;
    const open = (await bob.svc.createRoom({ name: '릴리즈', sessions: [], people: [] }) as { room: { id: string } }).room.id;
    await net.idle();
    for (const action of ['join', 'cancel']) {
      for (const payload of [undefined, {}, { hostNode: 7 }, { hostNode: '' }]) {
        const refused = await req('POST', `/api/messenger/directory/${open}/${action}`, payload);
        assert.equal(refused.status, 400, `${action} ${JSON.stringify(payload)}`);
        assert.equal(refused.json.code, 'VALIDATION_ERROR');
        assert.ok(refused.json.fieldErrors?.hostNode, 'names the missing field');
      }
    }
    assert.equal((await req('GET', '/api/messenger/state')).json.rooms.some((room: any) => room.id === open), false, 'nothing was joined');
  });
});

// @req FR-MSG-018 AC-1 AC-7 AC-8 AC-3
test('FR-MSG-018 AC-1, AC-3, AC-7, AC-8: the join contacts answer, retry, notice and acceptance card routes', async () => {
  await withRoutes(async (req, net) => {
    const created = await req('POST', '/api/messenger/rooms', { name: '결제팀', sessions: ['a1'], people: [] });
    const id = created.json.room.id as string;
    await net.idle();
    assert.deepEqual((await req('POST', `/api/messenger/rooms/${id}/join-contacts`, { action: 'skip' })).json, { ok: true });
    assert.deepEqual((await req('GET', `/api/messenger/rooms/${id}`)).json.joinContacts.candidates, []);
    const bad = await req('POST', `/api/messenger/rooms/${id}/join-contacts`, { action: 'later' });
    assert.equal(bad.status, 400);
    assert.equal(bad.json.code, 'VALIDATION_ERROR');
    assert.deepEqual((await req('POST', `/api/messenger/rooms/${id}/join-contacts/notice/dismiss`)).json, { ok: true });
    assert.equal((await req('GET', `/api/messenger/rooms/${id}`)).json.joinContacts.noticeClosed, true, 'the route reached the room');
    assert.equal((await req('POST', '/api/messenger/rooms/rm_missing/join-contacts', { action: 'add' })).status, 404);
    const retry = await req('POST', `/api/messenger/rooms/${id}/join-contacts/bob/retry`);
    assert.equal(retry.status, 400);
    assert.equal(retry.json.code, 'JOIN_CONTACT_NOT_RETRYABLE');
    const card = await req('POST', '/api/messenger/join-cards/bob/accept');
    assert.equal(card.status, 404);
    assert.equal(card.json.code, 'JOIN_CARD_NOT_FOUND');
    assert.equal((await req('POST', '/api/messenger/join-cards/bob/decline')).status, 404);
    const state = await req('GET', '/api/messenger/state');
    assert.deepEqual(state.json.joinCards, []);
  });
});

// @req FR-MSG-018 AC-3 AC-6
test('FR-MSG-018 AC-3, AC-6: the acceptance card routes accept and decline the newcomer they name', async () => {
  await withRoutes(async (req, net) => {
    const alice = net.servers.get('alice')!;
    const bob = net.servers.get('bob')!;
    const created = await req('POST', '/api/messenger/rooms', { name: '결제팀', sessions: [], people: ['bob'] });
    const id = created.json.room.id as string;
    await net.idle();
    const bobInvite = bob.svc.state().invites.find((invite) => invite.room.id === id)!;
    assert.equal((await bob.svc.acceptInvite(bobInvite.id, { personOnly: true, contacts: 'skip' } as never) as { ok: boolean }).ok, true);
    await net.idle();
    for (const name of ['carol', 'dave']) {
      const newcomer = await net.add(name, []);
      net.befriend('bob', name);
      await bob.svc.invite(id, { people: [name] });
      await net.idle();
      const invite = newcomer.svc.state().invites.find((candidate) => candidate.room.id === id)!;
      assert.equal((await newcomer.svc.acceptInvite(invite.id, { personOnly: true, contacts: 'add' } as never) as { ok: boolean }).ok, true);
      await net.idle();
    }
    const cards = (await req('GET', '/api/messenger/state')).json.joinCards as Array<{ newcomer: string }>;
    assert.deepEqual(cards.map((card) => card.newcomer).sort(), ['carol', 'dave'], 'alice has a card for each newcomer');

    assert.deepEqual((await req('POST', '/api/messenger/join-cards/carol/accept')).json, { ok: true });
    assert.deepEqual((await req('POST', '/api/messenger/join-cards/dave/decline')).json, { ok: true });
    await net.idle();
    assert.equal(net.contact('alice', 'carol'), true, 'accept made carol a contact');
    assert.equal(net.contact('alice', 'dave'), false, 'decline did not make dave one');
    assert.deepEqual(alice.participantAdds, ['carol'], 'only the accepted newcomer got my consent');
    assert.deepEqual((await req('GET', '/api/messenger/state')).json.joinCards, []);
  });
});

test('FR-MSG-021 AC-1 AC-2 AC-5: /state carries the local names; PUT sets and clears them and notifies', async () => {
  const { promises: fs } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createLabelStore } = await import('../services/messenger/labels.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-label-routes-'));
  let notified = 0;
  const labels = createLabelStore({ dir, notify: () => { notified += 1; } });
  await labels.load();
  const net = new FakeNetwork();
  const alice = await net.add('alice', []);
  const app = express();
  app.use(express.json());
  app.use('/api/messenger', createMessengerRoutes({ rooms: alice.svc, labels }));
  try {
    await withLocalHttpServer(app, async (fixture) => {
      const req = async (method: string, p: string, data?: unknown) => {
        const response = await fixture.request({
          method, path: p,
          headers: data === undefined ? {} : { 'content-type': 'application/json' },
          body: data === undefined ? undefined : JSON.stringify(data),
        });
        return { status: response.statusCode, json: JSON.parse(response.body || 'null') };
      };
      assert.deepEqual((await req('GET', '/api/messenger/state')).json.labels, { rooms: {}, people: {} });
      assert.equal((await req('PUT', '/api/messenger/labels/rooms/rm_abc', { name: '결제 리뷰' })).status, 200);
      assert.equal((await req('PUT', `/api/messenger/labels/people/${encodeURIComponent('Hong_PC')}`, { name: '김팀장' })).status, 200);
      assert.deepEqual((await req('GET', '/api/messenger/state')).json.labels, { rooms: { rm_abc: '결제 리뷰' }, people: { hong_pc: '김팀장' } });
      const refused = await req('PUT', '/api/messenger/labels/rooms/rm_abc', { name: 'x'.repeat(61) });
      assert.equal(refused.status, 400);
      assert.equal(refused.json.code, 'LABEL_TOO_LONG');
      assert.equal((await req('PUT', '/api/messenger/labels/people/hong_pc', { name: '' })).status, 200);
      assert.deepEqual((await req('GET', '/api/messenger/state')).json.labels.people, {});
      assert.equal(notified, 3);
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

// @req FR-MSG-030 AC-11 AC-16
test('FR-MSG-030 AC-11 AC-16: a store that cannot be used answers 503 and a refused second move 409', async () => {
  await withRoutes(async (req, net) => {
    const alice = net.servers.get('alice')!;
    const refused = await req('PATCH', '/api/messenger/settings', { filesDir: '/mnt/big/files' });
    assert.deepEqual([refused.status, refused.json.code], [503, 'STORAGE_UNAVAILABLE'], 'this test server has no file store');
    const retry = await req('POST', '/api/messenger/settings/storage/retry');
    assert.deepEqual([retry.status, retry.json.code], [503, 'STORAGE_UNAVAILABLE'], 'the retry route calls the service');
    alice.svc.patchSettings = async () => ({ ok: false, code: 'MOVE_IN_PROGRESS' });
    const second = await req('PATCH', '/api/messenger/settings', { logsDir: '/mnt/big/logs' });
    assert.deepEqual([second.status, second.json.code], [409, 'MOVE_IN_PROGRESS']);
  });
});
