// The session board as agents use it: who supervises whom, reports and their inbox, progress, missions and the board.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { HeldLines } from '../mainConversationDelivery.js';
import type { InputOutcome } from '../McpGatewayDeliveryResult.js';
import { LeadInputMetrics, SEVERAL_SENDERS, type LeadInput } from './leadInputMetrics.js';
import { type GatewayLines, isShort, ReportQueue, reportForm, type ReportInput } from './reportRouting.js';
import type { AgentPresence } from './agentPresence.js';
import type { AgentSessionMeta } from './sessionDesk.js';
import { FIELD_LIMITS, type DeskTab, type MetaChanges, type MetaWriter, type MetaWriteResult, type ProgressState, type WriteRefusal } from './sessionMetaStore.js';
import { oneLine, reportName, SessionReportsStore, type Inbox, type InboxOwner, type ReportRole, type ReportStatus, type WholeReport } from './sessionReportsStore.js';
import { NEEDS_HAND, type WaitingSession } from './sessionStateLog.js';

export const REPORT_CHECK_EVERY_MS = 2_000;
const MESSAGE_SUMMARY_LENGTH = 120;

/** An open tab with what the board shows of it. */
export interface OpenTab extends DeskTab {
  name?: string;
  agentStatus?: string;
  leaderSessionKey?: string | null;
}

export interface AgentDeskPorts {
  workspaces: () => ReadonlyArray<{ id: string; name: string }>;
  roles: { leadSessionKey(): string | null; coordinatorsOf(workspaceId: string): readonly string[] };
  /** Why nothing may be typed into the session now. */
  holdReasons: (sessionKey: string) => readonly string[];
  /** Whether an agent is in the session now. */
  agentForTyping: (sessionKey: string) => AgentPresence;
  deliver: (sessionKey: string, text: string, submit: boolean) => Promise<InputOutcome>;
}

type Wait = Pick<WaitingSession, 'sessionKey' | 'state' | 'reason' | 'limit'>;
type WaitFlag = (typeof NEEDS_HAND)[keyof typeof NEEDS_HAND];

export interface AgentDeskDeps {
  db: SqliteDatabase;
  now: () => Date;
  tabs: () => ReadonlyMap<string, OpenTab>;
  get: (sessionKey: string) => AgentSessionMeta | undefined;
  /** Every session, closed ones too. */
  list: () => AgentSessionMeta[];
  write: (sessionKey: string, writer: MetaWriter, changes: MetaChanges) => MetaWriteResult;
  /** Only a session with a row hands its reports and its sessions over at a restore. */
  keepRow: (sessionKey: string) => void;
  waiting: () => readonly Wait[];
  ports: AgentDeskPorts;
  gatewayLines: GatewayLines;
}

export interface AgentMessage {
  sender: string;
  recipient: string;
  /** The role it was addressed to. */
  role?: ReportRole;
  /** The leader of the sender, when it answers that one. */
  leader?: string;
  prompt: string;
  /** The sender tag that starts what is typed. */
  tag: string | undefined;
  /** What is typed without the board. */
  raw: string;
  submit: boolean;
}

export interface TakenMessage {
  id: string;
  /** What to type now; null when it waits for the recipient. */
  text: string | null;
  settle(outcome: InputOutcome): 'raw' | 'notice' | 'held';
}

export interface SessionRef { sessionKey: string; alias: string }
export type Supervisor =
  | { kind: 'session'; sessionKey: string; via: 'assigned' | 'coordinator' | 'lead' }
  | { kind: 'role'; role: 'coordinator'; workspaceId: string; candidates: readonly string[] }
  | { kind: 'none' };
export type SupervisorRef = SessionRef & { via: 'assigned' | 'coordinator' | 'lead' };

export interface MissionFields {
  project?: string | null;
  duty?: string | null;
  goal?: string | null;
  note?: string | null;
}

export type AssignRefusal = 'TARGET_NOT_FOUND' | 'TARGET_OUTSIDE_WORKSPACE' | 'NOT_SUPERVISOR' | 'INVALID_VALUE' | WriteRefusal;
export type AssignResult = { ok: true } | { ok: false; code: AssignRefusal; field?: string };

export type ProgressResult =
  | { ok: true; report: { id: string; delivery: 'raw' | 'notice' | 'held' | 'stored' }; deliveredTo: SupervisorRef | { role: 'coordinator'; candidates: SessionRef[] } | null }
  | { ok: false; code: AssignRefusal; field?: string };

export interface Mission {
  project: string | null;
  duty: string | null;
  goal: string | null;
  supervisor: SupervisorRef | null;
  supervisorCandidates?: SessionRef[];
  progress: AgentSessionMeta['progress'];
  agentNote: string | null;
  unreadReports: number;
}

export interface BoardQuery {
  scope: 'supervised' | 'workspace' | 'all';
  /** The id or the name of a workspace; the caller's own when left out. */
  workspace?: string;
  includeClosed: boolean;
  needsHandOnly: boolean;
  limit: number;
}

export interface BoardRow {
  sessionKey: string;
  alias: string | null;
  workspace: string | null;
  project: string | null;
  duty: string | null;
  goal: string | null;
  progress: (NonNullable<AgentSessionMeta['progress']> & { ageSeconds: number }) | null;
  agentStatus: string | null;
  cwd: string | null;
  closedAt: string | null;
  needsHand: Record<WaitFlag | 'blocked' | 'any', boolean>;
  /** Why it is limited and when that ends, null when the notice does not say; continues: the agent goes on by itself then. */
  limit: { reason: string | null; resetsAt: string | null; continues: boolean } | null;
  supervision?: 'shared';
}

export type BoardResult = { ok: true; sessions: BoardRow[] } | { ok: false; code: 'BOARD_SCOPE_NOT_ALLOWED' | 'TARGET_NOT_FOUND' };

export interface AgentDesk {
  /** undefined: the message is no report, or it could not be stored, and is typed the way it always was. */
  takeMessage(message: AgentMessage): TakenMessage | undefined;
  setProgress(caller: string, tag: string | undefined, progress: { state: ProgressState; summary: string; detail?: string }): Promise<ProgressResult>;
  listReports(caller: string, status: ReportStatus, limit: number): Inbox;
  readReport(caller: string, id: number): WholeReport | undefined;
  markReports(caller: string, ids: readonly number[], as: 'read' | 'handled', note: string | null): Array<{ id: string; result: 'ok' | 'REPORT_NOT_FOUND' }>;
  mission(sessionKey: string): Mission;
  /** The open session that assigned this one its work; a coordinator or lead that only stands in is not told. */
  assignedSupervisorOf(sessionKey: string): string | null;
  assign(caller: string, target: string, fields: MissionFields): AssignResult;
  /** The mission a session gets from the one that created it. */
  setUp(sessionKey: string, creator: string, fields: MissionFields): AssignResult;
  board(caller: string, query: BoardQuery): BoardResult;
  leadInput(hours: number): LeadInput;
  /** For the input gateway, which types some lines later. */
  heldLines: HeldLines;
}

export interface AgentDeskRuntime extends AgentDesk {
  flushReports(): void;
  handOutReports(): Promise<void>;
  dropReports(sessionKeys: readonly string[]): void;
}

export function createAgentDesk(deps: AgentDeskDeps): AgentDeskRuntime {
  const { roles } = deps.ports;
  const aliasOf = (sessionKey: string) => deps.tabs().get(sessionKey)?.name ?? sessionKey;
  const ref = (sessionKey: string): SessionRef => ({ sessionKey, alias: aliasOf(sessionKey) });
  const reports = new SessionReportsStore(deps.db, deps.now);
  const metrics = new LeadInputMetrics(deps.db, deps.now, (key) => (key === SEVERAL_SENDERS ? key : aliasOf(key)));
  const queue = new ReportQueue({ gatewayLines: deps.gatewayLines, reports, metrics, isOpen: (key) => deps.tabs().has(key), holdReasons: deps.ports.holdReasons, agentForTyping: deps.ports.agentForTyping, deliver: deps.ports.deliver });

  const coordinates = (sessionKey: string, workspaceId: string | undefined) => workspaceId !== undefined && roles.coordinatorsOf(workspaceId).includes(sessionKey);
  /** The workspace a session coordinates. */
  const coordinatedBy = (sessionKey: string): string | null => {
    const workspaceId = deps.tabs().get(sessionKey)?.workspaceId;
    return workspaceId !== undefined && coordinates(sessionKey, workspaceId) ? workspaceId : null;
  };

  // @req FR-SBOARD-010 AC-2 AC-4
  const supervisorOf = (tab: OpenTab, assigned: string | null): Supervisor => {
    const sessionKey = tab.sessionKey!;
    const other = (key: string) => key !== sessionKey && deps.tabs().has(key);
    if (assigned !== null && other(assigned)) return { kind: 'session', sessionKey: assigned, via: 'assigned' };
    const candidates = roles.coordinatorsOf(tab.workspaceId).filter(other);
    if (candidates.length === 1) return { kind: 'session', sessionKey: candidates[0], via: 'coordinator' };
    if (candidates.length > 1) return { kind: 'role', role: 'coordinator', workspaceId: tab.workspaceId, candidates };
    const lead = roles.leadSessionKey();
    return lead !== null && other(lead) ? { kind: 'session', sessionKey: lead, via: 'lead' } : { kind: 'none' };
  };
  const resolveSupervisor = (sessionKey: string): Supervisor => {
    const tab = deps.tabs().get(sessionKey);
    return tab ? supervisorOf(tab, deps.get(sessionKey)?.supervisorSessionKey ?? null) : { kind: 'none' };
  };
  /** The role through which a supervisor was found, and the workspace of a coordinator. */
  const roleOf = (role: ReportRole | undefined, holder: string) => ({
    role: role ?? null,
    workspaceId: role === 'coordinator' ? deps.tabs().get(holder)?.workspaceId ?? null : null,
  });
  const viaRole = (supervisor: Supervisor): ReportRole | undefined =>
    (supervisor.kind === 'session' && supervisor.via !== 'assigned' ? supervisor.via : undefined);

  const inboxOf = (sessionKey: string): InboxOwner => ({ sessionKey, lead: roles.leadSessionKey() === sessionKey, coordinatorOf: coordinatedBy(sessionKey) });

  const toChanges = ({ project, duty, goal, note }: MissionFields): MetaChanges => ({ project, duty, goal, agentNote: note });
  const answered = (result: MetaWriteResult): AssignResult => {
    if (result.ok) return { ok: true };
    if (result.code === 'SESSION_META_NOT_FOUND') return { ok: false, code: 'TARGET_NOT_FOUND' };
    return { ok: false, code: result.code, field: result.field === 'agentNote' ? 'note' : result.field };
  };
  // @req FR-SBOARD-009 AC-1
  const setUp = (sessionKey: string, creator: string, fields: MissionFields): AssignResult => {
    deps.keepRow(creator);
    return answered(deps.write(sessionKey, { source: 'supervisor', sessionKey: creator }, { ...toChanges(fields), supervisor: creator }));
  };

  // @req FR-SBOARD-011 AC-3
  const assignRefusal = (caller: string, target: OpenTab): AssignRefusal | null => {
    if (roles.leadSessionKey() === caller || coordinates(caller, target.workspaceId)) return null;
    if (deps.get(target.sessionKey!)?.supervisorSessionKey === caller) return null;
    return coordinatedBy(caller) !== null ? 'TARGET_OUTSIDE_WORKSPACE' : 'NOT_SUPERVISOR';
  };

  // @req FR-SBOARD-011 AC-5
  /** Which sessions a query is about, or why the caller may not ask. */
  const boardWorkspace = (caller: string, { scope, workspace }: BoardQuery): { id: string | null } | Extract<BoardResult, { ok: false }> => {
    if (scope === 'supervised') return { id: null };
    const lead = roles.leadSessionKey() === caller;
    if (scope === 'all') return lead ? { id: null } : { ok: false, code: 'BOARD_SCOPE_NOT_ALLOWED' };
    const known = deps.ports.workspaces();
    const id = workspace === undefined ? deps.tabs().get(caller)?.workspaceId
      : (known.find((one) => one.id === workspace) ?? known.find((one) => one.name === workspace))?.id;
    if (!lead && !coordinates(caller, id)) return { ok: false, code: 'BOARD_SCOPE_NOT_ALLOWED' };
    return id === undefined ? { ok: false, code: 'TARGET_NOT_FOUND' } : { id };
  };

  // @req FR-SBOARD-011 AC-4
  /** Whether the caller supervises a session, alone or with others. */
  const supervision = (caller: string, meta: AgentSessionMeta, tab: OpenTab | undefined): 'alone' | 'shared' | null => {
    if (meta.sessionKey === caller) return null;
    if (!tab) return meta.supervisorSessionKey === caller ? 'alone' : null;
    const supervisor = supervisorOf(tab, meta.supervisorSessionKey);
    if (supervisor.kind === 'session') return supervisor.sessionKey === caller ? 'alone' : null;
    return supervisor.kind === 'role' && supervisor.candidates.includes(caller) ? 'shared' : null;
  };

  // @req FR-SBOARD-011 AC-6 AC-7
  const boardRow = (meta: AgentSessionMeta, tab: OpenTab | undefined, wait: Wait | undefined, names: ReadonlyMap<string, string>): BoardRow => {
    const flags = Object.fromEntries(Object.entries(NEEDS_HAND).map(([state, flag]) => [flag, wait?.state === state])) as Record<WaitFlag, boolean>;
    const needs = { ...flags, blocked: tab !== undefined && meta.progress?.state === 'blocked' };
    return {
      sessionKey: meta.sessionKey,
      alias: tab?.name ?? null,
      workspace: names.get(meta.workspaceId ?? '') ?? null,
      project: meta.project?.name ?? null,
      duty: meta.duty,
      goal: meta.goal,
      progress: meta.progress && { ...meta.progress, ageSeconds: Math.max(0, Math.floor((deps.now().getTime() - Date.parse(meta.progress.reportedAt)) / 1_000)) },
      agentStatus: tab?.agentStatus ?? null,
      cwd: meta.cwd,
      closedAt: meta.closedAt,
      needsHand: { ...needs, any: Object.values(needs).some(Boolean) },
      limit: wait?.limit ? { reason: wait.reason, ...wait.limit } : null,
    };
  };

  // @req FR-SBOARD-006 AC-1 AC-4 AC-7
  // @req FR-SBOARD-008 AC-1
  const takeMessage = ({ sender, recipient, role, leader, prompt, tag, raw, submit }: AgentMessage): TakenMessage | undefined => {
    const from = deps.tabs().get(sender);
    if (!from || !deps.tabs().has(recipient)) return undefined;
    const supervisor = resolveSupervisor(sender);
    const supervises = supervisor.kind === 'session' && supervisor.sessionKey === recipient;
    const leads = leader === recipient || from.leaderSessionKey === recipient;
    if (!supervises && !leads && roles.leadSessionKey() !== recipient && coordinatedBy(recipient) === null) return undefined;
    // A paste cannot hold a line break: the gateway refuses it, and the sender must hear that.
    if (!submit && isShort(prompt) && /[\r\n]/.test(raw)) return undefined;
    deps.keepRow(sender);
    deps.keepRow(recipient);
    const id = reports.add({
      sender: ref(sender), recipient, ...roleOf(role ?? (supervises ? viaRole(supervisor) : undefined), recipient),
      kind: 'message', state: null, summary: oneLine(prompt, MESSAGE_SUMMARY_LENGTH), body: prompt, delivery: 'held',
    });
    const item: ReportInput = { id, recipient, sender, state: null, prompt, submit, ...reportForm(id, null, tag, prompt, raw) };
    const wait = queue.mustWait(recipient);
    if (!wait) return { id: reportName(id), text: item.text, settle: queue.start(item) };
    queue.hold(item);
    return { id: reportName(id), text: null, settle: () => 'held' };
  };

  return {
    // @req FR-SBOARD-006 AC-6
    takeMessage: (message) => {
      try {
        return takeMessage(message);
      } catch (error) {
        console.warn('[SessionBoard] could not store a report:', error);
        return undefined;
      }
    },

    // @req FR-SBOARD-010 AC-1 AC-2 AC-3 AC-4 AC-5
    // @req FR-SBOARD-008 AC-2
    setProgress: async (caller, tag, { state, summary, detail }) => {
      const written = answered(deps.write(caller, { source: 'self', sessionKey: caller }, { progress: { state, summary } }));
      if (!written.ok) return written;
      let supervisor = resolveSupervisor(caller);
      const lead = roles.leadSessionKey();
      if (supervisor.kind === 'role' && state === 'blocked' && lead !== null && lead !== caller && deps.tabs().has(lead)) supervisor = { kind: 'session', sessionKey: lead, via: 'lead' };
      const prompt = detail ? `${summary.trim()}\n\n${detail}` : summary.trim();
      const report = { sender: ref(caller), kind: 'progress' as const, state, summary: oneLine(summary.trim(), FIELD_LIMITS.progress), body: prompt };
      if (supervisor.kind !== 'session') {
        const shared = supervisor.kind === 'role' ? supervisor : null;
        const id = reports.add({ ...report, recipient: null, role: shared && shared.role, workspaceId: shared && shared.workspaceId, delivery: 'stored' });
        return {
          ok: true, report: { id: reportName(id), delivery: 'stored' },
          deliveredTo: shared && { role: shared.role, candidates: shared.candidates.map(ref) },
        };
      }
      const recipient = supervisor.sessionKey;
      deps.keepRow(recipient);
      const id = reports.add({ ...report, recipient, ...roleOf(viaRole(supervisor), recipient), delivery: 'held' });
      const raw = `${tag ? `${tag} ` : ''}progress ${state}: ${prompt}`;
      const item: ReportInput = { id, recipient, sender: caller, state, prompt, submit: true, ...reportForm(id, state, tag, prompt, raw) };
      let delivery: 'raw' | 'notice' | 'held' = 'held';
      if (state === 'blocked' ? queue.mustWaitBlocked(recipient) : queue.mustWait(recipient)) queue.hold(item);
      else {
        const settle = queue.start(item);
        delivery = settle(await deps.ports.deliver(recipient, item.text, true));
      }
      return { ok: true, report: { id: reportName(id), delivery }, deliveredTo: { ...ref(recipient), via: supervisor.via } };
    },

    listReports: (caller, status, limit) => reports.list(inboxOf(caller), status, limit),
    readReport: (caller, id) => reports.read(inboxOf(caller), id),
    markReports: (caller, ids, as, note) => {
      const owner = inboxOf(caller);
      return ids.map((id) => ({ id: reportName(id), result: reports.mark(owner, id, as, note) ? 'ok' : 'REPORT_NOT_FOUND' }));
    },

    // @req FR-SBOARD-011 AC-1
    mission: (sessionKey) => {
      const meta = deps.get(sessionKey);
      const supervisor = resolveSupervisor(sessionKey);
      return {
        project: meta?.project?.name ?? null,
        duty: meta?.duty ?? null,
        goal: meta?.goal ?? null,
        supervisor: supervisor.kind === 'session' ? { ...ref(supervisor.sessionKey), via: supervisor.via } : null,
        ...(supervisor.kind === 'role' ? { supervisorCandidates: supervisor.candidates.map(ref) } : {}),
        progress: meta?.progress ?? null,
        agentNote: meta?.agentNote ?? null,
        unreadReports: reports.count(inboxOf(sessionKey), 'unread'),
      };
    },

    // @req FR-MCP-031 AC-10
    assignedSupervisorOf: (sessionKey) => {
      const supervisor = resolveSupervisor(sessionKey);
      return supervisor.kind === 'session' && supervisor.via === 'assigned' ? supervisor.sessionKey : null;
    },

    // @req FR-SBOARD-011 AC-2 AC-3
    assign: (caller, target, fields) => {
      if (caller === target) return answered(deps.write(caller, { source: 'self', sessionKey: caller }, toChanges(fields)));
      const tab = deps.tabs().get(target);
      if (!tab) return { ok: false, code: 'TARGET_NOT_FOUND' };
      const code = assignRefusal(caller, tab);
      if (code) return { ok: false, code };
      if (fields.duty !== undefined || fields.goal !== undefined) return setUp(target, caller, fields);
      return answered(deps.write(target, { source: 'supervisor', sessionKey: caller }, toChanges(fields)));
    },
    setUp,

    // @req FR-SBOARD-011 AC-4 AC-5 AC-6
    board: (caller, query) => {
      const asked = boardWorkspace(caller, query);
      if ('ok' in asked) return asked;
      const tabs = deps.tabs();
      const waits = new Map(deps.waiting().map((wait) => [wait.sessionKey, wait]));
      const names = new Map(deps.ports.workspaces().map(({ id, name }) => [id, name]));
      const rows = deps.list().flatMap((meta): BoardRow[] => {
        const tab = tabs.get(meta.sessionKey);
        if (!tab && !query.includeClosed) return [];
        if (asked.id !== null && meta.workspaceId !== asked.id) return [];
        const row = boardRow(meta, tab, waits.get(meta.sessionKey), names);
        if (query.needsHandOnly && !row.needsHand.any) return [];
        if (query.scope !== 'supervised') return [row];
        const held = supervision(caller, meta, tab);
        return held === null ? [] : [held === 'shared' ? { ...row, supervision: 'shared' } : row];
      });
      const shared = (row: BoardRow) => Number(row.supervision === 'shared');
      return { ok: true, sessions: rows.sort((a, b) => shared(a) - shared(b)).slice(0, query.limit) };
    },

    leadInput: (hours) => metrics.recent(hours),
    // @req FR-SBOARD-006 AC-8
    heldLines: {
      textNow: (sessionKey, line) => {
        try {
          return queue.textNow(sessionKey, line);
        } catch (error) {
          // Better typed twice than lost.
          console.warn('[SessionBoard] could not look up a waiting report:', error);
          return line;
        }
      },
      done: (sessionKey, line, outcome) => queue.gatewayDone(sessionKey, line, outcome),
    },
    flushReports: () => queue.flush(),
    handOutReports: () => queue.handOut(),
    dropReports: (sessionKeys) => sessionKeys.forEach((key) => queue.drop(key)),
  };
}
