// FR-SBOARD-001 AC-1 AC-2, FR-TGS-002 AC-3, FR-MSG-004 AC-1, FR-LOOP-008 AC-11: the one place that tells for a tab whether an
// agent is in it, from its record, its shell and what is in front of its terminal: for showing it and for typing into it.
import { statSync } from 'node:fs';
import type { WorkspaceTab } from '../../types/workspace.types.js';
import type { SessionManager } from '../SessionManager.js';
import { agentPresence, isAgentSession, isAgentStarting, messageTaker, presentAgent, type AgentHistory, type AgentPresence, type AgentSignals } from './agentPresence.js';
import type { SessionFront, SessionFrontReader, TerminalRef } from './sessionFront.js';

export type AgentTab = Pick<WorkspaceTab, 'sessionId' | 'currentSessionId' | 'lifecycleState' | 'agentKind' | 'agentStatus' | 'agentProgram' | 'awaitingInput' | 'lastSeenAt'>;

type RuntimeInfo = Pick<NonNullable<ReturnType<SessionManager['getAgentRuntimeInfo']>>, 'foregroundAppId' | 'runningCommand' | 'ptyPid'>;

/** No agent takes a message; returning: one may still come back after a restart; starting: open_agent started one, which was not seen yet. */
export type AgentAway = 'away' | 'returning' | 'starting';

/** ready: type the first prompt now. absent: no agent came. closed: the session is gone. */
export type KickoffMoment = 'ready' | 'absent' | 'closed';

/** What the last look for a text found. detected: the agent that the screen named then. takes: it took the text. */
interface LastLook { at: number; taker: 'agent' | 'other' | 'away'; takes: boolean; detected: string | null }

const pause = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

export interface SessionAgentsDeps {
  front: Pick<SessionFrontReader, 'read' | 'readForTyping' | 'askAnew' | 'typed' | 'isLookNew' | 'commandLine'>;
  sessions: Pick<SessionManager, 'hasSession' | 'getCwdFilePath' | 'getSessionLaunchCommand' | 'getBracketedPasteMode'> & {
    getSession: (sessionId: string) => { status: string } | null;
    getAgentRuntimeInfo: (sessionId: string) => RuntimeInfo | null;
  };
  /** What was in front at the last look and still runs (LastProcesses.front). */
  lastFront?: (terminal: TerminalRef, promptAt: number) => Promise<SessionFront | undefined>;
  platform?: NodeJS.Platform;
  now?: () => number;
}

/** How long after the tabs were restored their agents may still be coming back. */
const AGENT_RETURN_MS = 2 * 60_000;
/** How long after it came a message between agents may wait for a look; on Windows one takes some seconds. */
export const LOOK_LIMIT_MS = 10_000;
const LOOK_AGAIN_MS = 250;
/** How long an agent that open_agent starts is waited for with its first prompt. */
const KICKOFF_LIMIT_MS = 2 * 60_000;
const KICKOFF_EXTRA_MS = 60_000;
/** An agent that has not turned bracketed paste on after so long in front does not use it. */
const NO_PASTE_AFTER_MS = 20_000;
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
  /** Since when an agent is in front of a terminal, as a look told and not only the screen; null when it was once. */
  private readonly inFrontSince = new Map<string, number | null>();
  /** Kept between messages: they wait for each other, and time may be up before the next look ends. */
  private readonly lastLooks = new Map<string, LastLook>();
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
    return this.deps.front.commandLine(sessionId, lastTyped, this.lastPromptAt(sessionId));
  }

  /** When the shell of a session last showed its prompt; 0 where that is not known. */
  private lastPromptAt(sessionId: string): number {
    const cwdFile = this.deps.sessions.getCwdFilePath(sessionId);
    return (cwdFile && statSync(cwdFile, { throwIfNoEntry: false })?.mtimeMs) || 0;
  }

  /** What tells whether an agent is in a session. typing: looked at afresh, instead of what is known. */
  signals(tab: AgentTab, sessionId: string, typing = false): AgentHistory {
    const { front } = this.deps;
    const runtime = this.deps.sessions.getAgentRuntimeInfo(sessionId);
    const known: AgentSignals = {
      foregroundAppId: runtime?.foregroundAppId ?? null,
      runningCommand: this.commandLine(sessionId, runtime?.runningCommand ?? null),
      awaitingInput: tab.awaitingInput,
      agentKind: tab.agentKind,
      agentStatus: tab.agentStatus,
    };
    const history = { lastSeenAt: tab.lastSeenAt, agentWasSeen: this.seenIn.has(sessionId) };
    const terminal = {
      ...this.terminalOf(tab, sessionId),
      soon: this.mayReturn() || isAgentStarting({ ...known, ...history, front: { is: 'program', agent: null } }, this.now()),
    };
    const seen = { ...known, front: typing ? front.readForTyping(terminal) : front.read(terminal) };
    if (isAgentSession(seen)) {
      this.seenIn.add(sessionId);
      if (seen.front?.is !== 'looking') this.inFrontSince.set(sessionId, this.inFrontSince.get(sessionId) ?? this.now());
    } else if (typing && (seen.front?.is === 'shell' || seen.front?.is === 'program') && this.inFrontSince.has(sessionId)) {
      this.inFrontSince.set(sessionId, null);
    }
    return { ...seen, ...history };
  }

  private terminalOf(tab: AgentTab, sessionId: string) {
    const { sessions } = this.deps;
    return {
      pid: sessions.getAgentRuntimeInfo(sessionId)?.ptyPid ?? null, id: sessionId,
      inWsl: this.platform === 'win32' && WSL.test(sessions.getSessionLaunchCommand(sessionId) ?? ''),
      programs: [tab.agentProgram, tab.agentKind].filter((program) => program !== undefined),
    };
  }

  // @req SEC-MCP-007 AC-2
  /** Whether an agent that a look found in front is known to still run, without a new look. False says nothing: isAway tells. */
  async stillRuns(tab: AgentTab): Promise<boolean> {
    const sessionId = tab.currentSessionId ?? tab.sessionId;
    if (!this.isAlive(tab, sessionId)) return false;
    const seen = this.signals(tab, sessionId);
    if (this.wasJustOpened(seen)) return false; // it may not take input yet
    const front = await this.deps.lastFront?.(this.terminalOf(tab, sessionId), this.lastPromptAt(sessionId));
    return Boolean(front?.agent) && isAgentSession({ ...seen, front }); // the name on the screen may be that of an agent that ended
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
  // @req FR-MCP-003 AC-6
  /**
   * Looks again and again for what would take one text. It takes it when a look found it in front that began after bracketed
   * paste was seen on, and paste stayed on until that look ended; the name on the screen may be that of an agent that ended.
   */
  private looksFor(by: 'message' | 'kickoff', firstId: string, askedAt: number) {
    const { front, sessions } = this.deps;
    front.askAnew(firstId);
    let looked = false;
    // Since the look began. The prompt of a shell turns paste on too, so a prompt since then ends it.
    let pasteStaysOn = sessions.getBracketedPasteMode(firstId);
    let promptAt = this.lastPromptAt(firstId);
    let beganLongInFront = false;
    return (tab: AgentTab, sessionId: string) => {
      const seen = this.signals(tab, sessionId, true);
      const takesPaste = sessions.getBracketedPasteMode(sessionId);
      const isPromptNew = this.lastPromptAt(sessionId) !== promptAt;
      pasteStaysOn &&= takesPaste && !isPromptNew;
      const opened = this.wasJustOpened(seen);
      const isLooking = seen.front?.is === 'looking';
      const kept = this.lastLooks.get(sessionId);
      let last = kept !== undefined && kept.at >= askedAt ? kept : null;
      // Where a look found a shell, the agent that was on the screen then is a left-over.
      const isLeftOver = last?.taker === 'away' && last.detected === seen.foregroundAppId;
      const taker = messageTaker(seen, !this.mayReturn() && !isLeftOver && !(isLooking && (opened || by === 'kickoff')));
      const isLongInFront = this.now() - (this.inFrontSince.get(sessionId) ?? Infinity) >= NO_PASTE_AFTER_MS;
      const isTold = taker !== null && !(taker === 'agent' && isLooking);
      const takes = isTold && taker !== 'away' && looked && front.isLookNew(sessionId)
        && (takesPaste ? pasteStaysOn : taker === 'agent' && isLongInFront && beganLongInFront && !isPromptNew);
      if (isTold) {
        last = { at: this.now(), taker, takes, detected: seen.foregroundAppId };
        this.lastLooks.set(sessionId, last);
      }
      return {
        taker, takes, opened, isLooking, last,
        /** The last look took a text, and nothing changed since. */
        stillTakes: last?.takes === true && pasteStaysOn,
        /** One more look tells more, unless that was it. */
        isFinal: looked || (!takesPaste && !(taker === 'agent' && isLongInFront)),
        next: () => {
          looked = true;
          if (!isTold) return; // a look that runs is allowed to end
          // Paste that is on while a shell is in front is that of its prompt.
          pasteStaysOn = takesPaste && taker !== 'away';
          promptAt = this.lastPromptAt(sessionId);
          beganLongInFront = isLongInFront;
          front.typed(sessionId); // only a look that begins now tells
        },
      };
    };
  }

  // @req FR-MCP-002 AC-11
  /**
   * Whether a shell, an editor or a program that takes no pastes would get a message for the agent of the tab. False when that
   * cannot be told in time. An agent that open_agent starts is waited for, and its first prompt goes in before the message.
   */
  async isAway(tab: AgentTab, askedAt: number, sleep = pause): Promise<false | AgentAway> {
    const look = this.looksFor('message', tab.currentSessionId ?? tab.sessionId, askedAt);
    for (;; await sleep(LOOK_AGAIN_MS)) {
      const sessionId = tab.currentSessionId ?? tab.sessionId;
      if (!this.isAlive(tab, sessionId)) return false;
      const inTime = this.now() - askedAt < LOOK_LIMIT_MS;
      const { taker, takes, stillTakes, opened, isLooking, last, isFinal, next } = look(tab, sessionId);
      const opening = opened && !this.inFrontSince.has(sessionId);
      const away = opening ? 'starting' : this.mayReturn() ? 'returning' : 'away';
      if (takes || (taker === 'agent' && !opened)) return false;
      if (taker === 'away' && !(opening && inTime)) return away;
      if (taker === null && !isLooking) return false;
      if (!inTime && taker !== null && isFinal) return taker === 'agent' ? 'starting' : away;
      if (!inTime && taker === null) {
        if (last === null || stillTakes) return false;
        return last.taker === 'agent' ? opened && 'starting' : away;
      }
      next();
    }
  }

  // @req FR-MCP-003 AC-6
  /** Waits for the moment to type the first prompt of an agent that open_agent started. */
  async untilKickoff(tabNow: () => AgentTab | undefined, isReportedReady: () => boolean, sleep = pause): Promise<KickoffMoment> {
    const from = this.now();
    let look: ReturnType<SessionAgents['looksFor']> | null = null;
    for (;; await sleep(LOOK_AGAIN_MS)) {
      const tab = tabNow();
      const sessionId = tab?.currentSessionId ?? tab?.sessionId;
      if (!tab || !sessionId || !this.isAlive(tab, sessionId)) return 'closed';
      look ??= this.looksFor('kickoff', sessionId, from);
      const { taker, takes, last, next } = look(tab, sessionId);
      if (takes || (isReportedReady() && taker !== 'away')) return 'ready';
      const waited = this.now() - from;
      if (waited >= KICKOFF_LIMIT_MS && last === null) return 'ready';
      // An agent that came late is still looked for a while.
      if (waited >= KICKOFF_LIMIT_MS && (last?.taker !== 'agent' || waited >= KICKOFF_LIMIT_MS + KICKOFF_EXTRA_MS)) return 'absent';
      next();
    }
  }

  /** What open_agent needs of this, for its tabs by session key. */
  kickoffPort(tabOf: (sessionKey: string) => AgentTab | undefined) {
    return {
      untilKickoff: (sessionKey: string, isReportedReady: () => boolean) => this.untilKickoff(() => tabOf(sessionKey), isReportedReady),
    };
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
