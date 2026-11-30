// #287 assembly: opens data/memory.db and connects the memory and the role registry to the workspaces
// (tab lookup, closed tabs, the 60 s check) and to the browsers (WebSocket broadcasts).
import crypto from 'node:crypto';
import type { WorkspaceState } from '../../types/workspace.types.js';
import { openMemoryDatabase } from './memoryDatabase.js';
import { MemoryService } from './MemoryService.js';
import { presentRoleSnapshot, RoleRegistry, type LeadReplacementSettings } from '../roles/RoleRegistry.js';
import { createWorkspaceTabLookup } from '../roles/workspaceTabLookup.js';
import type { McpMemoryControl } from '../McpMemoryTools.js';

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
}

export type MemoryFeature =
  | { ok: true; memoryControl: McpMemoryControl; roles: RoleRegistry; leadSessionKey: () => string | null; close: () => void }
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

/** Opens the store and links it up. The periodic check skips until the workspaces are loaded (FR-MEM-012 AC-3). */
export async function startMemoryFeature(deps: MemoryFeatureDeps): Promise<MemoryFeature> {
  const opened = await openMemoryDatabase(deps.file);
  if (!opened.ok) return { ok: false, reason: opened.reason };
  const { db } = opened;
  const now = deps.now ?? (() => new Date());
  const lookup = createWorkspaceTabLookup(() => deps.workspaces.getState());
  const memory = new MemoryService({ db, now, tabOf: lookup.tabOf, workspaceExists: lookup.workspaceExists });
  const roles = new RoleRegistry({
    db,
    now,
    tabOf: lookup.tabOf,
    settings: deps.settings,
    setTimer: realTimer,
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
    close: () => {
      stopSweep();
      roles.close();
      db.close();
    },
  };
}
