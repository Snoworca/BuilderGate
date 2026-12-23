// The two menu entries about a session, the same in the tab strip, the terminal and the grid, and what choosing one does.
// @req FR-SBOARD-015 AC-1
import { useCallback, useState } from 'react';
import { t } from '../../i18n/i18n.ts';
import type { ContextMenuItem } from '../ContextMenu/ContextMenu.tsx';
import { saveSessionMeta } from './sessionMetaFeed.ts';
import { sessionMetaStore } from './sessionMetaStore.ts';
import type { ProgressState } from './sessionMetaTypes.ts';
import { progressMenuItems } from './sessionProgress.ts';

export interface SessionMetaMenuTab {
  sessionKey?: string;
  name: string;
}

export interface SessionMetaMenu {
  itemsFor: (tab: SessionMetaMenuTab) => ContextMenuItem[];
  /** The session whose editor is open. */
  editing: { sessionKey: string; name: string } | null;
  closeEditor: () => void;
  /** Why the progress chosen in a menu was not saved. */
  refusal: string | null;
  dismissRefusal: () => void;
}

export function useSessionMetaMenu(): SessionMetaMenu {
  const [editing, setEditing] = useState<SessionMetaMenu['editing']>(null);
  const [refusal, setRefusal] = useState<string | null>(null);

  const itemsFor = useCallback(({ sessionKey, name }: SessionMetaMenuTab): ContextMenuItem[] => {
    // Read as the menu opens and not subscribed to: App would draw itself again for every report of a session.
    const { kind, sessions } = sessionMetaStore.get();
    if (kind !== 'ready' || sessionKey === undefined) return [];
    const choose = async (state: ProgressState | null) => {
      const answer = await saveSessionMeta(sessionKey, { progress: state && { state } });
      if (!answer.ok) setRefusal(answer.refusal.message);
    };
    return [
      { label: t('sessionMeta.menu.edit'), icon: 'edit', onClick: () => setEditing({ sessionKey, name }) },
      {
        label: t('sessionMeta.field.progress'),
        icon: 'checklist',
        children: progressMenuItems(sessions.get(sessionKey)?.progress?.state ?? null, (state) => { void choose(state); }),
      },
    ];
  }, []);
  const closeEditor = useCallback(() => setEditing(null), []);
  const dismissRefusal = useCallback(() => setRefusal(null), []);

  return { itemsFor, editing, closeEditor, refusal, dismissRefusal };
}
