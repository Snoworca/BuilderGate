// Reproduction script for #358 part 2 (kiwi-bug-repro). Run from server/ with: npx tsx repro-358-2.ts [advanceMs]
// Same stubs and steps as testWsRouterPreservesInputQueueAcrossReplayRefresh in src/test-runner.ts;
// the only change is that the wall clock moves forward by advanceMs between handleInput and the ACK.
import { WsRouter } from './src/ws/WsRouter.js';

const advanceMs = Number(process.argv[2] ?? '3001');
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

const snapshotState = { seq: 1, cols: 80, rows: 24, data: 'A', truncated: false, generatedAt: Date.now(), health: 'healthy' as const };
const session = { id: 'session-1', name: 'Session 1', status: 'running', createdAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(), sortOrder: 0 };
const writes: string[] = [];
const sessionManagerStub = {
  getSession: (id: string) => id === session.id ? session : null,
  getLastCwd: () => 'C:\\repo',
  isSessionReady: (id: string) => id === session.id,
  getScreenSnapshot: () => snapshotState,
  getReplayQueueLimit: () => 64,
  writeInput: (_s: string, data: string) => { writes.push(data); return true; },
  writeInputDetailed: (_s: string, data: string) => { writes.push(data); return { ok: true }; },
  resize: () => true,
} as any;
const authServiceStub = { verifyToken: () => ({ valid: true, payload: { sub: 'test-user' } }) } as any;
const router = new WsRouter(authServiceStub, sessionManagerStub, { inputReliabilityMode: 'queue' } as any);
const sent: Array<Record<string, unknown>> = [];
const ws: any = {
  readyState: 1, bufferedAmount: 0,
  send(payload: string, cb?: (e?: Error) => void) { sent.push(JSON.parse(payload)); cb?.(); },
  on() {}, once() {}, off() {}, removeListener() {}, close() {}, terminate() {}, ping() {},
};
try {
  (router as any).clients.set(ws, { clientId: 'client-1', isAlive: true, subscribedSessions: new Set<string>(), replayPendingSessions: new Map() });
  (router as any).handleSubscribe(ws, ['session-1']);
  const firstToken = String(sent[0].replayToken);
  (router as any).handleInput(ws, { type: 'input', sessionId: 'session-1', data: 'preserved', inputSeqStart: 1, inputSeqEnd: 1 });
  offset += advanceMs; // the pause: GC, swap, or a WSL clock correction
  snapshotState.seq = 2;
  snapshotState.data = 'SNAPSHOT-WIRE-MARKER-REFRESH';
  router.refreshReplaySnapshots('session-1');
  const refreshed = sent.find((m) => m.type === 'screen-snapshot' && m.replayToken !== firstToken);
  (router as any).handleScreenSnapshotReady(ws, 'session-1', String(refreshed?.replayToken));
  const rejected = sent.filter((m) => m.type === 'input:rejected').map((m) => ({ reason: m.reason, inputSeqStart: m.inputSeqStart }));
  console.log(JSON.stringify({ advanceMs, writeInput: writes, rejected }));
  console.log(JSON.stringify(writes) === JSON.stringify(['preserved']) ? 'RESULT pass (same as the test)' : "RESULT fail: the test's last assert.deepEqual(writeInput, ['preserved']) would fail");
} finally {
  router.destroy();
}
