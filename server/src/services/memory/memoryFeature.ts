// #287 assembly: opens data/memory.db and connects the memory and the role registry to the workspaces
// (tab lookup, closed tabs, the 60 s check) and to the browsers (WebSocket broadcasts).
import type { WorkspaceState } from '../../types/workspace.types.js';
import { openMemoryDatabase } from './memoryDatabase.js';
import { MemoryService } from './MemoryService.js';
import { presentRoleSnapshot, RoleRegistry } from '../roles/RoleRegistry.js';
import { createWorkspaceTabLookup } from '../roles/workspaceTabLookup.js';
import { createRoleRecipientFinder, type FindRoleRecipient } from '../roles/roleRecipient.js';
import type { McpMemoryControl } from '../McpMemoryTools.js';
import { DecisionCorpusSearch, MemorySearch, SearchHost, type SearchHostDeps, type SearchStatus } from './search/MemorySearch.js';
import { dirname } from 'node:path';
import { kiwiFilesPresent, readKiwiBytes, resolveMemorySearchAssets, type MemorySearchAssets } from './search/searchAssets.js';
import { createKiwiModelGate, type KiwiModelManifest } from './search/kiwiModelStore.js';
import kiwiModelManifest from './search/kiwiModel.json' with { type: 'json' };
import { startSearchWorker } from './search/searchWorkerHost.js';

/** FR-MEM-014: the WebSocket event that carries the whole role registry after each change. */
export const ROLES_CHANGED_EVENT = 'roles:changed';

/** FR-MEM-021 AC-4: the WebSocket event that carries each search status change. */
export const MEMORY_SEARCH_STATUS_EVENT = 'memory:search-status';

// @req FR-MEM-012 AC-2
export const ROLE_SWEEP_INTERVAL_MS = 60_000;

/** FR-MEM-029 AC-1: the WebSocket event that names the memories a saved change touched. */
export const MEMORY_CHANGED_EVENT = 'memory:changed';

export interface MemoryFeatureDeps {
  /** data/memory.db under the server working directory; ':memory:' in tests. */
  file: string;
  workspaces: {
    /** FR-MEM-012 AC-3: false until the workspace state is loaded; the periodic check waits for it. */
    isInitialized(): boolean;
    getState(): Pick<WorkspaceState, 'workspaces' | 'tabs'>;
    onTabsRemoved(listener: (sessionKeys: readonly string[]) => void): void;
    /** FR-MEM-027 AC-1: a tab moved to another workspace. */
    onTabMoved(listener: (sessionKey: string) => void): void;
  };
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
  search?: SearchAssetDeps;
  /** FR-DEC-027 AC-5: the process-level search host shared with decision search; search is not used when given. */
  searchHost?: SearchHost;
}

type SearchAssetDeps = Omit<SearchHostDeps, 'setTimer'>;

export type MemoryFeature =
  | {
    ok: true;
    memoryControl: McpMemoryControl;
    /** IR-MEM-001: the memory window's REST. */
    memory: MemoryService;
    roles: RoleRegistry;
    leadSessionKey: () => string | null;
    /** FR-MCP-031: message.send's to: "lead" | "coordinator". */
    findRoleRecipient: FindRoleRecipient;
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

/**
 * CON-MEM-004 AC-6: the worker bundle and the WASM the build wrote. OPS-MEM-001 AC-2: the model is the
 * one the build placed beside them when there is one (dev builds), else the one fetched on first need
 * into the data folder of memory.db.
 */
export function builtSearchAssets(file: string, overrides: { assets?: MemorySearchAssets; manifest?: KiwiModelManifest; fetchImpl?: typeof fetch } = {}): SearchAssetDeps {
  const assets = overrides.assets ?? resolveMemorySearchAssets();
  // @req OPS-MEM-001 AC-2
  const kiwiModel = file === ':memory:' ? undefined : createKiwiModelGate({
    manifest: overrides.manifest ?? kiwiModelManifest,
    builtInDirs: [assets.modelDir],
    dataDir: dirname(file),
    fetchImpl: overrides.fetchImpl,
  });
  const current = (): MemorySearchAssets => ({ ...assets, modelDir: kiwiModel?.modelDir() ?? assets.modelDir });
  return {
    startWorker: () => startSearchWorker(assets.workerFile),
    loadKiwiBytes: () => readKiwiBytes(current()),
    kiwiAvailable: () => kiwiFilesPresent(current()),
    kiwiModel,
  };
}

// @req FR-DEC-027 AC-5 AC-6
/**
 * The one search host of the server, made once at start-up and handed to the memory and the decision feature. It
 * opens no database itself, so decision search works when memory is off or memory.db cannot be opened.
 */
export function createSharedSearchHost(memoryFile: string, overrides: { search?: SearchAssetDeps; setTimer?: SearchHostDeps['setTimer'] } = {}): SearchHost {
  return new SearchHost({ ...(overrides.search ?? builtSearchAssets(memoryFile)), setTimer: overrides.setTimer ?? realTimer });
}

// @req FR-DEC-027 AC-5 AC-7
/** The decision corpus client on the shared host, as the decision feature's search index factory. */
export function decisionSearchIndexOn(host: SearchHost): (dbPath: string) => DecisionCorpusSearch {
  return (dbPath) => new DecisionCorpusSearch(host, dbPath);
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
    ...(deps.searchHost ? { host: deps.searchHost } : { ...(deps.search ?? builtSearchAssets(deps.file)), setTimer }),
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
  const memory = new MemoryService({
    db,
    now,
    tabOf: lookup.tabOf,
    workspaceExists: lookup.workspaceExists,
    search,
    // @req FR-MEM-029 AC-1 AC-2
    onChanged: (change) => deps.broadcast(MEMORY_CHANGED_EVENT, change),
  });
  const roles = new RoleRegistry({
    db,
    now,
    tabOf: lookup.tabOf,
    // @req FR-MEM-014 AC-4 AC-5 AC-6
    publish: (snapshot) => deps.broadcast(ROLES_CHANGED_EVENT, presentRoleSnapshot(snapshot, now())),
  });
  // @req FR-MEM-012 AC-1 AC-5
  deps.workspaces.onTabsRemoved((keys) => roles.tabsRemoved(keys));
  // @req FR-MEM-027 AC-1
  deps.workspaces.onTabMoved((key) => roles.tabMoved(key));
  // @req FR-MEM-027 AC-4 AC-5: once, as soon as the workspaces are loaded (now, or at a later check).
  // Marked done only after it ran, so a failure is tried again at the next check.
  let deduplicated = false;
  const dedupeOnceLoaded = () => {
    if (deduplicated || !deps.workspaces.isInitialized()) return;
    roles.dedupeCoordinators();
    deduplicated = true;
  };
  // A failure in the timer would be an uncaught exception: it is logged and the next check runs again.
  const guarded = (task: string, fn: () => void) => {
    try {
      fn();
    } catch (error) {
      console.warn(`[Memory] The ${task} failed; it runs again at the next check:`, error);
    }
  };
  guarded('start-up coordinator clean-up', dedupeOnceLoaded);
  // @req FR-MEM-012 AC-2 AC-3
  const stopSweep = (deps.every ?? realEvery)(
    () => {
      guarded('start-up coordinator clean-up', dedupeOnceLoaded);
      guarded('role check', () => roles.sweep(deps.workspaces.isInitialized() ? lookup.openSessionKeys() : undefined));
    },
    ROLE_SWEEP_INTERVAL_MS,
  );
  return {
    ok: true,
    memoryControl: { memory, roles },
    memory,
    roles,
    leadSessionKey: () => roles.leadSessionKey(),
    findRoleRecipient: createRoleRecipientFinder({ roles, tabOf: lookup.tabOf, workspaces: () => deps.workspaces.getState().workspaces }),
    searchStatus: () => search.status(),
    syncMemoryEnabled: () => search.setEnabled(memoryEnabled()),
    close: () => {
      stopSweep();
      void search.close();
      db.close();
    },
  };
}
