// FR-MEM-013, FR-MEM-014, FR-MEM-025: the role registry on the screen, as values. Who wears which
// icon, which role items a session's menu offers, and what the server's answer to a menu choice
// means. The components only draw what these functions return (docs/design/session-roles-menu.html).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  ROLE_LEADING_WIDTH,
  newerSnapshot,
  readRoleChangeAnswer,
  readRoleSnapshot,
  roleActionHolds,
  roleAnnouncementKey,
  roleChangeRequest,
  roleLeadingWidth,
  roleMenuActions,
  roleNoticeLines,
  roleOfSession,
} from '../../src/components/SessionRoles/roleModel.ts';
import type { RoleMenuAction } from '../../src/components/SessionRoles/roleModel.ts';
import type { RoleItem, RoleSnapshot } from '../../src/components/SessionRoles/roleTypes.ts';

const item = (sessionKey: string, role: 'lead' | 'coordinator', workspaceId = 'w1'): RoleItem => ({
  sessionKey, role, alias: sessionKey, currentSessionId: null, workspaceId, workspaceName: `Project ${workspaceId}`, tabOpen: true,
  registeredBy: { kind: 'user', sessionKey: null, alias: null }, registeredAt: '2026-12-01T00:00:00.000Z',
});
const snapshot = (lead: RoleItem | null, coordinators: RoleItem[] = []): RoleSnapshot => ({
  lead, coordinators, serverTime: '2026-12-01T00:00:00.000Z',
});
const menu = (s: RoleSnapshot | null, sessionKey = 'k-me', workspaceId = 'w1') =>
  roleMenuActions(s, sessionKey, workspaceId).map((entry) => (entry.endsCoordinator ? `${entry.action}+note` : entry.action));

// @req FR-MEM-013 AC-4
test('FR-MEM-013 AC-4: a session has the lead role, a coordinator role, or none; the lead wins a double entry', () => {
  const s = snapshot(item('k-lead', 'lead'), [item('k-coord', 'coordinator'), item('k-lead', 'coordinator')]);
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

// @req FR-MEM-014 AC-3 AC-5
test('FR-MEM-014 AC-3 AC-5: a snapshot without pending approvals is read; anything else is not a snapshot', () => {
  const s = snapshot(item('k-lead', 'lead'), [item('k-coord', 'coordinator', 'w2')]);
  assert.deepEqual(readRoleSnapshot(structuredClone(s)), s);
  assert.deepEqual(readRoleSnapshot(snapshot(null)), snapshot(null));
  assert.equal(readRoleSnapshot(null), null);
  assert.equal(readRoleSnapshot({ lead: null }), null, 'no coordinator list');
  assert.equal(readRoleSnapshot({ lead: 'k-lead', coordinators: [] }), null, 'a lead that is not an item');
});

// The decision table of docs/design/session-roles-menu.html ①: one test per row.
// @req FR-MEM-025 AC-1 AC-4 AC-9
test('FR-MEM-025 AC-1 AC-4 AC-9: no lead, no coordinator in the workspace - set lead first, then set coordinator (A)', () => {
  assert.deepEqual(menu(snapshot(null)), ['set-lead', 'set-coordinator']);
});

// @req FR-MEM-025 AC-5 AC-8 AC-16
test('FR-MEM-025 AC-5 AC-8 AC-16: no lead, this session the coordinator - set lead with the note, then clear coordinator (D′)', () => {
  assert.deepEqual(menu(snapshot(null, [item('k-me', 'coordinator')])), ['set-lead+note', 'clear-coordinator']);
});

// @req FR-MEM-025 AC-1 AC-6
test('FR-MEM-025 AC-1 AC-6: no lead, another coordinator in the workspace - set lead only (E′)', () => {
  assert.deepEqual(menu(snapshot(null, [item('k-other', 'coordinator')])), ['set-lead']);
});

// @req FR-MEM-025 AC-3 AC-7
test('FR-MEM-025 AC-3 AC-7: this session the lead, no coordinator - clear lead only (C)', () => {
  assert.deepEqual(menu(snapshot(item('k-me', 'lead'))), ['clear-lead']);
});

// @req FR-MEM-025 AC-3 AC-7
test('FR-MEM-025 AC-3 AC-7: this session the lead, another coordinator - clear lead only (C)', () => {
  assert.deepEqual(menu(snapshot(item('k-me', 'lead'), [item('k-other', 'coordinator')])), ['clear-lead']);
});

// @req FR-MEM-025 AC-2 AC-4
test('FR-MEM-025 AC-2 AC-4: another session the lead, no coordinator - set coordinator only (B)', () => {
  assert.deepEqual(menu(snapshot(item('k-lead', 'lead', 'w9'))), ['set-coordinator'], 'a lead in another workspace too');
  assert.deepEqual(menu(snapshot(item('k-lead', 'lead'))), ['set-coordinator'], 'a lead in this workspace');
});

// @req FR-MEM-025 AC-2 AC-5
test('FR-MEM-025 AC-2 AC-5: another session the lead, this session the coordinator - clear coordinator only (D)', () => {
  assert.deepEqual(menu(snapshot(item('k-lead', 'lead'), [item('k-me', 'coordinator')])), ['clear-coordinator']);
});

// @req FR-MEM-025 AC-2 AC-6
test('FR-MEM-025 AC-2 AC-6: another lead and another coordinator in the workspace - no role items (E)', () => {
  assert.deepEqual(menu(snapshot(item('k-lead', 'lead'), [item('k-other', 'coordinator')])), []);
});

// @req FR-MEM-025 AC-6
test('FR-MEM-025 AC-6: a coordinator of another workspace leaves this workspace open', () => {
  assert.deepEqual(menu(snapshot(item('k-lead', 'lead'), [item('k-other', 'coordinator', 'w2')])), ['set-coordinator']);
});

// @req FR-MEM-025 AC-1
test('FR-MEM-025 AC-1: no registry or no session key - no role items', () => {
  assert.deepEqual(menu(null), []);
  assert.deepEqual(roleMenuActions(snapshot(null), undefined, 'w1'), []);
});

// @req FR-MEM-025 AC-14
test('FR-MEM-025 AC-14: registering is POST /api/roles and releasing is DELETE, each with its role', () => {
  const expected: Record<RoleMenuAction, ReturnType<typeof roleChangeRequest>> = {
    'set-lead': { method: 'POST', role: 'lead' },
    'clear-lead': { method: 'DELETE', role: 'lead' },
    'set-coordinator': { method: 'POST', role: 'coordinator' },
    'clear-coordinator': { method: 'DELETE', role: 'coordinator' },
  };
  for (const [action, request] of Object.entries(expected)) assert.deepEqual(roleChangeRequest(action as RoleMenuAction), request, action);
});

// @req FR-MEM-025 AC-14 AC-18
test('FR-MEM-025 AC-14 AC-18: a 200 carries the new registry, which the screen draws at once', () => {
  const s = snapshot(item('k-me', 'lead'));
  assert.deepEqual(readRoleChangeAnswer('set-lead', 200, s), { kind: 'changed', snapshot: s });
  assert.deepEqual(readRoleChangeAnswer('clear-lead', 200, { nonsense: true }), { kind: 'changed', snapshot: null }, 'a 200 it cannot read is re-read');
});

// @req FR-MEM-025 AC-13
test('FR-MEM-025 AC-13: ROLE_TAKEN names the session that holds the role', () => {
  const body = { error: { code: 'ROLE_TAKEN', current: { sessionKey: 'k-main', alias: 'claude-main' } } };
  assert.deepEqual(readRoleChangeAnswer('set-lead', 409, body), {
    kind: 'taken', role: 'lead', holder: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: null },
  });
  const withWorkspace = { error: { code: 'ROLE_TAKEN', current: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: 'web-front' } } };
  assert.deepEqual(readRoleChangeAnswer('set-lead', 409, withWorkspace), {
    kind: 'taken', role: 'lead', holder: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: 'web-front' },
  });
  assert.deepEqual(readRoleChangeAnswer('set-coordinator', 409, body), {
    kind: 'taken', role: 'coordinator', holder: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: null },
  });
  assert.deepEqual(readRoleChangeAnswer('set-lead', 409, { error: { code: 'ROLE_TAKEN' } }), { kind: 'failed' }, 'no holder to name');
});

// @req FR-MEM-025 AC-13 AC-14
test('FR-MEM-025 AC-13 AC-14: a release already done answers 200, so a release refused is a failure', () => {
  for (const action of ['clear-lead', 'clear-coordinator'] as const) {
    assert.deepEqual(readRoleChangeAnswer(action, 404, { error: { code: 'TARGET_NOT_FOUND' } }), { kind: 'failed' }, action);
    assert.deepEqual(readRoleChangeAnswer(action, 409, { error: { code: 'ROLE_NOT_ASSIGNED' } }), { kind: 'failed' }, action);
    assert.deepEqual(readRoleChangeAnswer(action, 400, { error: { code: 'VALIDATION_ERROR' } }), { kind: 'failed' }, action);
  }
});

// @req FR-MEM-025 AC-14
test('FR-MEM-025 AC-14: ROLE_ALREADY_ASSIGNED on a register is left to the registry to settle', () => {
  assert.deepEqual(readRoleChangeAnswer('set-coordinator', 409, { error: { code: 'ROLE_ALREADY_ASSIGNED' } }), { kind: 'changed', snapshot: null });
});

// @req FR-MEM-025 AC-14 AC-18
test('FR-MEM-025 AC-14 AC-18: any other answer is a failure that changes nothing', () => {
  assert.deepEqual(readRoleChangeAnswer('set-lead', 404, { error: { code: 'TARGET_NOT_FOUND' } }), { kind: 'failed' }, 'the tab is gone');
  assert.deepEqual(readRoleChangeAnswer('set-lead', 400, { error: { code: 'VALIDATION_ERROR' } }), { kind: 'failed' });
  assert.deepEqual(readRoleChangeAnswer('clear-lead', 500, null), { kind: 'failed' });
  assert.deepEqual(readRoleChangeAnswer('set-lead', 401, null), { kind: 'failed' });
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: the notice names the holder - the lead with its workspace, the coordinator by name', () => {
  assert.deepEqual(roleNoticeLines({ kind: 'taken', role: 'lead', name: 'claude-main', workspace: 'web-front' }), {
    title: 'sessionRole.taken.lead',
    detail: { key: 'sessionRole.taken.currentLead', params: { name: 'claude-main', workspace: 'web-front' } },
  });
  assert.deepEqual(roleNoticeLines({ kind: 'taken', role: 'lead', name: 'claude-main', workspace: null }), {
    title: 'sessionRole.taken.lead', detail: { key: 'sessionRole.taken.currentLeadName', params: { name: 'claude-main' } },
  }, 'without a workspace the name is still given');
  assert.deepEqual(roleNoticeLines({ kind: 'taken', role: 'coordinator', name: 'shell', workspace: null }), {
    title: 'sessionRole.taken.coordinator',
    detail: { key: 'sessionRole.taken.currentCoordinator', params: { name: 'shell' } },
  });
  assert.deepEqual(roleNoticeLines({ kind: 'failed' }), {
    title: 'sessionRole.change.failed', detail: { key: 'sessionRole.change.retry', params: {} },
  });
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a screen reader hears one sentence for each change', () => {
  assert.equal(roleAnnouncementKey('set-lead'), 'sessionRole.announce.leadSet');
  assert.equal(roleAnnouncementKey('clear-lead'), 'sessionRole.announce.leadCleared');
  assert.equal(roleAnnouncementKey('set-coordinator'), 'sessionRole.announce.coordinatorSet');
  assert.equal(roleAnnouncementKey('clear-coordinator'), 'sessionRole.announce.coordinatorCleared');
});

// @req FR-MEM-025 AC-13 AC-14
test('FR-MEM-025 AC-13 AC-14: a choice counts as done only when the registry now says so', () => {
  const lead = snapshot(item('k-me', 'lead'));
  const coord = snapshot(null, [item('k-me', 'coordinator')]);
  const none = snapshot(null);
  assert.equal(roleActionHolds('set-lead', lead, 'k-me'), true);
  assert.equal(roleActionHolds('set-coordinator', coord, 'k-me'), true);
  assert.equal(roleActionHolds('clear-lead', none, 'k-me'), true);
  assert.equal(roleActionHolds('clear-coordinator', none, 'k-me'), true);
  assert.equal(roleActionHolds('set-coordinator', lead, 'k-me'), false, 'became the lead elsewhere: not a coordinator');
  assert.equal(roleActionHolds('clear-lead', lead, 'k-me'), false, 'still the lead');
  assert.equal(roleActionHolds('set-lead', null, 'k-me'), false, 'no registry to tell');
});

// @req FR-MEM-014 AC-5
test('FR-MEM-014 AC-5: an older registry never replaces a newer one, whichever way it came', () => {
  const at = (time: string) => ({ ...snapshot(null), serverTime: time });
  const newer = at('2026-12-01T00:00:02.000Z');
  const older = at('2026-12-01T00:00:01.000Z');
  assert.equal(newerSnapshot(null, older), older);
  assert.equal(newerSnapshot(newer, older), newer, 'a late answer does not undo a broadcast');
  assert.equal(newerSnapshot(older, newer), newer);
  const same = at('2026-12-01T00:00:02.000Z');
  assert.equal(newerSnapshot(newer, same), same, 'the same time: the one that came last');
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
