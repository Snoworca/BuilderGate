// #287 assembly: opens data/memory.db and connects the memory and the role registry to the workspaces
// (tab lookup, closed tabs, the 60 s check) and to the browsers (WebSocket broadcasts).
import crypto from 'node:crypto';
import type { WorkspaceState } from '../../types/workspace.types.js';
import { openMemoryDatabase } from './memoryDatabase.js';
import { MemoryService } from './MemoryService.js';
import { presentRoleSnapshot, RoleRegistry, type LeadReplacementSettings } from '../roles/RoleRegistry.js';
import { createWorkspaceTabLookup } from '../roles/workspaceTabLookup.js';
import type { McpMemoryControl } from '../McpMemoryTools.js';
import { MemorySearch, type MemorySearchDeps, type SearchStatus } from './search/MemorySearch.js';
import { kiwiFilesPresent, readKiwiBytes, resolveMemorySearchAssets } from './search/searchAssets.js';
import { startSearchWorker } from './search/searchWorkerHost.js';

/** FR-MEM-021 AC-4: the WebSocket event that carries each search status change. */
export const MEMORY_SEARCH_STATUS_EVENT = 'memory:search-status';

// @req FR-MEM-012 AC-2
export const ROLE_SWEEP_INTERVAL_MS = 60_000;

export interface MemoryFeatureDeps {
  /** data/memory.db under the server working directory; ':memory:' in tests. */
  file: string;
  workspaces: {
    /** FR-MEM-012 AC-3: false until the workspace state is loaded; the periodic check waits for it. */
    isInitialized(): boolean;
    getState(): Pick<WorkspaceState, 'workspaces' | 'tabs'>;
    onTabsRemoved(listener: (sessionKeys: readonly string[]) => void): void;
  };
  /** FR-MEM-011: read when a replacement request is made. */
  settings: () => LeadReplacementSettings;
  /** To every signed-in browser (WsRouter.broadcastAll: only authenticated sockets). */
  broadcast: (type: string, data: object) => void;
  now?: () => Date;
  /** Runs fn every ms; returns a stop function. */
  every?: (fn: () => void, ms: number) => () => void;
  /** Runs fn once after ms; returns a cancel function. Real (unref'd) timers by default. */
  setTimer?: (fn: () => void, ms: number) => () => void;
  /**
   * FR-MEM-023: the memory.enabled setting, read where it is kept (the runtime settings), never
   * copied (#300 review L-4). On when absent. After a change, call syncMemoryEnabled.
   */
  memoryEnabled?: () => boolean;
  /** The search worker and the Kiwi files; the built assets by default (CON-MEM-004). */
  search?: Pick<MemorySearchDeps, 'startWorker' | 'loadKiwiBytes' | 'kiwiAvailable'>;
}

export type MemoryFeature =
  | {
    ok: true;
    memoryControl: McpMemoryControl;
    roles: RoleRegistry;
    leadSessionKey: () => string | null;
    /** FR-MEM-021 AC-1 */
    searchStatus: () => SearchStatus;
    /** FR-MEM-023: memory.enabled changed; the search worker follows the value memoryEnabled now reads. */
    syncMemoryEnabled: () => void;
    close: () => void;
  }
  | { ok: false; reason: string };

const realEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  timer.unref?.();
  return () => clearInterval(timer);
};

const realTimer = (fn: () => void, ms: number) => {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
};

/** CON-MEM-004 AC-6: the worker bundle, the WASM and the model files the build wrote. */
function builtSearchAssets(): Pick<MemorySearchDeps, 'startWorker' | 'loadKiwiBytes' | 'kiwiAvailable'> {
  const assets = resolveMemorySearchAssets();
  return {
    startWorker: () => startSearchWorker(assets.workerFile),
    loadKiwiBytes: () => readKiwiBytes(assets),
    kiwiAvailable: () => kiwiFilesPresent(assets),
  };
}

/** Opens the store and links it up. The periodic check skips until the workspaces are loaded (FR-MEM-012 AC-3). */
export async function startMemoryFeature(deps: MemoryFeatureDeps): Promise<MemoryFeature> {
  const opened = await openMemoryDatabase(deps.file);
  if (!opened.ok) return { ok: false, reason: opened.reason };
  const { db } = opened;
  const now = deps.now ?? (() => new Date());
  const lookup = createWorkspaceTabLookup(() => deps.workspaces.getState());
  const setTimer = deps.setTimer ?? realTimer;
  const memoryEnabled = deps.memoryEnabled ?? (() => true);
  const search = new MemorySearch({
    dbPath: deps.file,
    ...(deps.search ?? builtSearchAssets()),
    countStale: (analyzerId) => Number((db.prepare(
      'SELECT count(*) AS n FROM memory_items WHERE search_analyzer IS NOT ? OR search_terms IS NULL',
    ).get(analyzerId) as { n: number }).n),
    now,
    setTimer,
    // @req FR-MEM-021 AC-4
    publish: (status) => deps.broadcast(MEMORY_SEARCH_STATUS_EVENT, status),
  });
  // @req FR-MEM-023 AC-4
  if (memoryEnabled()) search.boot();
  else search.setEnabled(false);
  const memory = new MemoryService({ db, now, tabOf: lookup.tabOf, workspaceExists: lookup.workspaceExists, search });
  const roles = new RoleRegistry({
    db,
    now,
    tabOf: lookup.tabOf,
    settings: deps.settings,
    setTimer,
    newApprovalId: () => crypto.randomUUID(),
    // @req FR-MEM-014 AC-1 AC-2 AC-4
    // @req FR-MEM-010 AC-1 AC-3 AC-6
    publish: (event) => deps.broadcast(event.type, event.type === 'roles:changed' ? presentRoleSnapshot(event.data, now()) : event.data),
  });
  // @req FR-MEM-012 AC-1 AC-5
  deps.workspaces.onTabsRemoved((keys) => roles.tabsRemoved(keys));
  // @req FR-MEM-012 AC-2 AC-3
  const stopSweep = (deps.every ?? realEvery)(
    () => roles.sweep(deps.workspaces.isInitialized() ? lookup.openSessionKeys() : undefined),
    ROLE_SWEEP_INTERVAL_MS,
  );
  return {
    ok: true,
    memoryControl: { memory, roles },
    roles,
    leadSessionKey: () => roles.leadSessionKey(),
    searchStatus: () => search.status(),
    syncMemoryEnabled: () => search.setEnabled(memoryEnabled()),
    close: () => {
      stopSweep();
      void search.close();
      roles.close();
      db.close();
    },
  };
}
