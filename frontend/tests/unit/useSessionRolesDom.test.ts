// FR-MEM-010, FR-MEM-014, FR-MEM-016: useSessionRoles keeps the screen in step with the server's role
// registry - the first read and every reconnect (GET /api/roles), the roles:changed and
// roles:approval-closed broadcasts, and the user's decision. The socket and the API are faked.
// Runs through test:unit:session-roles (tsx + module mocks).
// @req FR-MEM-010 FR-MEM-014 FR-MEM-016
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type Handler = (data: unknown) => void;
const handlers = new Map<string, Set<Handler>>();
let status = 'connecting';
const emit = (type: string, data: unknown) => { for (const h of handlers.get(type) ?? []) h(data); };

mock.module('../../src/contexts/WebSocketContext.tsx', {
  namedExports: {
    useWebSocketState: () => ({ status, clientId: null }),
    useWebSocketActions: () => ({
      registerAppEventHandler: (type: string, handler: Handler) => {
        const set = handlers.get(type) ?? new Set<Handler>();
        set.add(handler);
        handlers.set(type, set);
        return () => { set.delete(handler); };
      },
    }),
  },
});

const reads: number[] = [];
let nextSnapshot: unknown = null;
const decisions: Array<[string, string]> = [];
let nextDecision: unknown = { kind: 'decided', state: 'rejected' };
mock.module('../../src/services/api.ts', {
  namedExports: {
    roleApi: {
      snapshot: async () => { reads.push(Date.now()); return structuredClone(nextSnapshot); },
      decide: async (approvalId: string, decision: string) => { decisions.push([approvalId, decision]); return nextDecision; },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { useSessionRoles } = await import('../../src/components/SessionRoles/useSessionRoles.ts');
type SessionRoles = ReturnType<typeof useSessionRoles>;

const ref = (sessionKey: string) => ({ sessionKey, alias: sessionKey, workspaceId: 'w1', workspaceName: 'A', tabOpen: true });
const pending = (approvalId: string, remainingMs = 60_000) => ({
  approvalId, requestedBy: ref('k-req'), candidate: ref('k-new'), currentLead: ref('k-lead'), reason: null,
  replacedLead: 'regular', createdAt: '2026-11-30T00:00:00.000Z', expiresAt: '2026-11-30T00:01:00.000Z', remainingMs,
});
const lead = (sessionKey: string) => ({
  sessionKey, role: 'lead', alias: sessionKey, currentSessionId: null, workspaceId: 'w1', workspaceName: 'A', tabOpen: true,
  registeredBy: { sessionKey: 'r', alias: 'r' }, registeredAt: '2026-11-30T00:00:00.000Z',
});
const snapshot = (leadKey: string | null, approvals: unknown[] = []) => ({
  lead: leadKey ? lead(leadKey) : null, coordinators: [], pendingApprovals: approvals, serverTime: '2026-11-30T00:00:00.000Z',
});

let roles = null as SessionRoles | null;
const keep = (value: SessionRoles) => { roles = value; };
function Harness({ onRender }: { onRender: (value: SessionRoles) => void }) {
  onRender(useSessionRoles());
  return null;
}

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
let root: ReturnType<typeof createRoot> | null = null;
async function mount() {
  handlers.clear();
  reads.length = 0;
  decisions.length = 0;
  root = createRoot(document.createElement('div'));
  await act(async () => { root!.render(React.createElement(Harness, { onRender: keep })); });
  await settle();
}
async function setStatus(next: string) {
  status = next;
  await act(async () => { root!.render(React.createElement(Harness, { onRender: keep })); });
  await settle();
}
test.afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  roles = null;
  status = 'connecting';
});

// @req FR-MEM-014 AC-3 FR-MEM-010 AC-4
test('FR-MEM-014 AC-3 FR-MEM-010 AC-4: the roles are read when the socket connects and again on every reconnect', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1')]);
  await mount();
  assert.equal(reads.length, 0, 'nothing before the socket is up');
  await setStatus('connected');
  assert.equal(reads.length, 1);
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-lead');
  assert.equal(roles!.takeover?.approval.approvalId, 'a1', 'a request waiting before the window opened is shown');
  await setStatus('reconnecting');
  await setStatus('connected');
  assert.equal(reads.length, 2);
});

// @req FR-MEM-014 AC-1 AC-2 FR-MEM-010 AC-1
test('FR-MEM-014 AC-1 AC-2 FR-MEM-010 AC-1: roles:changed redraws at once, without another read', async () => {
  nextSnapshot = snapshot(null);
  await mount();
  await setStatus('connected');
  assert.equal(roles!.snapshot?.lead ?? null, null);
  await act(async () => { emit('roles:changed', snapshot('k-new')); });
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-new');
  await act(async () => { emit('roles:changed', snapshot('k-new', [pending('a2')])); });
  assert.equal(roles!.takeover?.approval.approvalId, 'a2');
  await act(async () => { emit('roles:changed', { nonsense: true }); });
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-new', 'a malformed message changes nothing');
  assert.equal(reads.length, 1);
});

// @req FR-MEM-010 AC-3
test('FR-MEM-010 AC-3: a decision made in another window closes this one quietly', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1')]);
  await mount();
  await setStatus('connected');
  await act(async () => { emit('roles:approval-closed', { approvalId: 'a1', state: 'approved', decidedAt: 'x' }); });
  assert.equal(roles!.takeover, null);
});

// @req FR-MEM-016 AC-1 AC-3
test('FR-MEM-016 AC-1 AC-3: Reject and Replace send their decision; a 200 closes the dialog', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1')]);
  await mount();
  await setStatus('connected');
  nextDecision = { kind: 'decided', state: 'rejected' };
  await act(async () => { roles!.reject(); });
  await settle();
  assert.deepEqual(decisions, [['a1', 'reject']]);
  assert.equal(roles!.takeover, null);
  await act(async () => { emit('roles:changed', snapshot('k-lead', [pending('a2')])); });
  nextDecision = { kind: 'decided', state: 'approved' };
  await act(async () => { roles!.approve(); });
  await settle();
  assert.deepEqual(decisions, [['a1', 'reject'], ['a2', 'approve']]);
  assert.equal(roles!.takeover, null);
});

// @req FR-MEM-010 AC-2 FR-MEM-016 AC-4
test('FR-MEM-010 AC-2 FR-MEM-016 AC-4: a late decision follows the final state the server answers with', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1')]);
  await mount();
  await setStatus('connected');
  nextDecision = { kind: 'closed', state: 'stale', staleReason: 'candidate-closed' };
  await act(async () => { roles!.approve(); });
  await settle();
  assert.equal(roles!.takeover?.phase, 'stale');
  assert.equal(roles!.takeover?.staleReason, 'candidate-closed');
  await act(async () => { roles!.acknowledge(); });
  assert.equal(roles!.takeover, null);
});

// @req FR-MEM-016
test('FR-MEM-016: a refused or lost decision is shown and the dialog stays', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1')]);
  await mount();
  await setStatus('connected');
  nextDecision = { kind: 'failed', message: 'Target session not found.' };
  await act(async () => { roles!.reject(); });
  await settle();
  assert.equal(roles!.takeover?.phase, 'open');
  assert.equal(roles!.takeover?.error, 'Target session not found.');
  assert.equal(roles!.takeover?.busy, false);
});

// @req FR-MEM-016 AC-5
test('FR-MEM-016 AC-5: when the wait runs out on this screen the dialog turns into the timed-out result', async () => {
  nextSnapshot = snapshot('k-lead', [pending('a1', 40)]);
  await mount();
  await setStatus('connected');
  assert.equal(roles!.takeover?.phase, 'open');
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
  assert.equal(roles!.takeover?.phase, 'expired');
});

// @req FR-MEM-013 AC-4
test('FR-MEM-013 AC-4: a server without the registry (503) draws no icon and no dialog', async () => {
  nextSnapshot = null;
  await mount();
  await setStatus('connected');
  assert.equal(roles!.snapshot, null);
  assert.equal(roles!.takeover, null);
});
