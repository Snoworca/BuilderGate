// The tabs of the memory window. A new tab is one more entry here.
import type { ComponentType, MutableRefObject } from 'react';
import type { MessageKey } from '../../i18n/i18n.ts';
import type { MemorySearchStore } from '../MemoryIndex/memorySearchStore.ts';
import type { RoleSnapshot } from '../SessionRoles/roleTypes.ts';
import { MemoryTab } from './MemoryTab.tsx';
import type { MemoryViewerClient, MemoryWorkspace } from './memoryViewerModel.ts';
import { RolesTab } from './RolesTab.tsx';
import type { SessionTabInfo } from './sessionRows.ts';
import { SessionsTab } from './SessionsTab.tsx';

export interface MemoryViewerTabProps {
  client: MemoryViewerClient;
  workspaces: readonly MemoryWorkspace[];
  /** The tabs of every Workspace. */
  tabs: readonly SessionTabInfo[];
  activeWorkspaceId: string | null;
  memorySearch: MemorySearchStore;
  roles: RoleSnapshot | null;
  phone: boolean;
  /** Runs `leave` at once, or after the user agreed to drop unsaved text. */
  askLeave: (leave: () => void) => void;
  onDirtyChange: (dirty: boolean) => void;
  /** What Back does on a phone while this tab is in front; false leaves it to the window. */
  backRef: MutableRefObject<() => boolean>;
}

export const SESSIONS_TAB_ID = 'sessions';

export const MEMORY_VIEWER_TABS: ReadonlyArray<{ id: string; titleKey: MessageKey; Panel: ComponentType<MemoryViewerTabProps> }> = [
  { id: 'memory', titleKey: 'memoryViewer.tab.memory', Panel: MemoryTab },
  { id: 'roles', titleKey: 'memoryViewer.tab.roles', Panel: RolesTab },
  { id: SESSIONS_TAB_ID, titleKey: 'memoryViewer.tab.sessions', Panel: SessionsTab },
];
