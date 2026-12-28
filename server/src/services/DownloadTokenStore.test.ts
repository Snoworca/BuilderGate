import assert from 'node:assert/strict';
import test from 'node:test';
import { ErrorCode } from '../utils/errors.js';
import { DownloadTokenStore } from './DownloadTokenStore.js';

test('SEC-BGSTAB-008 AC-7: clear() revokes every download link that was not used yet', () => {
  const store = new DownloadTokenStore();
  const target = { sessionId: 's', path: '/r/a.txt', name: 'a.txt' };
  const old = store.issue(target);
  store.clear();
  assert.equal(store.consume(old), null);
  assert.deepEqual(store.consume(store.issue(target)), target, 'a new one works');
});

test('SEC-BGSTAB-008 AC-7: a request that began before clear() gets no token after it', () => {
  const store = new DownloadTokenStore();
  const target = { sessionId: 's', path: '/r/a.txt', name: 'a.txt' };
  const before = store.beginIssue();
  assert.deepEqual(store.consume(before(target)), target);
  store.clear();
  assert.throws(() => before(target), { code: ErrorCode.INVALID_TOKEN, statusCode: 401 });
  assert.equal(store.size(), 0);
  assert.deepEqual(store.consume(store.beginIssue()(target)), target, 'a later request gets one');
});
