// FR-DEC-001 assembly: opens data/decisions.db under the server working directory, the one file that holds every
// request body and answer, and links the decision service to the workspaces (closed tabs) and to the browsers
// (decisions:changed). A store that cannot be opened turns off only this feature.
import type { WorkspaceState } from '../../types/workspace.types.js';
import { countStaleDecisionSearchParts, decisionDataPaths, openDecisionDatabase } from './decisionDatabase.js';
import { DECISION_DELIVERY_BACKSTOP_MS, type DecisionDeliveryQueue, type DecisionPrepare, type DecisionScheduler, type DecisionTerminal } from './decisionDelivery.js';
import type { SessionExclusive } from '../mainConversationDelivery.js';
import { DecisionService, type DecisionPaster } from './DecisionService.js';
import type { DecisionSearchIndexFactory } from './decisionSearch.js';

/** The WebSocket event every decision change sends: the id and the number of pending requests. */
export const DECISIONS_CHANGED_EVENT = 'decisions:changed';

// @req FR-DEC-001 AC-9
/** What decision MCP calls answer while the feature is off. */
export const MCP_DECISION_STORE_UNAVAILABLE = 'MCP_DECISION_STORE_UNAVAILABLE';

export interface DecisionFeatureDeps {
  /** The server working directory; decisions.db lives in its data/ folder. */
  cwd: string;
  workspaces: {
    getState(): Pick<WorkspaceState, 'tabs'>;
    onTabsRemoved(listener: (sessionKeys: readonly string[]) => void): void;
  };
  /** To every signed-in browser (WsRouter.broadcastAll). */
  broadcast: (type: string, data: object) => void;
  // @req FR-DEC-024 AC-5 FR-SBOARD-001 AC-3
  /** Told the id of every request registered or changed, before the change returns to its caller. */
  onChanged?: (id: string) => void;
  now?: () => Date;
  /** Typing into agent terminals; refuses until terminal delivery is connected. */
  paster?: DecisionPaster;
  /** What a target terminal shows; without it no result is typed and deliveries stay waiting (FR-DEC-006). */
  terminal?: DecisionTerminal;
  /** FR-TGS-002 AC-6: the queue shared with other texts typed into sessions. */
  deliveryQueue?: DecisionDeliveryQueue;
  /** FR-DEC-006 AC-3: leaves a subagent screen right before typing (createDecisionPrepare). */
  prepare?: DecisionPrepare;
  /** The lock of a session shared with what else presses keys in it. */
  exclusive?: SessionExclusive;
  /** Runs the backstop tick; setInterval when not given. */
  scheduler?: DecisionScheduler;
  /** FR-DEC-027 AC-5 AC-7: the search index over decisions.db; without it search answers by substring. */
  searchIndex?: DecisionSearchIndexFactory;
}

export type DecisionFeature =
  /** close resolves once the deliveries under way are recorded and decisions.db is closed. */
  | { ok: true; service: DecisionService; close: () => Promise<void> }
  | { ok: false; code: typeof MCP_DECISION_STORE_UNAVAILABLE; reason: string };

const INTERVAL_SCHEDULER: DecisionScheduler = {
  every: (ms, run) => {
    const timer = setInterval(run, ms);
    timer.unref?.();
    return { stop: () => clearInterval(timer) };
  },
};

const NO_TERMINAL_DELIVERY: DecisionPaster = {
  paste: async () => ({ ok: false, reason: 'terminal delivery of decisions is not connected on this server' }),
};

// @req FR-DEC-001 AC-1 AC-8 AC-9 DR-DEC-001 AC-1 AC-4
// @req FR-DEC-006 AC-7 AC-8
export async function startDecisionFeature(deps: DecisionFeatureDeps): Promise<DecisionFeature> {
  const file = decisionDataPaths(deps.cwd).database;
  const opened = await openDecisionDatabase(file);
  if (!opened.ok) return { ok: false, code: MCP_DECISION_STORE_UNAVAILABLE, reason: opened.reason };
  const { db } = opened;
  const searchIndex = deps.searchIndex?.(file);
  const now = deps.now ?? (() => new Date());
  const service: DecisionService = new DecisionService({
    db,
    clock: { now },
    paster: deps.paster ?? NO_TERMINAL_DELIVERY,
    // @req FR-DEC-009 AC-7: a new request says so, so a screen still reading its first list tells it from an old one.
    notifier: {
      changed: (id, change) => {
        deps.broadcast(DECISIONS_CHANGED_EVENT, change === 'created'
          ? { id, pending: service.pendingCount(), created: true }
          : { id, pending: service.pendingCount() });
        try {
          deps.onChanged?.(id);
        } catch (error) {
          console.warn('[Decision] a change listener failed:', error instanceof Error ? error.message : error);
        }
      },
    },
    sessions: { isOpen: (sessionKey) => deps.workspaces.getState().tabs.some((tab) => tab.sessionKey === sessionKey) },
    terminal: deps.terminal,
    deliveryQueue: deps.deliveryQueue,
    prepare: deps.prepare,
    exclusive: deps.exclusive,
    ...(searchIndex ? { searchIndex } : {}),
  });
  // @req FR-MEM-019 AC-9
  // After the service wrote the parts of requests stored without them, so those count too.
  searchIndex?.boot((analyzerId) => countStaleDecisionSearchParts(db, analyzerId));
  deps.workspaces.onTabsRemoved((sessionKeys) => service.requestersGone(sessionKeys));
  // Deliveries left waiting by the last run resume from their stored columns, and a tick retries held ones.
  const backstop = deps.terminal ? (deps.scheduler ?? INTERVAL_SCHEDULER).every(DECISION_DELIVERY_BACKSTOP_MS, () => service.retryHeldDeliveries()) : undefined;
  if (deps.terminal) service.retryHeldDeliveries();
  return {
    ok: true,
    service,
    close: async () => {
      backstop?.stop();
      await service.stopDeliveries();
      searchIndex?.close();
      db.close();
    },
  };
}
