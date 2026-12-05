// FR-MSG-002 AC-3: rooms, logs and outboxes survive a restart (contract §2 files).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFileRoomStore, createMemoryRoomStore } from './roomStore.js';
import type { RoomMessage } from './types.js';

const message = (seq: number): RoomMessage => ({
  seq, clientMsgId: `m${seq}`, roomId: 'rm_abc', at: '2026-11-07T00:00:00.000Z', from: { node: 'a', kind: 'human' }, to: [], text: `t${seq}`,
});

for (const [label, make] of [
  ['file', (dir: string) => createFileRoomStore(dir)],
  ['memory', () => createMemoryRoomStore()],
] as const) {
  test(`FR-MSG-002 AC-3 (${label}): log append, outbox, rooms, invites and settings read back`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
    try {
      const store = make(dir);
      await store.appendLog('rm_abc', [message(1), message(2)]);
      await store.appendLog('rm_abc', [message(3)]);
      assert.deepEqual((await store.readLog('rm_abc')).map((m) => m.seq), [1, 2, 3]);
      await store.writeLog('rm_abc', [message(9)]);
      assert.deepEqual((await store.readLog('rm_abc')).map((m) => m.seq), [9]);
      await store.writeOutbox('rm_abc', [{ ...message(0), seq: null }]);
      assert.equal((await store.readOutbox('rm_abc')).length, 1);
      await store.writeOutbox('rm_abc', []);
      assert.deepEqual(await store.readOutbox('rm_abc'), []);
      await store.saveState({ rooms: [], invites: [], approvals: [] });
      await store.saveSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: false });
      const loaded = await store.load();
      assert.deepEqual(loaded, { rooms: [], invites: [], approvals: [], settings: { webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: false } });
      assert.deepEqual(await store.readLog('rm_none'), []);
      await store.writeReceipts('rm_abc', { '3': { targets: 2, delivered: 1, pasted: 1, nodes: ['a'], sessions: ['a::s1'] } });
      assert.deepEqual(await store.readReceipts('rm_abc'), { '3': { targets: 2, delivered: 1, pasted: 1, nodes: ['a'], sessions: ['a::s1'] } });
      assert.deepEqual(await store.readReceipts('rm_none'), {});
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('FR-MSG-002 AC-3: the file store writes one jsonl line per message under rooms/', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    const store = createFileRoomStore(dir);
    await store.appendLog('rm_abc', [message(1), message(2)]);
    const lines = readFileSync(path.join(dir, 'rooms', 'rm_abc.jsonl'), 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]!).text, 't2');
    await assert.rejects(store.appendLog('../evil', [message(1)]), /ROOM_ID_INVALID/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const roomRecord = (id: string) => ({
  room: {
    id, name: id, hostNode: 'a', createdBy: 'a', createdAt: '2026-11-07T00:00:00.000Z', settings: { invitePolicy: 'auto' as const, holdLimit: 20 },
    people: [{ node: 'a', joinedAt: '2026-11-07T00:00:00.000Z', state: 'joined' as const }], sessions: [], agentRun: 0, held: false, lastSeq: 0,
  },
  meta: { readSeq: 0, mySeq: 0, pasted: [], greeted: [], pendingInvites: [] },
});

test('FR-MSG-017 AC-2: rooms.json, invites.json and settings.json keep the previous save as .bak', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    const store = createFileRoomStore(dir);
    await store.saveState({ rooms: [roomRecord('rm_one')], invites: [], approvals: [] });
    await store.saveSettings({ webhookUrl: 'https://chat.example/one', hideMoveSuggestion: false });
    await store.saveState({ rooms: [roomRecord('rm_two')], invites: [], approvals: [] });
    await store.saveSettings({ webhookUrl: 'https://chat.example/two', hideMoveSuggestion: false });
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'rooms.json.bak'), 'utf8')).rooms[0].room.id, 'rm_one');
    assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'invites.json.bak'), 'utf8')), { invites: [], approvals: [] });
    assert.equal(JSON.parse(readFileSync(path.join(dir, 'settings.json.bak'), 'utf8')).webhookUrl, 'https://chat.example/one');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-MSG-017 AC-3: an unreadable state file is moved aside and the .bak is read; with no .bak it starts empty', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    const zeroed = Buffer.alloc(64);
    writeFileSync(path.join(dir, 'rooms.json'), zeroed);
    writeFileSync(path.join(dir, 'rooms.json.bak'), JSON.stringify({ rooms: [roomRecord('rm_saved')] }));
    writeFileSync(path.join(dir, 'invites.json'), zeroed);
    const loaded = await createFileRoomStore(dir).load();
    assert.deepEqual(loaded.rooms.map((record) => record.room.id), ['rm_saved']);
    assert.deepEqual(loaded.invites, []);
    const files = readdirSync(dir);
    assert.equal(files.includes('rooms.json'), false);
    assert.equal(files.includes('invites.json'), false);
    const kept = files.filter((name) => /^rooms\.json\.corrupt-/.test(name));
    assert.equal(kept.length, 1, JSON.stringify(files));
    assert.deepEqual(readFileSync(path.join(dir, kept[0]!)), zeroed);
    assert.equal(files.filter((name) => /^invites\.json\.corrupt-/.test(name)).length, 1, JSON.stringify(files));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, make] of [
  ['file', (dir: string) => createFileRoomStore(dir)],
  ['memory', () => createMemoryRoomStore()],
] as const) {
  test(`FR-MSG-026 AC-1, FR-MSG-015 AC-3 (${label}): settings read back with every key`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
    try {
      const store = make(dir);
      await store.saveSettings({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
      const { settings } = await store.load();
      assert.deepEqual(settings, { webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('FR-MSG-026 AC-1: a stored value of the wrong kind is read as its default, the valid keys stay', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: 'yes' }));
    const { settings } = await createFileRoomStore(dir).load();
    assert.deepEqual(settings, { webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('FR-MSG-017 AC-6, FR-MSG-026 AC-8: an unreadable settings.json is moved aside and every key comes from the .bak, else the defaults', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  const other = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    writeFileSync(path.join(dir, 'settings.json'), Buffer.alloc(64));
    writeFileSync(path.join(dir, 'settings.json.bak'), JSON.stringify({ webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true }));
    const { settings } = await createFileRoomStore(dir).load();
    assert.deepEqual(settings, { webhookUrl: 'https://chat.example/hook', hideMoveSuggestion: true });
    assert.equal(readdirSync(dir).filter((name) => /^settings\.json\.corrupt-/.test(name)).length, 1, JSON.stringify(readdirSync(dir)));
    writeFileSync(path.join(other, 'settings.json'), Buffer.alloc(64));
    writeFileSync(path.join(other, 'settings.json.bak'), Buffer.alloc(64));
    const fallback = (await createFileRoomStore(other).load()).settings;
    assert.deepEqual(fallback, { hideMoveSuggestion: false });
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
  }
});

test('FR-MSG-017 AC-5: NUL bytes left in a room log by a power failure do not hide the messages around them', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
  try {
    mkdirSync(path.join(dir, 'rooms'));
    writeFileSync(path.join(dir, 'rooms', 'rm_abc.jsonl'), `${JSON.stringify(message(1))}\n\0\0\0\0${JSON.stringify(message(2))}\n\0\0\0\0`);
    assert.deepEqual((await createFileRoomStore(dir).readLog('rm_abc')).map((m) => m.seq), [1, 2]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const [label, make] of [
  ['file', (dir: string) => createFileRoomStore(dir)],
  ['memory', () => createMemoryRoomStore()],
] as const) {
  test(`FR-MSG-020 AC-19 (${label}): the received public-room directory is written and read back`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
    try {
      const store = make(dir);
      assert.deepEqual(await store.readDirectory(), []);
      const entry = { roomId: 'rm_pub', name: '릴리즈', hostNode: 'alice', people: 3, joinMode: 'open' as const, announcedAt: '2026-11-28T00:00:00.000Z', seen: false };
      await store.writeDirectory([entry]);
      assert.deepEqual(await store.readDirectory(), [entry]);
      if (label === 'file') assert.deepEqual(await createFileRoomStore(dir).readDirectory(), [entry]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(`FR-MSG-017 AC-4 (${label}): the store lists the rooms that have a log`, async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'bg-rooms-'));
    try {
      const store = make(dir);
      assert.deepEqual(await store.listLogRooms(), []);
      await store.appendLog('rm_abc', [message(1)]);
      await store.writeOutbox('rm_out', [{ ...message(0), seq: null }]);
      await store.writeReceipts('rm_rcp', {});
      assert.deepEqual(await store.listLogRooms(), ['rm_abc']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
