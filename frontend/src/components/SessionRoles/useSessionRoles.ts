// The role registry on this screen: read when the socket connects (and on every reconnect), then
// kept current by the roles:changed and roles:approval-closed broadcasts. It also carries the
// user's decision on a lead replacement request. One instance, in App.
// @req FR-MEM-010 AC-1 AC-3 AC-4
// @req FR-MEM-014 AC-1 AC-2 AC-3
// @req FR-MEM-016 AC-1 AC-3 AC-4 AC-5
import { useCallback, useEffect, useMemo, useReducer } from 'react';
import { useWebSocketActions } from '../../contexts/WebSocketContext';
import { useServerFeed } from '../../hooks/useServerFeed.ts';
import { roleApi } from '../../services/api.ts';
import { initialRoleState, readApprovalClosed, readRoleSnapshot, roleReducer, takeoverView } from './roleModel.ts';
import type { TakeoverView } from './roleModel.ts';
import type { RoleSnapshot } from './roleTypes.ts';

export const ROLES_CHANGED_EVENT = 'roles:changed';
export const APPROVAL_CLOSED_EVENT = 'roles:approval-closed';

/** The screen clock the deadlines are counted on; the server's clock never is. */
const clock = () => performance.now();

export interface SessionRoles {
  /** The registry, or null before the first answer and on a server without it. */
  snapshot: RoleSnapshot | null;
  /** The replacement request to show, or null. */
  takeover: TakeoverView | null;
  approve: () => void;
  reject: () => void;
  /** OK on a stale or timed-out request. */
  acknowledge: () => void;
}

export function useSessionRoles(): SessionRoles {
  const { registerAppEventHandler } = useWebSocketActions();
  const [state, dispatch] = useReducer(roleReducer, initialRoleState);

  useServerFeed({
    read: () => roleApi.snapshot(),
    event: ROLES_CHANGED_EVENT,
    parse: readRoleSnapshot,
    onValue: (snapshot) => dispatch({ type: 'snapshot', snapshot, at: clock() }),
  });

  useEffect(() => registerAppEventHandler(APPROVAL_CLOSED_EVENT, (data) => {
    const closed = readApprovalClosed(data);
    if (closed !== null) dispatch({ type: 'closed', closed });
  }), [registerAppEventHandler]);

  const takeover = useMemo(() => takeoverView(state), [state]);

  // FR-MEM-016 AC-5: the wait also ends on this screen's clock, in case the server's message is late.
  const deadline = takeover?.phase === 'open' ? takeover.deadline : null;
  useEffect(() => {
    if (deadline === null) return undefined;
    const timer = setTimeout(() => dispatch({ type: 'tick', at: Math.max(clock(), deadline) }), Math.max(0, deadline - clock()));
    return () => clearTimeout(timer);
  }, [deadline]);

  const decide = useCallback((decision: 'approve' | 'reject') => {
    if (!takeover || takeover.phase !== 'open' || takeover.busy) return;
    const approvalId = takeover.approval.approvalId;
    dispatch({ type: 'deciding', approvalId });
    roleApi.decide(approvalId, decision).then((result) => {
      if (result.kind === 'failed') {
        dispatch({ type: 'failed', approvalId, message: result.message });
        return;
      }
      const staleReason = result.kind === 'closed' ? result.staleReason : undefined;
      dispatch({ type: 'closed', closed: { approvalId, state: result.state, staleReason, decidedAt: new Date().toISOString() } });
    }, (reason: unknown) => {
      dispatch({ type: 'failed', approvalId, message: reason instanceof Error ? reason.message : String(reason) });
    });
  }, [takeover]);

  const approve = useCallback(() => decide('approve'), [decide]);
  const reject = useCallback(() => decide('reject'), [decide]);
  const acknowledge = useCallback(() => dispatch({ type: 'acknowledge' }), []);

  return { snapshot: state.snapshot, takeover, approve, reject, acknowledge };
}
