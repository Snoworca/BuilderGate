// @req FR-MCP-034: a submitted message goes to the main conversation of a Claude Code session.
// The gate walks a subagent view back with Up, Down and Enter; what it cannot bring back is held
// here, in memory, until the screen shows the main conversation (DR-0060: no time limit). Everything
// one session receives through this path runs one at a time, so two senders never press keys at once.
import { nextReturnKey, readClaudeSubagentView } from './claudeSubagentView.js';
import type { AgentAway } from './sessionBoard/sessionAgents.js';
import { inputOutcomeOf, type InputOutcome } from './McpGatewayDeliveryResult.js';

type Rec = Record<string, unknown>;

export type ReturnKey = 'up' | 'down' | 'enter';

/** AC-3: keys pressed before giving up and holding. */
export const MAX_RETURN_KEYS = 8;
/** How long Claude Code gets to redraw after a key; a screen that did not change by then holds. */
export const RETURN_KEY_WAIT_MS = 1500;
const SCREEN_POLL_MS = 100;
/** A running agent redraws its row every moment, so a change alone is not proof the key landed: wait this long first. */
export const RETURN_KEY_SETTLE_MS = 400;

export const HELD_CODE = 'TARGET_SUBAGENT_VIEW';

export interface MainConversationGateDeps {
  readScreen: (sessionId: string) => Promise<string | null>;
  pressKey: (sessionId: string, key: ReturnKey) => Promise<boolean> | boolean;
  sleep?: (ms: number) => Promise<void>;
  keyWaitMs?: number;
  maxKeys?: number;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export interface MainConversationGate {
  /** Presses keys back to the main conversation when a subagent is shown. */
  prepare: (sessionId: string) => Promise<'ready' | 'hold'>;
  /** Only reads the screen. */
  isShown: (sessionId: string) => Promise<boolean>;
}

export function createMainConversationGate(deps: MainConversationGateDeps): MainConversationGate {
  const sleep = deps.sleep ?? defaultSleep;
  const maxKeys = deps.maxKeys ?? MAX_RETURN_KEYS;
  const keyWaitMs = deps.keyWaitMs ?? RETURN_KEY_WAIT_MS;
  /** The screen once it differs from `before`, or null when it did not change in time. */
  const changedScreen = async (sessionId: string, before: string | null): Promise<string | null> => {
    await sleep(Math.min(RETURN_KEY_SETTLE_MS, keyWaitMs));
    for (let waited = RETURN_KEY_SETTLE_MS; waited < keyWaitMs; waited += SCREEN_POLL_MS) {
      await sleep(SCREEN_POLL_MS);
      const screen = await deps.readScreen(sessionId);
      if (screen !== before) return screen;
    }
    return null;
  };
  return {
    // @req FR-MCP-034 AC-4
    // @req FR-TGS-002 AC-2
    isShown: async (sessionId) => readClaudeSubagentView(await deps.readScreen(sessionId)).view === 'main',
    // @req FR-MCP-034 AC-2 AC-3 AC-5 AC-6
    async prepare(sessionId) {
      let screen = await deps.readScreen(sessionId);
      let view = readClaudeSubagentView(screen);
      if (view.view !== 'subagent') return 'ready';
      for (let pressed = 0; pressed < maxKeys; pressed += 1) {
        const key = nextReturnKey(view);
        if (key === null) return 'hold';
        if (!(await deps.pressKey(sessionId, key))) return 'hold';
        // A key is pressed again only on a screen drawn after the last one, never on a stale read.
        const next = await changedScreen(sessionId, screen);
        if (next === null) return 'hold';
        screen = next;
        view = readClaudeSubagentView(screen);
        if (view.view === 'main') return 'ready';
        if (view.view === 'unknown') return 'hold';
      }
      return 'hold';
    },
  };
}

/** One promise chain per session: what runs for a session waits for what came before it. */
export function createSessionLocks() {
  const chains = new Map<string, Promise<void>>();
  return function exclusive<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = chains.get(key) ?? Promise.resolve();
    const run = previous.then(work);
    const tail = run.then(() => undefined, () => undefined);
    chains.set(key, tail);
    void tail.then(() => { if (chains.get(key) === tail) chains.delete(key); });
    return run;
  };
}

export type SessionExclusive = ReturnType<typeof createSessionLocks>;

export interface HeldMessagesDeps {
  /** Whether the session still exists, and its screen. */
  probe: (sessionKey: string) => Promise<{ alive: boolean; screen: string | null }>;
  /** @req FR-MCP-034 AC-4: whether an agent is in the session now: the screen of an ended one can still show its conversation. */
  agentIsThere?: (sessionKey: string) => boolean;
  log: (line: string) => void;
  exclusive?: SessionExclusive;
}

// @req FR-MCP-034 AC-4
export function createHeldMessages(deps: HeldMessagesDeps) {
  const queues = new Map<string, Array<() => Promise<void>>>();
  const exclusive: SessionExclusive = deps.exclusive ?? (<T>(_key: string, work: () => Promise<T>) => work());
  let ticking = false;
  /** Delivers what a session holds while its screen shows the main conversation, checked before each message. */
  const drain = async (sessionKey: string): Promise<void> => {
    const queue = queues.get(sessionKey);
    while (queue && queue.length > 0) {
      const { alive, screen } = await deps.probe(sessionKey);
      if (!alive) {
        deps.log(`[MCP Held] dropped ${queue.length} held message(s) for session ${sessionKey}: the session ended`);
        queues.delete(sessionKey);
        return;
      }
      if (readClaudeSubagentView(screen).view !== 'main' || deps.agentIsThere?.(sessionKey) === false) return;
      const deliver = queue[0];
      try {
        await deliver();
      } catch (error) {
        deps.log(`[MCP Held] a held message for session ${sessionKey} failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      queue.shift();
    }
    if (queue && queue.length === 0) queues.delete(sessionKey);
  };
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
        for (const sessionKey of [...queues.keys()]) {
          try {
            await exclusive(sessionKey, () => drain(sessionKey));
          } catch (error) {
            deps.log(`[MCP Held] could not check session ${sessionKey}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
      } finally {
        ticking = false;
      }
    },
  };
}

export type HeldMessages = ReturnType<typeof createHeldMessages>;

/** The sources whose submitted text is meant for the main conversation. */
const GATED_SOURCES: ReadonlySet<unknown> = new Set(['mcp-message-send', 'external-api']);
/** The sources whose text is for an agent only; that of a webhook is too. */
const AGENT_SOURCES: ReadonlySet<unknown> = new Set(['mcp-message-send', 'mcp-reply-to-leader']);
const isFromWebhook = ({ actor }: Rec): boolean => (actor as Rec | undefined)?.type === 'webhook';
export const AGENT_AWAY_CODE = 'AGENT_NOT_FOREGROUND';

/** What the session board says about a line that was kept back; a line it does not know stays as it is. */
export interface HeldLines {
  /** What to type now in place of the line; null when nobody needs it any more. */
  textNow(sessionKey: string, line: string): string | null;
  done(sessionKey: string, line: string, outcome: InputOutcome): void;
}

export interface SubagentAwareDeliveryDeps {
  gate: { prepare: (sessionId: string) => Promise<'ready' | 'hold'> };
  held: HeldMessages;
  exclusive: SessionExclusive;
  /** The live session id behind a sessionKey, or '' when there is none. */
  sessionIdOf: (sessionKey: string) => string;
  /** @req FR-MCP-002 AC-11: whether it is known that something else than an agent is in front. askedAt: when the message came. */
  agentIsAway?: (sessionKey: string, askedAt: number) => Promise<false | AgentAway>;
  /** @req SEC-MCP-007 AC-2: whether an agent is known to be in front without a new look, which on Windows takes seconds. */
  agentStillRuns?: (sessionKey: string) => Promise<boolean>;
  // @req FR-MCP-003 AC-6
  /** Settles, for all in the order they asked, when no first prompt of an agent has to go in before; false when that takes too long. */
  kickoffIsOver?: (sessionKey: string) => Promise<boolean>;
  deliverNow: (delivery: Rec) => Promise<Rec>;
  heldLines?: HeldLines;
  onHeld?: (sessionKey: string) => void;
}

/**
 * @req FR-MCP-034 AC-1 AC-3 AC-4 AC-5, IR-MCP-007 AC-1: a submitted message.send or external API prompt passes the gate first, one at a time per session;
 * behind a held message, or when the gate holds, it is held too.
 * @req FR-MCP-002 AC-11: any message for an agent goes in that order too. Every other delivery goes straight through.
 */
export function createSubagentAwareDelivery(deps: SubagentAwareDeliveryDeps): (delivery: Rec) => Promise<Rec> {
  return async (delivery) => {
    const sessionKey = typeof delivery.sessionKey === 'string' ? delivery.sessionKey : '';
    const prompt = typeof delivery.prompt === 'string' ? delivery.prompt : '';
    const askedAt = Date.now();
    // @req SEC-MCP-007 AC-2
    const forAgent = AGENT_SOURCES.has(delivery.source) || isFromWebhook(delivery);
    const gated = GATED_SOURCES.has(delivery.source) && delivery.deliveryMode === 'submit' && prompt !== '';
    // Not inside the order of the session: the first prompt needs its turn there.
    if (prompt !== '' && (forAgent || delivery.source === 'external-api') && (await deps.kickoffIsOver?.(sessionKey)) === false) {
      return {
        ok: false, accepted: false, status: 'failed', code: AGENT_AWAY_CODE, agentMayCome: 'starting' satisfies AgentAway,
        message: 'Not delivered and nothing was typed: the agent of that terminal is still starting. Send it again in a moment.',
      };
    }
    if (sessionKey === '' || !(forAgent || gated)) return deps.deliverNow(delivery);
    return deps.exclusive(sessionKey, async () => {
      // Before the keys of the gate: the screen of an ended agent can still show a subagent view.
      const isKnown = isFromWebhook(delivery) && (await deps.agentStillRuns?.(sessionKey)) === true;
      const away = forAgent && !isKnown && (await deps.agentIsAway?.(sessionKey, askedAt));
      if (away) {
        return {
          ok: false, accepted: false, status: 'failed', code: AGENT_AWAY_CODE, ...(away === 'away' ? {} : { agentMayCome: away }),
          message: 'Not delivered: no agent takes input in that terminal now; a shell, an editor or another program is in front.',
        };
      }
      if (!gated) return deps.deliverNow(delivery);
      const sessionId = deps.sessionIdOf(sessionKey);
      if (sessionId === '') return deps.deliverNow(delivery);
      if (!deps.held.isHolding(sessionKey) && (await deps.gate.prepare(sessionId)) === 'ready') return deps.deliverNow(delivery);
      deps.held.hold(sessionKey, async () => {
        // @req FR-SBOARD-006 AC-8
        // @req FR-SBOARD-008 AC-6
        const text = deps.heldLines ? deps.heldLines.textNow(sessionKey, prompt) : prompt;
        if (text === null) return;
        const result = await deps.deliverNow({ ...delivery, prompt: text });
        deps.heldLines?.done(sessionKey, prompt, inputOutcomeOf(result));
        if (result.ok !== true) throw new Error(String(result.code ?? 'DELIVERY_FAILED'));
      });
      deps.onHeld?.(sessionKey);
      return { ok: true, accepted: true, status: 'held', code: HELD_CODE };
    });
  };
}
