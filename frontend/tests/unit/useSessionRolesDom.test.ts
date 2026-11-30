// FR-MEM-014, FR-MEM-025: useSessionRoles keeps the screen in step with the server's role registry -
// the first read and every reconnect (GET /api/roles), the roles:changed broadcast - and carries the
// user's menu choices to the server (POST and DELETE /api/roles). The socket and the API are faked.
// Runs through test:unit:session-roles (tsx + module mocks).
// @req FR-MEM-014 FR-MEM-025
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
const changes: Array<[string, string]> = [];
let nextAnswer: () => Promise<unknown> = async () => ({ kind: 'failed' });
mock.module('../../src/services/api.ts', {
  namedExports: {
    roleApi: {
      snapshot: async () => { reads.push(Date.now()); return structuredClone(nextSnapshot); },
      change: async (action: string, sessionKey: string) => { changes.push([action, sessionKey]); return nextAnswer(); },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { useSessionRoles, ROLE_NOTICE_MS } = await import('../../src/components/SessionRoles/useSessionRoles.ts');
type SessionRoles = ReturnType<typeof useSessionRoles>;

const item = (sessionKey: string, role: 'lead' | 'coordinator', workspaceName = 'A') => ({
  sessionKey, role, alias: sessionKey, currentSessionId: null, workspaceId: 'w1', workspaceName, tabOpen: true,
  registeredBy: { kind: 'user', sessionKey: null, alias: null }, registeredAt: '2026-12-01T00:00:00.000Z',
});
const snapshot = (leadKey: string | null, coordinators: string[] = [], workspaceName = 'A') => ({
  lead: leadKey ? item(leadKey, 'lead', workspaceName) : null,
  coordinators: coordinators.map((k) => item(k, 'coordinator')),
  serverTime: '2026-12-01T00:00:00.000Z',
});
const me = { sessionKey: 'k-me', workspaceId: 'w1', name: 'codex-api' };

let roles = null as SessionRoles | null;
const keep = (value: SessionRoles) => { roles = value; };
function Harness({ onRender }: { onRender: (value: SessionRoles) => void }) {
  onRender(useSessionRoles());
  return null;
}

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
let root: ReturnType<typeof createRoot> | null = null;
async function mount() {
  handlers.clear();
  reads.length = 0;
  changes.length = 0;
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(React.createElement(Harness, { onRender: keep })); });
}
async function setStatus(next: string) {
  status = next;
  await act(async () => { root!.render(React.createElement(Harness, { onRender: keep })); });
  await settle();
}
async function connected(first: unknown) {
  nextSnapshot = first;
  await mount();
  await setStatus('connected');
}
const choose = async (action: string) => {
  const entry = roles!.menuFor(me).actions.find((e) => e.action === action);
  assert.ok(entry, `the menu offers ${action}`);
  await act(async () => { roles!.menuFor(me).onAction(entry.action); await flush(); });
};
test.afterEach(async () => {
  mock.timers.reset();
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  roles = null;
  status = 'connecting';
});

// @req FR-MEM-014 AC-3
test('FR-MEM-014 AC-3: the roles are read when the socket connects and again on every reconnect', async () => {
  nextSnapshot = snapshot('k-lead');
  await mount();
  assert.equal(reads.length, 0, 'nothing before the socket is up');
  await setStatus('connected');
  assert.equal(reads.length, 1);
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-lead');
  await setStatus('reconnecting');
  await setStatus('connected');
  assert.equal(reads.length, 2);
});

// @req FR-MEM-014 AC-5
test('FR-MEM-014 AC-5: roles:changed redraws at once, and the menu items follow it', async () => {
  await connected(snapshot(null));
  assert.deepEqual(roles!.menuFor(me).actions.map((e) => e.action), ['set-lead', 'set-coordinator']);
  await act(async () => { emit('roles:changed', snapshot('k-new')); });
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-new');
  assert.deepEqual(roles!.menuFor(me).actions.map((e) => e.action), ['set-coordinator'], 'another lead: no set-lead item');
  await act(async () => { emit('roles:changed', { nonsense: true }); });
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-new', 'a malformed message changes nothing');
  assert.equal(reads.length, 1);
});

// @req FR-MEM-013 AC-4
test('FR-MEM-013 AC-4: a server without the registry (503) draws no icon and offers no role item', async () => {
  await connected(null);
  assert.equal(roles!.snapshot, null);
  assert.deepEqual(roles!.menuFor(me).actions, []);
});

// @req FR-MEM-025 AC-1 AC-18
test('FR-MEM-025 AC-1 AC-18: set as lead sends the choice and draws the answer at once, with no notice', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => ({ kind: 'changed', snapshot: snapshot('k-me') });
  await choose('set-lead');
  assert.deepEqual(changes, [['set-lead', 'k-me']]);
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-me');
  assert.equal(reads.length, 1, 'the answer carried the registry: nothing read again');
  assert.equal(roles!.notice, null);
  assert.deepEqual(roles!.announcement && { action: roles!.announcement.action, name: roles!.announcement.name }, { action: 'set-lead', name: 'codex-api' });
});

// @req FR-MEM-025 AC-5 AC-13
test('FR-MEM-025 AC-5 AC-13: releasing a role that is already gone answers 200 with the registry: no notice', async () => {
  await connected(snapshot(null, ['k-me']));
  nextAnswer = async () => ({ kind: 'changed', snapshot: snapshot(null) });
  await choose('clear-coordinator');
  assert.deepEqual(changes, [['clear-coordinator', 'k-me']]);
  assert.equal(reads.length, 1, 'the answer carried the registry');
  assert.deepEqual(roles!.snapshot?.coordinators, []);
  assert.equal(roles!.notice, null);
  assert.equal(roles!.announcement?.action, 'clear-coordinator');
});

// @req FR-MEM-025 AC-14
test('FR-MEM-025 AC-14: a 200 whose registry cannot be read is read again', async () => {
  await connected(snapshot(null, ['k-me']));
  nextAnswer = async () => ({ kind: 'changed', snapshot: null });
  nextSnapshot = snapshot(null);
  await choose('clear-coordinator');
  assert.equal(reads.length, 2);
  assert.deepEqual(roles!.snapshot?.coordinators, []);
  assert.equal(roles!.notice, null);
});

// @req FR-MEM-014 AC-5 FR-MEM-025 AC-6
test('FR-MEM-014 AC-5 FR-MEM-025 AC-6: a coordinator moved to another workspace frees this one in the menu', async () => {
  const away = (workspaceId: string) => ({ ...snapshot(null, ['k-other']), coordinators: [{ ...item('k-other', 'coordinator'), workspaceId }] });
  await connected(away('w1'));
  assert.deepEqual(roles!.menuFor(me).actions.map((e) => e.action), ['set-lead'], 'this workspace has a coordinator');
  await act(async () => { emit('roles:changed', away('w2')); });
  assert.deepEqual(roles!.menuFor(me).actions.map((e) => e.action), ['set-lead', 'set-coordinator']);
});

// @req FR-MEM-025 AC-14 AC-18
test('FR-MEM-025 AC-14 AC-18: an answer the registry does not bear out is a failure, not a change to announce', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => ({ kind: 'changed', snapshot: null });
  nextSnapshot = snapshot('k-me');
  await choose('set-coordinator');
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-me', 'the registry is read again and drawn');
  assert.equal(roles!.announcement, null, 'nothing announced: the session is not the coordinator');
  assert.deepEqual(roles!.notice?.notice, { kind: 'failed' });
});

// @req FR-MEM-014 AC-5
test('FR-MEM-014 AC-5: a late answer does not undo a newer broadcast', async () => {
  await connected(snapshot(null));
  let release: () => void = () => {};
  nextAnswer = () => new Promise((resolve) => { release = () => resolve({ kind: 'changed', snapshot: { ...snapshot('k-me'), serverTime: '2026-12-01T00:00:01.000Z' } }); });
  const entry = roles!.menuFor(me).actions[0];
  await act(async () => { roles!.menuFor(me).onAction(entry.action); await flush(); });
  await act(async () => { emit('roles:changed', { ...snapshot(null), serverTime: '2026-12-01T00:00:02.000Z' }); });
  await act(async () => { release(); await flush(); });
  assert.equal(roles!.snapshot?.lead, null, 'the broadcast is newer than the answer');
});

// @req FR-MEM-025 AC-13 AC-18
test('FR-MEM-025 AC-13 AC-18: a lead taken first is named with its workspace, and the icon moves to it', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => ({ kind: 'taken', role: 'lead', holder: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: null } });
  nextSnapshot = snapshot('k-main', [], 'web-front');
  await choose('set-lead');
  assert.equal(roles!.snapshot?.lead?.sessionKey, 'k-main', 'the registry is read again');
  assert.deepEqual(roles!.notice?.notice, { kind: 'taken', role: 'lead', name: 'claude-main', workspace: 'web-front' });
  assert.equal(roles!.announcement, null, 'nothing to announce');
});

// @req FR-MEM-025 AC-13 AC-18
test('FR-MEM-025 AC-13 AC-18: the workspace the refusal names is the one shown', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => ({ kind: 'taken', role: 'lead', holder: { sessionKey: 'k-main', alias: 'claude-main', workspaceName: 'web-front' } });
  nextSnapshot = snapshot('k-main', [], 'stale-name');
  await choose('set-lead');
  assert.deepEqual(roles!.notice?.notice, { kind: 'taken', role: 'lead', name: 'claude-main', workspace: 'web-front' });
});

// @req FR-MEM-025 AC-13 AC-18
test('FR-MEM-025 AC-13 AC-18: a coordinator taken first is named', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => ({ kind: 'taken', role: 'coordinator', holder: { sessionKey: 'k-shell', alias: 'shell', workspaceName: null } });
  nextSnapshot = snapshot(null, ['k-shell']);
  await choose('set-coordinator');
  assert.deepEqual(roles!.notice?.notice, { kind: 'taken', role: 'coordinator', name: 'shell', workspace: null });
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: any other failure says so and changes nothing; it is not sent again', async () => {
  await connected(snapshot(null));
  nextAnswer = async () => { throw new Error('offline'); };
  await choose('set-lead');
  assert.deepEqual(roles!.notice?.notice, { kind: 'failed' });
  assert.equal(roles!.snapshot?.lead, null);
  assert.equal(changes.length, 1);
  nextAnswer = async () => ({ kind: 'failed' });
  await choose('set-coordinator');
  assert.deepEqual(roles!.notice?.notice, { kind: 'failed' });
  assert.equal(changes.length, 2);
});

// @req FR-MEM-025 AC-18
test('FR-MEM-025 AC-18: a notice lasts four seconds; a newer one takes its place and its time', async () => {
  await connected(snapshot(null));
  assert.equal(ROLE_NOTICE_MS, 4000);
  mock.timers.enable({ apis: ['setTimeout'] });
  nextAnswer = async () => ({ kind: 'failed' });
  await choose('set-lead');
  const first = roles!.notice;
  assert.ok(first);
  await act(async () => { mock.timers.tick(3000); });
  await choose('set-coordinator');
  assert.notEqual(roles!.notice?.id, first.id, 'the new notice replaced the old one');
  await act(async () => { mock.timers.tick(1500); });
  assert.ok(roles!.notice, 'the old notice\'s time does not end the new one');
  await act(async () => { mock.timers.tick(2500); });
  assert.equal(roles!.notice, null);
});
