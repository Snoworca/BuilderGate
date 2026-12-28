// SEC-MDE-002 AC-6 (#141): the drafts of all HTML view tokens share one memory budget.
// Run: cwd=server/, npx tsx --test src/services/HtmlViewTokenStore.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { HTML_VIEW_DRAFT_BUDGET_BYTES, HtmlViewTokenStore, isBlobTarget } from './HtmlViewTokenStore.js';

const target = (n: number) => ({ sessionId: 's', userId: 'u', root: '/r', filePath: `p${n}.html` });

test('SEC-MDE-002 AC-6: over the total draft budget the least recently used tokens lose their drafts first, the newest stays', () => {
  assert.equal(HTML_VIEW_DRAFT_BUDGET_BYTES, 64 * 1024 * 1024);
  const clock = { now: 1000 };
  const store = new HtmlViewTokenStore({ now: () => clock.now, draftBudgetBytes: 100 });
  const a = store.issue(target(1));
  const b = store.issue(target(2));
  const c = store.issue(target(3));
  clock.now += 1;
  assert.equal(store.setDraft(a, 's', 'u', Buffer.alloc(40)), 1);
  clock.now += 1;
  assert.equal(store.setDraft(b, 's', 'u', Buffer.alloc(40)), 1);
  clock.now += 1;
  store.use(a); // a is now more recently used than b
  clock.now += 1;
  store.setDraft(c, 's', 'u', Buffer.alloc(40)); // 120 > 100: b goes
  assert.notEqual(store.draft(a), null);
  assert.equal(store.draft(b), null, 'the least recently used draft is dropped');
  assert.notEqual(store.draft(c), null, 'the newest draft stays');
  assert.notEqual(store.use(b), null, 'the token itself stays; its page falls back to the file');

  // One draft larger than the budget still stays as the newest; every other draft goes.
  clock.now += 1;
  store.setDraft(b, 's', 'u', Buffer.alloc(150));
  assert.notEqual(store.draft(b), null);
  assert.equal(store.draft(a), null);
  assert.equal(store.draft(c), null);

  // Replacing a draft counts only the new size.
  clock.now += 1;
  store.setDraft(b, 's', 'u', Buffer.alloc(10));
  store.setDraft(a, 's', 'u', Buffer.alloc(80));
  assert.notEqual(store.draft(a), null);
  assert.notEqual(store.draft(b), null, '10 + 80 fits');
});

test('FR-MSG-039 AC-2: a blob-source token names one room file, is used and revoked like any token, and is never a session token', () => {
  const store = new HtmlViewTokenStore();
  const token = store.issue({ kind: 'blob', userId: 'u', roomId: 'rm_1', id: 'f'.repeat(64) });
  const used = store.use(token);
  assert.ok(used !== null && isBlobTarget(used));
  assert.equal(isBlobTarget(used) ? `${used.roomId}/${used.id}` : '', `rm_1/${'f'.repeat(64)}`);
  assert.equal(store.peek(token, null, 'u'), null, 'the session routes never see a blob token');
  assert.equal(store.setDraft(token, '', 'u', Buffer.from('x')), null, 'no draft replaces the room file');
  assert.equal(store.revoke(token, 'someone else'), false);
  assert.equal(store.revoke(token, 'u'), true);
  assert.equal(store.use(token), null);
  const session = store.issue(target(9));
  assert.equal(isBlobTarget(store.use(session)!), false);
});

test('SEC-BGSTAB-008 AC-7: clear() revokes every token and drops its draft', () => {
  const store = new HtmlViewTokenStore();
  const file = store.issue(target(1));
  const blob = store.issue({ kind: 'blob', userId: 'u', roomId: 'r', id: 'f' });
  store.setDraft(file, 's', 'u', Buffer.from('draft'));
  store.clear();
  assert.equal(store.use(file), null);
  assert.equal(store.draft(file), null);
  assert.equal(store.use(blob), null);
  assert.notEqual(store.use(store.issue(target(2))), null, 'a new one works');
});
