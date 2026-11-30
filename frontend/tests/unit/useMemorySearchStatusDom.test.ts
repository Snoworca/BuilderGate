// FR-MEM-022 AC-1: useMemorySearchFeed reads GET /api/memory/search-status when the socket connects
// and on every reconnect, then follows the memory:search-status broadcast, into a small store. Only the
// components that read the store draw again (not App). The socket and the API are faked.
// Runs through test:unit:memory-index (tsx + module mocks).
// @req FR-MEM-021 FR-MEM-022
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

let reads = 0;
let nextStatus: unknown = null;
let failNext = false;
let gate: Promise<void> | null = null;
mock.module('../../src/services/api.ts', {
  namedExports: {
    memoryApi: {
      searchStatus: async () => {
        reads += 1;
        if (failNext) throw new Error('network down');
        const answer = structuredClone(nextStatus);
        if (gate) await gate;
        return answer;
      },
    },
  },
});

const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { useMemorySearchFeed, useMemorySearchView } = await import('../../src/components/MemoryIndex/useMemorySearchStatus.ts');
type Store = ReturnType<typeof useMemorySearchFeed>;

const searchStatus = (state: string, busyElapsedMs: number | null = null) => ({
  state, analyzer: 'kiwi', progress: null, since: '2026-11-30T00:00:00.000Z',
  busySince: busyElapsedMs === null ? null : '2026-11-30T00:00:00.000Z', busyElapsedMs, reason: null,
});

let store = null as Store | null;
const renders = { app: 0, reader: 0 };
const onApp = (feed: Store) => { renders.app += 1; store = feed; };
const onReader = () => { renders.reader += 1; };
function Reader({ feed, onRender }: { feed: Store; onRender: () => void }) {
  onRender();
  useMemorySearchView(feed);
  return null;
}
/** Stands in for App: it owns the feed and draws one reader of it. */
function Harness({ onRender }: { onRender: (feed: Store) => void }) {
  const feed = useMemorySearchFeed();
  onRender(feed);
  return React.createElement(Reader, { feed, onRender: onReader });
}
const view = () => store!.get();

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
let root: ReturnType<typeof createRoot> | null = null;
async function mount() {
  handlers.clear();
  reads = 0;
  root = createRoot(document.createElement('div'));
  await act(async () => { root!.render(React.createElement(Harness, { onRender: onApp })); });
  await settle();
}
async function setStatus(next: string) {
  status = next;
  await act(async () => { root!.render(React.createElement(Harness, { onRender: onApp })); });
  await settle();
}
test.afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = null;
  store = null;
  status = 'connecting';
  gate = null;
  failNext = false;
  renders.app = 0;
  renders.reader = 0;
});

// @req FR-MEM-022 AC-1
test('FR-MEM-022 AC-1: the state is read when the socket connects and again on every reconnect', async () => {
  nextStatus = searchStatus('indexing', 4000);
  await mount();
  assert.equal(reads, 0, 'nothing before the socket is up');
  assert.equal(view().received, null);
  await setStatus('connected');
  assert.equal(reads, 1);
  assert.equal(view().received?.status.state, 'indexing');
  assert.equal(view().received?.status.busyElapsedMs, 4000);
  assert.equal(typeof view().received?.receivedAt, 'number');
  assert.equal(view().connected, true);
  nextStatus = searchStatus('ready');
  await setStatus('reconnecting');
  await setStatus('connected');
  assert.equal(reads, 2);
  assert.equal(view().received?.status.state, 'ready');
});

// @req FR-MEM-022 AC-1 FR-MEM-021 AC-4
test('FR-MEM-022 AC-1: memory:search-status updates the store at once; a malformed message changes nothing', async () => {
  nextStatus = searchStatus('idle');
  await mount();
  await setStatus('connected');
  const before = view().received!.receivedAt;
  await act(async () => { emit('memory:search-status', searchStatus('starting', 0)); });
  assert.equal(view().received?.status.state, 'starting');
  assert.ok(view().received!.receivedAt >= before, 'the arrival time is taken again');
  await act(async () => { emit('memory:search-status', { state: 'nonsense' }); });
  assert.equal(view().received?.status.state, 'starting');
  assert.equal(reads, 1, 'a broadcast needs no read');
});

// @req FR-MEM-022 AC-3
test('FR-MEM-022 AC-3: a progress event draws the store\'s readers again, not the component that owns the feed', async () => {
  nextStatus = searchStatus('indexing', 4000);
  await mount();
  await setStatus('connected');
  const app = renders.app;
  const reader = renders.reader;
  for (let done = 1; done <= 3; done += 1) {
    await act(async () => { emit('memory:search-status', { ...searchStatus('indexing', 4000 + done * 1000), progress: { done, total: 10 } }); });
  }
  assert.equal(renders.app, app, 'App is not drawn again');
  assert.equal(renders.reader, reader + 3, 'each event draws the reader');
});

// @req FR-MEM-022 AC-1
test('FR-MEM-022 AC-1: a read still on its way when a broadcast lands is older than it and is dropped', async () => {
  let open!: () => void;
  gate = new Promise((resolve) => { open = resolve; });
  nextStatus = searchStatus('starting', 0);
  await mount();
  await setStatus('connected');
  await act(async () => { emit('memory:search-status', searchStatus('ready')); });
  await act(async () => { open(); });
  await settle();
  assert.equal(view().received?.status.state, 'ready');
});

// @req FR-MEM-022 AC-2
test('FR-MEM-022 AC-2: while the socket is down the store says so, and keeps the last state', async () => {
  nextStatus = searchStatus('indexing', 4000);
  await mount();
  await setStatus('connected');
  await setStatus('reconnecting');
  assert.equal(view().connected, false);
  assert.equal(view().received?.status.state, 'indexing', 'kept for the settings card');
});

// @req FR-MEM-022 AC-1
test('FR-MEM-022 AC-1: a failed read on reconnect keeps the state already held', async () => {
  nextStatus = searchStatus('failed');
  await mount();
  await setStatus('connected');
  await act(async () => { emit('memory:search-status', { ...searchStatus('failed'), reason: 'worker exited' }); });
  failNext = true;
  await setStatus('reconnecting');
  await setStatus('connected');
  assert.equal(reads, 2);
  assert.equal(view().received?.status.reason, 'worker exited');
  assert.equal(view().connected, true);
});

// @req FR-MEM-021 AC-3
test('FR-MEM-021 AC-3: a server without the route (or an unreadable answer) leaves nothing to draw', async () => {
  nextStatus = null;
  await mount();
  await setStatus('connected');
  assert.equal(view().received, null);
});
