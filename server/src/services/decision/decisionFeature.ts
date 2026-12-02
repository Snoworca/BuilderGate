// FR-DEC-001 assembly: opens data/decisions.db and data/decisions/ under the server working directory and links
// the decision service to the workspaces (closed tabs) and to the browsers (decisions:changed). A store that
// cannot be opened turns off only this feature.
import type { WorkspaceState } from '../../types/workspace.types.js';
import { decisionDataPaths, openDecisionDatabase } from './decisionDatabase.js';
import { createDecisionDocumentStore } from './decisionDocuments.js';
import { DecisionService, type DecisionPaster } from './DecisionService.js';

/** The WebSocket event every decision change sends: the id and the number of pending requests. */
export const DECISIONS_CHANGED_EVENT = 'decisions:changed';

// @req FR-DEC-001 AC-9
/** What decision MCP calls answer while the feature is off. */
export const MCP_DECISION_STORE_UNAVAILABLE = 'MCP_DECISION_STORE_UNAVAILABLE';

export interface DecisionFeatureDeps {
  /** The server working directory; the store lives in its data/ folder. */
  cwd: string;
  workspaces: {
    getState(): Pick<WorkspaceState, 'tabs'>;
    onTabsRemoved(listener: (sessionKeys: readonly string[]) => void): void;
  };
  /** To every signed-in browser (WsRouter.broadcastAll). */
  broadcast: (type: string, data: object) => void;
  now?: () => Date;
  /** Typing into agent terminals; refuses until terminal delivery is connected. */
  paster?: DecisionPaster;
}

export type DecisionFeature =
  | { ok: true; service: DecisionService; close: () => void }
  | { ok: false; code: typeof MCP_DECISION_STORE_UNAVAILABLE; reason: string };

const NO_TERMINAL_DELIVERY: DecisionPaster = {
  paste: async () => ({ ok: false, reason: 'terminal delivery of decisions is not connected on this server' }),
};

// @req FR-DEC-001 AC-1 AC-8 AC-9 DR-DEC-001 AC-1
export async function startDecisionFeature(deps: DecisionFeatureDeps): Promise<DecisionFeature> {
  const paths = decisionDataPaths(deps.cwd);
  const opened = await openDecisionDatabase(paths.database);
  if (!opened.ok) return { ok: false, code: MCP_DECISION_STORE_UNAVAILABLE, reason: opened.reason };
  const { db } = opened;
  const now = deps.now ?? (() => new Date());
  const service: DecisionService = new DecisionService({
    db,
    documents: createDecisionDocumentStore(paths.documents),
    clock: { now },
    paster: deps.paster ?? NO_TERMINAL_DELIVERY,
    notifier: { changed: (id) => deps.broadcast(DECISIONS_CHANGED_EVENT, { id, pending: service.pendingCount() }) },
    sessions: { isOpen: (sessionKey) => deps.workspaces.getState().tabs.some((tab) => tab.sessionKey === sessionKey) },
  });
  deps.workspaces.onTabsRemoved((sessionKeys) => service.requestersGone(sessionKeys));
  return { ok: true, service, close: () => db.close() };
}
