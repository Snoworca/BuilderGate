// The role registry on this screen: read when the socket connects (and on every reconnect), then kept
// current by the roles:changed broadcast. It also carries the user's menu choices to the server and
// what the screen says about them. One instance, in App.
// @req FR-MEM-014 AC-3 AC-5
// @req FR-MEM-025 AC-1 AC-3 AC-4 AC-5 AC-8 AC-13 AC-14 AC-18
import { useCallback, useEffect, useRef, useState } from 'react';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import { roleApi } from '../../services/api.ts';
import type { RoleMenuOptions } from '../../utils/contextMenuBuilder.ts';
import { newerSnapshot, readRoleSnapshot, roleActionHolds, roleMenuActions } from './roleModel.ts';
import type { RoleMenuAction, RoleNotice } from './roleModel.ts';
import type { RoleSnapshot } from './roleTypes.ts';

export const ROLES_CHANGED_EVENT = 'roles:changed';

/** How long a notice over the bottom bar stays. docs/design/session-roles-menu.html ② */
export const ROLE_NOTICE_MS = 4000;

/** The session a menu was opened on. */
export interface RoleMenuSession {
  sessionKey?: string;
  workspaceId: string;
  name: string;
}

export interface RoleAnnouncement {
  id: number;
  action: RoleMenuAction;
  name: string;
}

export interface SessionRoles {
  /** The registry, or null before the first answer and on a server without it. */
  snapshot: RoleSnapshot | null;
  /** The role items for this session's menu, from the newest registry. */
  menuFor: (session: RoleMenuSession) => RoleMenuOptions;
  /** A refusal or failure to show for a few seconds; `id` tells a new one from the last. */
  notice: { id: number; notice: RoleNotice } | null;
  /** The last change that worked, for a screen reader. */
  announcement: RoleAnnouncement | null;
}

export function useSessionRoles(): SessionRoles {
  const [snapshot, setRawSnapshot] = useState<RoleSnapshot | null>(null);
  // A late answer or read must not undo a newer broadcast.
  const setSnapshot = useCallback((next: RoleSnapshot) => setRawSnapshot((current) => newerSnapshot(current, next)), []);
  const [notice, setNotice] = useState<SessionRoles['notice']>(null);
  const [announcement, setAnnouncement] = useState<RoleAnnouncement | null>(null);
  const counter = useRef(0);

  useServerFeed({
    read: () => roleApi.snapshot(),
    event: ROLES_CHANGED_EVENT,
    parse: readRoleSnapshot,
    onValue: setSnapshot,
  });

  const show = useCallback((next: RoleNotice) => {
    counter.current += 1;
    setNotice({ id: counter.current, notice: next });
  }, []);

  const noticeId = notice?.id ?? null;
  useEffect(() => {
    if (noticeId === null) return undefined;
    const timer = setTimeout(() => setNotice((current) => (current?.id === noticeId ? null : current)), ROLE_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [noticeId]);

  /** The registry read again, applied, and returned; null when it cannot be read. */
  const reread = useCallback(async (): Promise<RoleSnapshot | null> => {
    const fresh = await roleApi.snapshot().catch(() => null);
    if (fresh !== null) setSnapshot(fresh);
    return fresh;
  }, [setSnapshot]);

  // No retry and no early icon: the server's answer is what the screen draws.
  const change = useCallback(async (action: RoleMenuAction, sessionKey: string, name: string) => {
    const answer = await roleApi.change(action, sessionKey).catch(() => ({ kind: 'failed' } as const));
    if (answer.kind === 'changed') {
      if (answer.snapshot !== null) setSnapshot(answer.snapshot);
      const after = answer.snapshot ?? await reread();
      if (!roleActionHolds(action, after, sessionKey)) {
        show({ kind: 'failed' });
        return;
      }
      counter.current += 1;
      setAnnouncement({ id: counter.current, action, name });
      return;
    }
    if (answer.kind === 'failed') {
      show({ kind: 'failed' });
      return;
    }
    const fresh = await reread();
    const { holder } = answer;
    const workspace = holder.workspaceName
      ?? (fresh?.lead?.sessionKey === holder.sessionKey ? fresh.lead.workspaceName : null);
    show({ kind: 'taken', role: answer.role, name: holder.alias, workspace: answer.role === 'lead' ? workspace : null });
  }, [reread, show]);

  const menuFor = useCallback((session: RoleMenuSession): RoleMenuOptions => ({
    actions: roleMenuActions(snapshot, session.sessionKey, session.workspaceId),
    onAction: (action) => {
      if (session.sessionKey) void change(action, session.sessionKey, session.name);
    },
  }), [snapshot, change]);

  return { snapshot, menuFor, notice, announcement };
}
