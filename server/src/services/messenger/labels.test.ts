// FR-MSG-021: the names this server shows for rooms and people, kept on this server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLabelStore } from './labels.js';

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'bg-labels-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test('FR-MSG-021 AC-1 AC-2 AC-4: a room name and a person name are set, trimmed and cleared', async () => {
  await withDir(async (dir) => {
    const store = createLabelStore({ dir });
    await store.load();
    assert.deepEqual(store.view(), { rooms: {}, people: {} });
    assert.equal((await store.setRoom('rm_abc', '  결제 리뷰  ')).ok, true);
    assert.equal((await store.setPerson('Hong_PC', '김팀장')).ok, true);
    assert.deepEqual(store.view(), { rooms: { rm_abc: '결제 리뷰' }, people: { hong_pc: '김팀장' } });
    assert.equal((await store.setRoom('rm_abc', '   ')).ok, true);
    assert.equal((await store.setPerson('hong_pc', null)).ok, true);
    assert.deepEqual(store.view(), { rooms: {}, people: {} });
  });
});

test('FR-MSG-021 AC-4: a name over 60 characters or with a control character is refused and nothing changes', async () => {
  await withDir(async (dir) => {
    const store = createLabelStore({ dir });
    await store.load();
    assert.equal((await store.setRoom('rm_abc', '가'.repeat(60))).ok, true);
    assert.deepEqual(await store.setRoom('rm_abc', '가'.repeat(61)), { ok: false, code: 'LABEL_TOO_LONG' });
    assert.deepEqual(await store.setPerson('kim', 'a\u0007b'), { ok: false, code: 'LABEL_INVALID_CHAR' });
    assert.deepEqual(await store.setPerson('kim', 42), { ok: false, code: 'VALIDATION_ERROR' });
    assert.deepEqual(await store.setRoom('../evil', 'x'), { ok: false, code: 'VALIDATION_ERROR' });
    assert.deepEqual(await store.setPerson('', 'x'), { ok: false, code: 'VALIDATION_ERROR' });
    assert.deepEqual(store.view(), { rooms: { rm_abc: '가'.repeat(60) }, people: {} });
  });
});

test('FR-MSG-021 AC-5: names survive a restart and each change notifies', async () => {
  await withDir(async (dir) => {
    let notified = 0;
    const store = createLabelStore({ dir, notify: () => { notified += 1; } });
    await store.load();
    await store.setRoom('rm_abc', '결제');
    await store.setPerson('kim', '김대리');
    assert.equal(notified, 2);
    const again = createLabelStore({ dir });
    await again.load();
    assert.deepEqual(again.view(), { rooms: { rm_abc: '결제' }, people: { kim: '김대리' } });
  });
});

test('FR-MSG-021 AC-5: an unreadable file falls back to its .bak, and with no .bak starts empty', async () => {
  await withDir(async (dir) => {
    const store = createLabelStore({ dir });
    await store.load();
    await store.setRoom('rm_abc', 'first');
    await store.setRoom('rm_abc', 'second');
    const file = path.join(dir, 'labels.json');
    await fs.writeFile(file, '\0\0\0\0');
    const recovered = createLabelStore({ dir });
    await recovered.load();
    assert.deepEqual(recovered.view().rooms, { rm_abc: 'first' });
    await fs.writeFile(file, '{ broken');
    await fs.rm(`${file}.bak`, { force: true });
    const empty = createLabelStore({ dir });
    await empty.load();
    assert.deepEqual(empty.view(), { rooms: {}, people: {} });
  });
});

test('FR-MSG-021 AC-5: entries that are not strings are dropped on load', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'labels.json'), JSON.stringify({ rooms: { rm_a: 'ok', rm_b: 3 }, people: 'x' }));
    const store = createLabelStore({ dir });
    await store.load();
    assert.deepEqual(store.view(), { rooms: { rm_a: 'ok' }, people: {} });
  });
});
