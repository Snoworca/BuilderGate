// What the screen makes of the role registry: the icon each session row wears and the state of the
// lead replacement dialog. Plain values, so the rules can be read and tested without a DOM.
// docs/design/lead-session-crown.html ②, ④
import type {
  ApprovalClosed,
  ApprovalFinalState,
  PendingApproval,
  RoleSnapshot,
  SessionRole,
  StaleReason,
} from './roleTypes.ts';

/** The role icon (14px) and the gap before the name (6px). @req FR-MEM-013 AC-7 */
export const ROLE_LEADING_WIDTH = 20;

/** The lead wins when a key is listed twice; a session wears one icon. @req FR-MEM-013 AC-4 */
export function roleOfSession(snapshot: RoleSnapshot | null, sessionKey: string | undefined): SessionRole | null {
  if (!snapshot || !sessionKey) return null;
  if (snapshot.lead?.sessionKey === sessionKey) return 'lead';
  return snapshot.coordinators.some((item) => item.sessionKey === sessionKey) ? 'coordinator' : null;
}

/** @req FR-MEM-013 AC-7 */
export function roleLeadingWidth(role: SessionRole | null): number {
  return role === null ? 0 : ROLE_LEADING_WIDTH;
}

/** @req FR-MEM-015 AC-2 */
export function shortSessionKey(sessionKey: string): string {
  if (sessionKey.length <= 9) return sessionKey;
  return `${sessionKey.slice(0, 4)}…${sessionKey.slice(-4)}`;
}

export type TakeoverPhase = 'open' | 'stale' | 'expired';

interface ShownTakeover {
  approval: PendingApproval;
  phase: TakeoverPhase;
  staleReason: StaleReason | null;
  busy: boolean;
  error: string | null;
}

export interface RoleState {
  snapshot: RoleSnapshot | null;
  /** approvalId → the screen-clock time its wait ends. */
  deadlines: Readonly<Record<string, number>>;
  /** Requests the server said are over; an older snapshot must not bring them back. */
  closedIds: readonly string[];
  shown: ShownTakeover | null;
}

export type RoleAction =
  | { type: 'snapshot'; snapshot: RoleSnapshot; at: number }
  | { type: 'closed'; closed: ApprovalClosed }
  | { type: 'tick'; at: number }
  | { type: 'deciding'; approvalId: string }
  | { type: 'failed'; approvalId: string; message: string }
  | { type: 'acknowledge' };

export const initialRoleState: RoleState = { snapshot: null, deadlines: {}, closedIds: [], shown: null };

const CLOSED_MEMORY = 50;

function pendingOf(state: RoleState): PendingApproval[] {
  return (state.snapshot?.pendingApprovals ?? []).filter((item) => !state.closedIds.includes(item.approvalId));
}

function showNext(state: RoleState): RoleState {
  const next = pendingOf(state)[0];
  return { ...state, shown: next ? { approval: next, phase: 'open', staleReason: null, busy: false, error: null } : null };
}

function closeShown(state: RoleState, approvalId: string, final: ApprovalFinalState, staleReason: StaleReason | null): RoleState {
  const shown = state.shown;
  if (!shown || shown.approval.approvalId !== approvalId) return state;
  if (final === 'approved' || final === 'rejected') return showNext({ ...state, shown: null });
  if (shown.phase !== 'open') return state;
  return { ...state, shown: { ...shown, phase: final, staleReason: final === 'stale' ? staleReason : null, busy: false } };
}

/** A decision's answer applies only to the request it was about. */
function updateShown(state: RoleState, approvalId: string, patch: Pick<ShownTakeover, 'busy' | 'error'>): RoleState {
  const shown = state.shown;
  return shown && shown.approval.approvalId === approvalId ? { ...state, shown: { ...shown, ...patch } } : state;
}

// @req FR-MEM-010 AC-1 AC-3 AC-4 AC-5
// @req FR-MEM-015 AC-7
// @req FR-MEM-016 AC-3 AC-4 AC-5
export function roleReducer(state: RoleState, action: RoleAction): RoleState {
  switch (action.type) {
    case 'snapshot': {
      const deadlines: Record<string, number> = {};
      for (const item of action.snapshot.pendingApprovals) deadlines[item.approvalId] = action.at + item.remainingMs;
      const next: RoleState = { ...state, snapshot: action.snapshot, deadlines: { ...state.deadlines, ...deadlines } };
      const shown = next.shown;
      if (shown === null) return showNext(next);
      if (shown.phase !== 'open') return next;
      const fresh = pendingOf(next).find((item) => item.approvalId === shown.approval.approvalId);
      return fresh ? { ...next, shown: { ...shown, approval: fresh } } : showNext({ ...next, shown: null });
    }
    case 'closed': {
      const { approvalId, state: final, staleReason } = action.closed;
      const closedIds = [...state.closedIds.filter((id) => id !== approvalId), approvalId].slice(-CLOSED_MEMORY);
      return closeShown({ ...state, closedIds }, approvalId, final, staleReason ?? null);
    }
    case 'tick': {
      const shown = state.shown;
      if (!shown || shown.phase !== 'open') return state;
      const deadline = state.deadlines[shown.approval.approvalId];
      return deadline !== undefined && action.at >= deadline ? closeShown(state, shown.approval.approvalId, 'expired', null) : state;
    }
    case 'deciding':
      return updateShown(state, action.approvalId, { busy: true, error: null });
    case 'failed':
      return updateShown(state, action.approvalId, { busy: false, error: action.message });
    case 'acknowledge': {
      // A result confirmed before the server's message arrived must not come back with the next read.
      const done = state.shown?.approval.approvalId;
      const closedIds = done === undefined ? state.closedIds : [...state.closedIds.filter((id) => id !== done), done].slice(-CLOSED_MEMORY);
      return showNext({ ...state, closedIds, shown: null });
    }
  }
}

export interface TakeoverView {
  approval: PendingApproval;
  phase: TakeoverPhase;
  staleReason: StaleReason | null;
  /** Screen-clock time the wait ends. */
  deadline: number;
  /** The whole wait, from the server's own two times. */
  totalMs: number;
  /** Other requests waiting behind this one. */
  queuedCount: number;
  busy: boolean;
  error: string | null;
}

export function takeoverView(state: RoleState): TakeoverView | null {
  const shown = state.shown;
  if (!shown) return null;
  const id = shown.approval.approvalId;
  return {
    ...shown,
    deadline: state.deadlines[id] ?? 0,
    totalMs: Math.max(0, Date.parse(shown.approval.expiresAt) - Date.parse(shown.approval.createdAt)),
    queuedCount: pendingOf(state).filter((item) => item.approvalId !== id).length,
  };
}

/** @req FR-MEM-015 AC-6 */
export function remainingSeconds(deadline: number, now: number): number {
  return Math.max(0, Math.ceil((deadline - now) / 1000));
}

/** @req FR-MEM-015 AC-6 */
export function remainingRatio(view: Pick<TakeoverView, 'deadline' | 'totalMs'>, now: number): number {
  if (view.totalMs <= 0) return 0;
  return Math.min(1, Math.max(0, (view.deadline - now) / view.totalMs));
}

/** @req FR-MEM-015 AC-6 */
export function isLowTime(seconds: number): boolean {
  return seconds <= 10;
}

/** A screen reader hears the countdown only at these two points. @req FR-MEM-015 AC-6 */
export function shouldAnnounce(seconds: number): boolean {
  return seconds === 30 || seconds === 10;
}

export type DecisionAnswer =
  | { kind: 'decided'; state: 'approved' | 'rejected' }
  | { kind: 'closed'; state: ApprovalFinalState; staleReason?: StaleReason }
  | { kind: 'failed' };

/** What the decision call returns to the screen: a failure carries the words to show. */
export type DecisionResult = Exclude<DecisionAnswer, { kind: 'failed' }> | { kind: 'failed'; message: string };

const FINAL_STATES: readonly string[] = ['approved', 'rejected', 'expired', 'stale'];
const STALE_REASONS: readonly string[] = ['candidate-closed', 'lead-changed'];

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

/** POST /api/roles/approvals/:id/decision. A 409 is an expected answer, not a failure. @req FR-MEM-010 AC-2 */
export function readDecisionAnswer(status: number, data: unknown): DecisionAnswer {
  const body = recordOf(data);
  if (status === 200 && (body?.state === 'approved' || body?.state === 'rejected')) return { kind: 'decided', state: body.state };
  const error = recordOf(body?.error);
  if (status === 409 && error?.code === 'APPROVAL_CLOSED' && typeof error.state === 'string' && FINAL_STATES.includes(error.state)) {
    const answer: DecisionAnswer = { kind: 'closed', state: error.state as ApprovalFinalState };
    if (typeof error.staleReason === 'string' && STALE_REASONS.includes(error.staleReason)) answer.staleReason = error.staleReason as StaleReason;
    return answer;
  }
  return { kind: 'failed' };
}

const DESKTOP_WIDTH = 500;
const DESKTOP_HEIGHT = 560;
const PHONE_MARGIN = 8;

/** `phone` is the app's layout rule (MOBILE_LAYOUT_QUERY), asked by the caller. @req FR-MEM-015 AC-8 */
export function takeoverDialogRect(viewport: { width: number; height: number }, phone: boolean) {
  const height = Math.max(200, Math.min(DESKTOP_HEIGHT, viewport.height - PHONE_MARGIN * 2));
  const y = Math.max(PHONE_MARGIN, Math.round((viewport.height - height) / 2));
  if (phone) {
    return { x: PHONE_MARGIN, y, width: viewport.width - PHONE_MARGIN * 2, height };
  }
  return { x: Math.round((viewport.width - DESKTOP_WIDTH) / 2), y, width: DESKTOP_WIDTH, height };
}

/** A roles:changed payload, or null when it is not one. @req FR-MEM-014 AC-1 */
export function readRoleSnapshot(data: unknown): RoleSnapshot | null {
  const body = recordOf(data);
  if (!body || !Array.isArray(body.coordinators) || !Array.isArray(body.pendingApprovals)) return null;
  if (body.lead !== null && recordOf(body.lead) === null) return null;
  return body as unknown as RoleSnapshot;
}

/** A roles:approval-closed payload, or null when it is not one. @req FR-MEM-010 AC-3 */
export function readApprovalClosed(data: unknown): ApprovalClosed | null {
  const body = recordOf(data);
  if (!body || typeof body.approvalId !== 'string' || typeof body.state !== 'string' || !FINAL_STATES.includes(body.state)) return null;
  return body as unknown as ApprovalClosed;
}
