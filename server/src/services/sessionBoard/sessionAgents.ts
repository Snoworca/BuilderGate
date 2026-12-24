// FR-SBOARD-001 AC-1 AC-2, FR-TGS-002 AC-3, FR-MSG-004 AC-1, FR-LOOP-008 AC-11: the one place that tells for a tab whether an
// agent is in it, from its record, its shell and what is in front of its terminal: for showing it and for typing into it.
import { statSync } from 'node:fs';
import type { WorkspaceTab } from '../../types/workspace.types.js';
import type { SessionManager } from '../SessionManager.js';
import { agentPresence, isAgentSession, isAgentStarting, messageTaker, presentAgent, type AgentHistory, type AgentPresence, type AgentSignals } from './agentPresence.js';
import type { SessionFrontReader } from './sessionFront.js';

export type AgentTab = Pick<WorkspaceTab, 'sessionId' | 'currentSessionId' | 'lifecycleState' | 'agentKind' | 'agentStatus' | 'agentProgram' | 'awaitingInput' | 'lastSeenAt'>;

type RuntimeInfo = Pick<NonNullable<ReturnType<SessionManager['getAgentRuntimeInfo']>>, 'foregroundAppId' | 'runningCommand' | 'ptyPid'>;

/** No agent takes a message; returning: one may still come back after a restart; starting: open_agent started one, which was not seen yet. */
export type AgentAway = 'away' | 'returning' | 'starting';

export interface SessionAgentsDeps {
  front: Pick<SessionFrontReader, 'read' | 'readForTyping' | 'askAnew' | 'typed' | 'isLookNew' | 'commandLine'>;
  sessions: Pick<SessionManager, 'hasSession' | 'getCwdFilePath' | 'getSessionLaunchCommand' | 'getBracketedPasteMode'> & {
    getSession: (sessionId: string) => { status: string } | null;
    getAgentRuntimeInfo: (sessionId: string) => RuntimeInfo | null;
  };
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** How long after the tabs were restored their agents may still be coming back. */
const AGENT_RETURN_MS = 2 * 60_000;
/** How long after it came a message between agents may wait for a look; on Windows one takes some seconds. */
const LOOK_LIMIT_MS = 10_000;
const LOOK_AGAIN_MS = 250;
const WSL = /(?:^|[\\/])wsl(?:\.exe)?$/i;

// @req FR-MSG-004 AC-1
/** Calls `entered` after every line that a person enters in the browser: only their input is written through writeInputDetailed. */
export function onUserEnter<Rest extends unknown[], Result extends { ok: boolean }>(
  sessions: { writeInputDetailed: (sessionId: string, input: string, ...rest: Rest) => Result }, entered: (sessionId: string) => void,
): void {
  const write = sessions.writeInputDetailed.bind(sessions);
  sessions.writeInputDetailed = (sessionId, input, ...rest) => {
    const result = write(sessionId, input, ...rest);
    if (result.ok && (input.includes('\r') || input.includes('\n'))) entered(sessionId);
    return result;
  };
}

export class SessionAgents {
  /** The sessions in which an agent was seen. */
  private readonly seenIn = new Set<string>();
  /** What the last look for a message found where it knew no agent: messages wait for each other, and time may be up before the next look ends. */
  private readonly noAgentIn = new Map<string, { at: number; taker: 'other' | 'away'; mayBeAgent: boolean }>();
  private returnsUntil: number | null = null;
  private readonly platform: NodeJS.Platform;
  private readonly now: () => number;

  constructor(private readonly deps: SessionAgentsDeps) {
    this.platform = deps.platform ?? process.platform;
    this.now = deps.now ?? Date.now;
  }

  // @req FR-TGS-002 AC-7
  /** The tabs were restored after a start; before that every agent may still come back. */
  restored(): void {
    this.returnsUntil = this.now() + AGENT_RETURN_MS;
  }

  readonly mayReturn = (): boolean => this.returnsUntil === null || this.now() < this.returnsUntil;

  /** The command line a session's shell is in. Every prompt of a shell rewrites its cwd file. */
  commandLine(sessionId: string, lastTyped: string | null): string | null {
    const cwdFile = this.deps.sessions.getCwdFilePath(sessionId);
    return this.deps.front.commandLine(sessionId, lastTyped, (cwdFile && statSync(cwdFile, { throwIfNoEntry: false })?.mtimeMs) || 0);
  }

  /** What tells whether an agent is in a session. typing: looked at afresh, instead of what is known. */
  signals(tab: AgentTab, sessionId: string, typing = false): AgentHistory {
    const { front, sessions } = this.deps;
    const runtime = sessions.getAgentRuntimeInfo(sessionId);
    const known: AgentSignals = {
      foregroundAppId: runtime?.foregroundAppId ?? null,
      runningCommand: this.commandLine(sessionId, runtime?.runningCommand ?? null),
      awaitingInput: tab.awaitingInput,
      agentKind: tab.agentKind,
      agentStatus: tab.agentStatus,
    };
    const history = { lastSeenAt: tab.lastSeenAt, agentWasSeen: this.seenIn.has(sessionId) };
    const terminal = {
      pid: runtime?.ptyPid ?? null, id: sessionId,
      inWsl: this.platform === 'win32' && WSL.test(sessions.getSessionLaunchCommand(sessionId) ?? ''),
      programs: [tab.agentProgram, tab.agentKind].filter((program) => program !== undefined),
      soon: this.mayReturn() || isAgentStarting({ ...known, ...history, front: { is: 'program', agent: null } }, this.now()),
    };
    const seen = { ...known, front: typing ? front.readForTyping(terminal) : front.read(terminal) };
    if (isAgentSession(seen)) this.seenIn.add(sessionId);
    return { ...seen, ...history };
  }

  // @req FR-MSG-004 AC-1 FR-LOOP-008 AC-7
  /** The agent a list shows for a tab, from what is known: it starts no look, so it does not tell whether to type. */
  shown(tab: AgentTab): { kind: string; status: string } | null {
    const sessionId = tab.currentSessionId ?? tab.sessionId;
    if (!this.isAlive(tab, sessionId)) return null;
    const seen = this.signals(tab, sessionId);
    return presentAgent(seen, this.deps.sessions.getSession(sessionId)?.status)
      ?? (tab.agentKind && isAgentStarting(seen, this.now()) ? { kind: tab.agentKind, status: 'starting' } : null);
  }

  // @req FR-MSG-004 AC-1 AC-6 FR-LOOP-008 AC-11
  /** Whether an agent is in the tab now. May start a look; the reader's onLooked follows it. */
  forTyping(tab: AgentTab): AgentPresence {
    const sessionId = tab.currentSessionId ?? tab.sessionId;
    const seen: AgentHistory = this.isAlive(tab, sessionId) ? this.signals(tab, sessionId, true) : { foregroundAppId: null, front: { is: 'shell', agent: null } };
    return agentPresence(seen, this.mayReturn(), this.now());
  }

  // @req FR-MCP-002 AC-11
  /** Whether a shell, an editor or a program that takes no pastes would get a message for the agent of the tab. False when that cannot be told in time. An agent that open_agent starts is waited for. */
  async isAway(tab: AgentTab, askedAt: number, sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); })): Promise<false | AgentAway> {
    const { front, sessions } = this.deps;
    front.askAnew(tab.currentSessionId ?? tab.sessionId);
    // A shell has bracketed paste on too, at its prompt: it must be on before and after the look that finds an unknown program.
    let tookPaste = sessions.getBracketedPasteMode(tab.currentSessionId ?? tab.sessionId);
    for (let looked = false; ; looked = true) {
      const sessionId = tab.currentSessionId ?? tab.sessionId;
      if (!this.isAlive(tab, sessionId)) return false;
      const seen = this.signals(tab, sessionId, true);
      const takesPaste = sessions.getBracketedPasteMode(sessionId);
      const found = this.noAgentIn.get(sessionId);
      const last = found !== undefined && found.at >= askedAt ? found : null;
      // Where a look found a shell, the agent on the screen is a left-over.
      const taker = messageTaker(seen, !this.mayReturn() && last?.taker !== 'away');
      const opened = this.wasJustOpened(seen);
      const opening = opened && !seen.agentWasSeen;
      const away = opening ? 'starting' : this.mayReturn() ? 'returning' : 'away';
      const inTime = this.now() - askedAt < LOOK_LIMIT_MS;
      if (taker === 'agent') {
        this.noAgentIn.delete(sessionId);
        // Until it takes pastes its first prompt may stand unsent in its input, and the message would be sent with it.
        if (!opened || takesPaste || !inTime) return false;
      } else if (taker !== null) {
        const mayBeAgent = taker === 'other' && looked && tookPaste && takesPaste && front.isLookNew(sessionId);
        this.noAgentIn.set(sessionId, { at: this.now(), taker, mayBeAgent });
        if (mayBeAgent) return false;
        if (taker === 'away' && !(opening && inTime)) return away;
        if (!inTime && (looked || !takesPaste)) return away;
      } else if (seen.front?.is !== 'looking') {
        return false;
      } else if (!inTime) {
        return last !== null && !(last.mayBeAgent && takesPaste) && away;
      }
      if (taker !== null) {
        tookPaste = takesPaste;
        front.typed(sessionId); // only a look that begins now tells
      }
      await sleep(LOOK_AGAIN_MS);
    }
  }

  /** open_agent opened the tab a moment ago. An agent that was starting when the server stopped comes back in another way, if at all. */
  private wasJustOpened(seen: AgentHistory): boolean {
    return this.returnsUntil !== null && Date.parse(seen.lastSeenAt ?? '') >= this.returnsUntil - AGENT_RETURN_MS
      && isAgentStarting({ ...seen, agentWasSeen: false, front: { is: 'program', agent: null } }, this.now());
  }

  isAlive(tab: AgentTab, sessionId: string): boolean {
    return tab.lifecycleState !== 'stopped' && this.deps.sessions.hasSession(sessionId);
  }
}
