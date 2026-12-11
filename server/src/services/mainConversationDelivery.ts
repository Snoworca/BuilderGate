// @req FR-MCP-034: a submitted message goes to the main conversation of a Claude Code session.
// The gate walks a subagent view back with Up, Down and Enter; what it cannot bring back is held
// here, in memory, until the screen shows the main conversation (DR-0060: no time limit).
import { nextReturnKey, readClaudeSubagentView } from './claudeSubagentView.js';

export type ReturnKey = 'up' | 'down' | 'enter';

/** AC-3: keys pressed before giving up and holding. */
export const MAX_RETURN_KEYS = 8;
/** Time Claude Code gets to draw the screen after a key. */
export const RETURN_KEY_WAIT_MS = 400;

export interface MainConversationGateDeps {
  readScreen: (sessionId: string) => Promise<string | null>;
  pressKey: (sessionId: string, key: ReturnKey) => Promise<boolean> | boolean;
  sleep?: (ms: number) => Promise<void>;
  keyWaitMs?: number;
  maxKeys?: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function createMainConversationGate(deps: MainConversationGateDeps): { prepare: (sessionId: string) => Promise<'ready' | 'hold'> } {
  const sleep = deps.sleep ?? defaultSleep;
  const maxKeys = deps.maxKeys ?? MAX_RETURN_KEYS;
  return {
    // @req FR-MCP-034 AC-2 AC-3 AC-5 AC-6
    async prepare(sessionId) {
      let view = readClaudeSubagentView(await deps.readScreen(sessionId));
      if (view.view !== 'subagent') return 'ready';
      for (let pressed = 0; pressed < maxKeys; pressed += 1) {
        const key = nextReturnKey(view);
        if (key === null) return 'hold';
        if (!(await deps.pressKey(sessionId, key))) return 'hold';
        await sleep(deps.keyWaitMs ?? RETURN_KEY_WAIT_MS);
        view = readClaudeSubagentView(await deps.readScreen(sessionId));
        if (view.view === 'main') return 'ready';
        if (view.view === 'unknown') return 'hold';
      }
      return 'hold';
    },
  };
}

export interface HeldMessagesDeps {
  /** Whether the session still exists, and its screen. */
  probe: (sessionKey: string) => Promise<{ alive: boolean; screen: string | null }>;
  log: (line: string) => void;
}

// @req FR-MCP-034 AC-4
export function createHeldMessages(deps: HeldMessagesDeps) {
  const queues = new Map<string, Array<() => Promise<void>>>();
  let ticking = false;
  return {
    isHolding: (sessionKey: string): boolean => (queues.get(sessionKey)?.length ?? 0) > 0,
    hold(sessionKey: string, deliver: () => Promise<void>): void {
      const queue = queues.get(sessionKey) ?? [];
      queue.push(deliver);
      queues.set(sessionKey, queue);
    },
    size: (): number => [...queues.values()].reduce((sum, queue) => sum + queue.length, 0),
    async tick(): Promise<void> {
      if (ticking) return;
      ticking = true;
      try {
        for (const [sessionKey, queue] of [...queues]) {
          const { alive, screen } = await deps.probe(sessionKey);
          if (!alive) {
            deps.log(`[MCP Held] dropped ${queue.length} held message(s) for session ${sessionKey}: the session ended`);
            queues.delete(sessionKey);
            continue;
          }
          if (readClaudeSubagentView(screen).view !== 'main') continue;
          while (queue.length > 0) {
            const deliver = queue[0];
            try {
              await deliver();
            } catch (error) {
              deps.log(`[MCP Held] a held message for session ${sessionKey} failed: ${error instanceof Error ? error.message : String(error)}`);
            }
            queue.shift();
          }
          if (queue.length === 0) queues.delete(sessionKey);
        }
      } finally {
        ticking = false;
      }
    },
  };
}
