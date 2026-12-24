import type { ShellType } from './index.js';
import type { RecoveryOptionIcon } from './recoveryOption.types.js';

// ============================================================================
// Workspace Types (Step 7: CMUX-Style Workspace Pivot)
// ============================================================================

export interface Workspace {
  id: string;
  name: string;
  sortOrder: number;
  viewMode: 'tab' | 'grid';
  activeTabId: string | null;
  colorCounter: number;
  createdAt: string;
  updatedAt: string;
}

export interface WorkspaceTab {
  id: string;
  workspaceId: string;
  sessionId: string;
  sessionKey?: string;
  currentSessionId?: string;
  previousSessionIds?: string[];
  leaderSessionKey?: string | null;
  agentKind?: string;
  /** The program that the command of open_agent started (FR-TGS-002 AC-3). */
  agentProgram?: string;
  agentStatus?: string;
  agentStatusDetail?: string;
  mcpConnected?: boolean;
  bindingLifecycle?: string;
  lastSeenAt?: string;
  launchAttemptId?: string;
  generatedConfigPath?: string;
  kickoffPending?: boolean;
  name: string;
  nameSource?: WorkspaceTabNameSource;
  terminalTitle?: string;
  colorIndex: number;
  sortOrder: number;
  shellType: ShellType;
  createdAt: string;
  lastCwd?: string;
  lifecycleState?: WorkspaceTabLifecycleState;
  recoverable?: boolean;
  lifecycleReason?: WorkspaceTabLifecycleReason;
  cleanupStatus?: WorkspaceTabCleanupStatus;
  lastExitCode?: number | null;
  lifecycleUpdatedAt?: string;
  generation?: number;
  generationReason?: WorkspaceTabLifecycleReason;
  recoveryOptionId?: string;
  recoveryCommand?: string;
  recoveryArguments?: string[];
  recoveryIcon?: RecoveryOptionIcon | null;
  recoveryUpdatedAt?: string;
  /** FR-AITUI-024: the tab's agent waits on a choice prompt. Runtime only, never written to disk. */
  awaitingInput?: boolean;
}

export type WorkspaceTabNameSource = 'default' | 'terminal-title' | 'user';

export type WorkspaceTabLifecycleState = 'active' | 'stopped';

export type WorkspaceTabLifecycleReason =
  | 'tab-delete'
  | 'workspace-delete'
  | 'tab-restart'
  | 'direct-session-delete'
  | 'process-exit'
  | 'shutdown'
  | 'orphan-recovery';

export type WorkspaceTabCleanupStatus =
  | 'not-started'
  | 'observed'
  | 'completed'
  | 'degraded'
  | 'failed';

export interface GridLayout {
  workspaceId: string;
  mosaicTree: any | null; // MosaicNode<string> — 서버는 타입을 직접 의존하지 않음
}

export interface WorkspaceState {
  workspaces: Workspace[];
  tabs: WorkspaceTab[];
  gridLayouts: GridLayout[];
}

export interface MoveTabResult {
  tab: WorkspaceTab;
  sourceWorkspaceId: string;
  targetWorkspaceId: string;
  sourceActiveTabId: string | null;
  targetActiveTabId: string | null;
  sourceTabIds: string[];
  targetTabIds: string[];
}

export interface WorkspaceFile {
  version: 1;
  lastUpdated: string;
  state: WorkspaceState;
}
