import assert from 'node:assert/strict';
import test from 'node:test';
import { DownloadTokenStore } from './DownloadTokenStore.js';

test('SEC-BGSTAB-008 AC-7: clear() revokes every download link that was not used yet', () => {
  const store = new DownloadTokenStore();
  const target = { sessionId: 's', path: '/r/a.txt', name: 'a.txt' };
  const old = store.issue(target);
  store.clear();
  assert.equal(store.consume(old), null);
  assert.deepEqual(store.consume(store.issue(target)), target, 'a new one works');
});
