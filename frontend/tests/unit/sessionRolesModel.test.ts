// FR-MEM-010, FR-MEM-013 .. FR-MEM-016: the role registry on the screen, as values. Who wears which
// icon, how the lead replacement dialog moves between its states, and what it counts down. The
// components only draw what these functions return (docs/design/lead-session-crown.html).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ROLE_LEADING_WIDTH,
  initialRoleState,
  isLowTime,
  readDecisionAnswer,
  remainingRatio,
  remainingSeconds,
  roleLeadingWidth,
  roleOfSession,
  roleReducer,
  shortSessionKey,
  shouldAnnounce,
  takeoverDialogRect,
  takeoverView,
} from '../../src/components/SessionRoles/roleModel.ts';
import type { PendingApproval, RoleItem, RoleSnapshot, SessionRef } from '../../src/components/SessionRoles/roleTypes.ts';

const ref = (sessionKey: string, alias: string, tabOpen = true): SessionRef => ({ sessionKey, alias, workspaceId: 'w1', workspaceName: 'Project A', tabOpen });
const item = (sessionKey: string, role: 'lead' | 'coordinator'): RoleItem => ({
  sessionKey, role, alias: sessionKey, currentSessionId: null, workspaceId: 'w1', workspaceName: 'Project A', tabOpen: true,
  registeredBy: { sessionKey: 'k-reg', alias: 'reg' }, registeredAt: '2026-11-30T00:00:00.000Z',
});
const approval = (approvalId: string, remainingMs = 60_000): PendingApproval => ({
  approvalId,
  requestedBy: ref('k-coord-7f3a0000c21e', 'coord-api'),
  candidate: ref('k-coord-7f3a0000c21e', 'coord-api'),
  currentLead: ref('k-lead-a9d000004b17', 'orchestrator'),
  reason: null,
  replacedLead: 'regular',
  createdAt: '2026-11-30T00:00:00.000Z',
  expiresAt: '2026-11-30T00:01:00.000Z',
  remainingMs,
});
const snapshot = (pendingApprovals: PendingApproval[], lead: RoleItem | null = item('k-lead', 'lead'), coordinators: RoleItem[] = []): RoleSnapshot => ({
  lead, coordinators, pendingApprovals, serverTime: '2026-11-30T00:00:00.000Z',
});
const after = (...actions: Parameters<typeof roleReducer>[1][]) => actions.reduce(roleReducer, initialRoleState);

// @req FR-MEM-013 AC-4
test('FR-MEM-013 AC-4: a session has the lead role, a coordinator role, or none; the lead wins a double entry', () => {
  const s = snapshot([], item('k-lead', 'lead'), [item('k-coord', 'coordinator'), item('k-lead', 'coordinator')]);
  assert.equal(roleOfSession(s, 'k-lead'), 'lead');
  assert.equal(roleOfSession(s, 'k-coord'), 'coordinator');
  assert.equal(roleOfSession(s, 'k-other'), null);
  assert.equal(roleOfSession(s, undefined), null, 'a tab without a session key has no role');
  assert.equal(roleOfSession(null, 'k-lead'), null, 'no registry (503) draws nothing');
});

// @req FR-MEM-013 AC-7
test('FR-MEM-013 AC-7: the icon and its gap take 20px before the name, nothing without a role', () => {
  assert.equal(ROLE_LEADING_WIDTH, 20);
  assert.equal(roleLeadingWidth('lead'), 20);
  assert.equal(roleLeadingWidth('coordinator'), 20);
  assert.equal(roleLeadingWidth(null), 0);
});

// @req FR-MEM-015 AC-2
test('FR-MEM-015 AC-2: a card shows the first four and the last four characters of the session key', () => {
  assert.equal(shortSessionKey('7f3a91d2-55aa-4c0e-b1f1-0d3e2a6bc21e'), '7f3a…c21e');
  assert.equal(shortSessionKey('abcdefghi'), 'abcdefghi', 'nothing to hide in nine characters');
});

// @req FR-MEM-014 AC-1 AC-3
test('FR-MEM-014 AC-1 AC-3: each snapshot replaces the roles the screen draws', () => {
  const first = after({ type: 'snapshot', snapshot: snapshot([], item('k-a', 'lead')), at: 0 });
  assert.equal(roleOfSession(first.snapshot, 'k-a'), 'lead');
  const second = roleReducer(first, { type: 'snapshot', snapshot: snapshot([], item('k-b', 'lead'), [item('k-a', 'coordinator')]), at: 5 });
  assert.equal(roleOfSession(second.snapshot, 'k-b'), 'lead');
  assert.equal(roleOfSession(second.snapshot, 'k-a'), 'coordinator');
});

// @req FR-MEM-010 AC-1 AC-4
test('FR-MEM-010 AC-1 AC-4: a pending request opens the dialog with a deadline counted from when it arrived', () => {
  assert.equal(takeoverView(initialRoleState), null);
  const state = after({ type: 'snapshot', snapshot: snapshot([approval('a1', 52_000)]), at: 1_000 });
  const view = takeoverView(state);
  assert.ok(view);
  assert.equal(view.approval.approvalId, 'a1');
  assert.equal(view.phase, 'open');
  assert.equal(view.deadline, 53_000);
  assert.equal(view.totalMs, 60_000, 'the whole wait is expiresAt minus createdAt, both server times');
  assert.equal(view.queuedCount, 0);
  // A reconnect brings the same request with what is left of its time.
  const again = roleReducer(state, { type: 'snapshot', snapshot: snapshot([approval('a1', 30_000)]), at: 25_000 });
  assert.equal(takeoverView(again)?.deadline, 55_000);
});

// @req FR-MEM-015 AC-7
test('FR-MEM-015 AC-7: one request at a time; the rest are counted and shown in order', () => {
  const state = after({ type: 'snapshot', snapshot: snapshot([approval('a1'), approval('a2'), approval('a3')]), at: 0 });
  assert.equal(takeoverView(state)?.approval.approvalId, 'a1');
  assert.equal(takeoverView(state)?.queuedCount, 2);
  const next = roleReducer(state, { type: 'closed', closed: { approvalId: 'a1', state: 'rejected', decidedAt: 'x' } });
  assert.equal(takeoverView(next)?.approval.approvalId, 'a2');
  assert.equal(takeoverView(next)?.queuedCount, 1);
});

// @req FR-MEM-010 AC-3 FR-MEM-016 AC-3
test('FR-MEM-010 AC-3 FR-MEM-016 AC-3: approved or rejected anywhere closes the dialog without a notice', () => {
  for (const decided of ['approved', 'rejected'] as const) {
    const state = after(
      { type: 'snapshot', snapshot: snapshot([approval('a1')]), at: 0 },
      { type: 'closed', closed: { approvalId: 'a1', state: decided, decidedAt: 'x' } },
    );
    assert.equal(takeoverView(state), null, decided);
  }
  // A request closed while it waited behind another leaves the queue quietly.
  const queued = after(
    { type: 'snapshot', snapshot: snapshot([approval('a1'), approval('a2')]), at: 0 },
    { type: 'closed', closed: { approvalId: 'a2', state: 'expired', decidedAt: 'x' } },
  );
  assert.equal(takeoverView(queued)?.approval.approvalId, 'a1');
  assert.equal(takeoverView(queued)?.queuedCount, 0);
});

// @req FR-MEM-010 AC-3
test('FR-MEM-010 AC-3: a snapshot fetched before a request closed does not bring it back', () => {
  const state = after(
    { type: 'snapshot', snapshot: snapshot([approval('a1')]), at: 0 },
    { type: 'closed', closed: { approvalId: 'a1', state: 'approved', decidedAt: 'x' } },
    { type: 'snapshot', snapshot: snapshot([approval('a1')]), at: 10 },
  );
  assert.equal(takeoverView(state), null);
});

// @req FR-MEM-010 AC-3
test('FR-MEM-010 AC-3: an open request missing from a newer snapshot closes quietly', () => {
  const state = after(
    { type: 'snapshot', snapshot: snapshot([approval('a1'), approval('a2')]), at: 0 },
    { type: 'snapshot', snapshot: snapshot([approval('a2')]), at: 10 },
  );
  assert.equal(takeoverView(state)?.approval.approvalId, 'a2');
});

// @req FR-MEM-016 AC-4
test('FR-MEM-016 AC-4: a request that went stale stays open in the stale state with its reason', () => {
  for (const staleReason of ['candidate-closed', 'lead-changed'] as const) {
    const state = after(
      { type: 'snapshot', snapshot: snapshot([approval('a1')]), at: 0 },
      { type: 'closed', closed: { approvalId: 'a1', state: 'stale', staleReason, decidedAt: 'x' } },
      { type: 'snapshot', snapshot: snapshot([]), at: 10 },
    );
    const view = takeoverView(state);
    assert.equal(view?.phase, 'stale', staleReason);
    assert.equal(view?.staleReason, staleReason);
    assert.equal(takeoverView(roleReducer(state, { type: 'acknowledge' })), null, 'OK closes it');
  }
});

// @req FR-MEM-016 AC-5
test('FR-MEM-016 AC-5: a request that timed out stays as a result until the user confirms it', () => {
  const byServer = after(
    { type: 'snapshot', snapshot: snapshot([approval('a1'), approval('a2')]), at: 0 },
    { type: 'closed', closed: { approvalId: 'a1', state: 'expired', decidedAt: 'x' } },
    { type: 'snapshot', snapshot: snapshot([approval('a2')]), at: 10 },
  );
  assert.equal(takeoverView(byServer)?.phase, 'expired');
  assert.equal(takeoverView(byServer)?.approval.approvalId, 'a1');
  assert.equal(takeoverView(byServer)?.queuedCount, 1);
  const next = roleReducer(byServer, { type: 'acknowledge' });
  assert.equal(takeoverView(next)?.approval.approvalId, 'a2', 'the next request follows the confirmation');
  assert.equal(takeoverView(next)?.phase, 'open');
  // The screen's own clock reaches the deadline before the server's message arrives.
  const local = after({ type: 'snapshot', snapshot: snapshot([approval('a1', 5_000)]), at: 0 }, { type: 'tick', at: 4_999 });
  assert.equal(takeoverView(local)?.phase, 'open');
  assert.equal(takeoverView(roleReducer(local, { type: 'tick', at: 5_000 }))?.phase, 'expired');
  // ...and when the server then says expired, the result stays as it is.
  const both = roleReducer(roleReducer(local, { type: 'tick', at: 5_000 }), { type: 'closed', closed: { approvalId: 'a1', state: 'expired', decidedAt: 'x' } });
  assert.equal(takeoverView(both)?.phase, 'expired');
  // Confirmed before the server's message arrives (a dropped socket): the same request does not come back.
  const confirmed = after(
    { type: 'snapshot', snapshot: snapshot([approval('a1', 5_000), approval('a2')]), at: 0 },
    { type: 'tick', at: 5_000 },
    { type: 'acknowledge' },
  );
  assert.equal(takeoverView(confirmed)?.approval.approvalId, 'a2');
  assert.equal(takeoverView(roleReducer(confirmed, { type: 'snapshot', snapshot: snapshot([approval('a1', 0), approval('a2')]), at: 6_000 }))?.approval.approvalId, 'a2');
});

// @req FR-MEM-016 AC-1 AC-2
test('FR-MEM-016: a decision in flight disables the buttons; a failure is shown and lets the user try again', () => {
  const open = after({ type: 'snapshot', snapshot: snapshot([approval('a1')]), at: 0 });
  const busy = roleReducer(open, { type: 'deciding', approvalId: 'a1' });
  assert.equal(takeoverView(busy)?.busy, true);
  const failed = roleReducer(busy, { type: 'failed', approvalId: 'a1', message: 'network down' });
  assert.equal(takeoverView(failed)?.busy, false);
  assert.equal(takeoverView(failed)?.error, 'network down');
  assert.equal(takeoverView(roleReducer(failed, { type: 'deciding', approvalId: 'a1' }))?.error, null, 'a new attempt clears the old error');
  // A late answer about a request the dialog has moved past does not touch the one on screen.
  assert.equal(roleReducer(open, { type: 'failed', approvalId: 'gone', message: 'late' }), open);
  assert.equal(roleReducer(open, { type: 'deciding', approvalId: 'gone' }), open);
});

// @req FR-MEM-015 AC-6
test('FR-MEM-015 AC-6: whole seconds left, a warning at 10 or less, read aloud only at 30 and 10', () => {
  assert.equal(remainingSeconds(10_000, 0), 10);
  assert.equal(remainingSeconds(10_000, 1), 10, 'a started second still counts');
  assert.equal(remainingSeconds(10_000, 9_001), 1);
  assert.equal(remainingSeconds(10_000, 12_000), 0);
  assert.equal(isLowTime(11), false);
  assert.equal(isLowTime(10), true);
  assert.deepEqual([60, 31, 30, 29, 11, 10, 9, 0].filter(shouldAnnounce), [30, 10]);
  assert.equal(remainingRatio({ deadline: 30_000, totalMs: 60_000 }, 0), 0.5);
  assert.equal(remainingRatio({ deadline: 30_000, totalMs: 60_000 }, 40_000), 0);
  assert.equal(remainingRatio({ deadline: 90_000, totalMs: 60_000 }, 0), 1);
});

// @req FR-MEM-010 AC-2 FR-MEM-016 AC-4
test('FR-MEM-010 AC-2: a late decision is answered 409 with the final state, which the dialog follows', () => {
  assert.deepEqual(readDecisionAnswer(200, { ok: true, state: 'approved' }), { kind: 'decided', state: 'approved' });
  assert.deepEqual(
    readDecisionAnswer(409, { error: { code: 'APPROVAL_CLOSED', state: 'stale', staleReason: 'lead-changed' } }),
    { kind: 'closed', state: 'stale', staleReason: 'lead-changed' },
  );
  assert.deepEqual(readDecisionAnswer(409, { error: { code: 'APPROVAL_CLOSED', state: 'rejected' } }), { kind: 'closed', state: 'rejected' });
  assert.deepEqual(readDecisionAnswer(404, { error: { code: 'TARGET_NOT_FOUND' } }), { kind: 'failed' });
  assert.deepEqual(readDecisionAnswer(409, { error: { code: 'SOMETHING_ELSE' } }), { kind: 'failed' });
  assert.deepEqual(readDecisionAnswer(200, null), { kind: 'failed' });
});

// @req FR-MEM-015 AC-8
test('FR-MEM-015 AC-8: on a phone the dialog is the screen width less 16px; elsewhere 500px, centred', () => {
  // Whether the screen is a phone is the app's one layout rule (MOBILE_LAYOUT_QUERY), which also
  // covers a phone on its side; the dialog asks it and passes the answer here.
  assert.deepEqual(
    { x: takeoverDialogRect({ width: 390, height: 800 }, true).x, width: takeoverDialogRect({ width: 390, height: 800 }, true).width },
    { x: 8, width: 374 },
  );
  assert.equal(takeoverDialogRect({ width: 844, height: 390 }, true).width, 844 - 16, 'a phone on its side');
  const desktop = takeoverDialogRect({ width: 1600, height: 900 }, false);
  assert.equal(desktop.width, 500);
  assert.equal(desktop.x, 550);
  assert.equal(takeoverDialogRect({ width: 844, height: 390 }, false).width, 500, 'a short desktop window is not a phone');
  assert.ok(takeoverDialogRect({ width: 390, height: 500 }, true).height <= 500 - 16, 'fits a short screen');
});

const SRC = new URL('../../src/', import.meta.url);
const css = (rel: string) => readFileSync(new URL(rel, SRC), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const block = (text: string, selector: string) => {
  const at = text.indexOf(`${selector} {`);
  assert.ok(at >= 0, `no rule for ${selector}`);
  return text.slice(at, text.indexOf('}', at));
};

// @req FR-MEM-013 AC-2
test('FR-MEM-013 AC-2: --lead is #fde413 in the dark theme and #806f00 in the light one', () => {
  const tokens = css('styles/tokens.css');
  assert.match(block(tokens, ':root'), /--lead:\s*#fde413;/);
  assert.match(block(tokens, ':root[data-theme="light"]'), /--lead:\s*#806f00;/);
});

// @req FR-MEM-015 AC-8
test('FR-MEM-015 AC-8: on a phone the buttons are 44px tall and the cards hide the session key', () => {
  const sheet = css('components/SessionRoles/SessionRoles.css');
  const phone = sheet.slice(sheet.indexOf('@media (max-width: 767px)'));
  assert.ok(sheet.includes('@media (max-width: 767px)'), 'a phone rule exists');
  assert.match(block(phone, '.lead-takeover-button'), /min-height:\s*var\(--ctl-touch\)/);
  assert.match(block(phone, '.lead-takeover-card-key'), /display:\s*none/);
});
