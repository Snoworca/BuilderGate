export interface TerminalObsSessionsInput {
  totalSessions: number;
  degradedSessions: number;
  eventLoopDelay: { mean: number; p99: number };
  memory: { process: { rssMB: number; heapUsedMB: number } };
}

export interface TerminalObsWsInput {
  connectedClients: number;
}

const round1 = (value: number): number => (Number.isFinite(value) ? Math.round(value * 10) / 10 : 0);

/**
 * The once-a-minute `[TerminalObs]` payload.
 * @req OBS-BGSTAB-013 AC-1 AC-2
 */
export function formatTerminalObsStatus<S extends TerminalObsSessionsInput, W extends TerminalObsWsInput>(
  input: { sessions: S; ws: W },
  detailed: boolean,
): string {
  // AC-2: the diagnostics setting keeps the full snapshot, per-session memory included.
  if (detailed) return JSON.stringify({ sessions: input.sessions, ws: input.ws });
  // AC-1: a short summary otherwise.
  const { sessions, ws } = input;
  return JSON.stringify({
    sessions: sessions.totalSessions,
    degradedSessions: sessions.degradedSessions,
    wsClients: ws.connectedClients,
    rssMB: round1(sessions.memory.process.rssMB),
    heapUsedMB: round1(sessions.memory.process.heapUsedMB),
    eventLoopDelayMs: { mean: round1(sessions.eventLoopDelay.mean), p99: round1(sessions.eventLoopDelay.p99) },
  });
}
