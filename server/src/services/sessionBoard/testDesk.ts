// A desk over an in-memory sessions.db with hand-moved tabs, roles, terminals and ticks, for the tests of this folder.
import type { SqliteDatabase } from '../../utils/nodeSqlite.js';
import type { InputOutcome } from '../McpGatewayDeliveryResult.js';
import type { AgentPresence } from './agentPresence.js';
import type { AgentDesk, AgentDeskPorts, OpenTab } from './agentDesk.js';
import { openSessionBoardDatabase } from './sessionBoardDatabase.js';
import { GatewayLines } from './reportRouting.js';
import { createSessionDesk, type SessionDesk } from './sessionDesk.js';
import type { WaitingSession } from './sessionStateLog.js';

type Row = Record<string, unknown>;

/** Nobody holds a role, no terminal is busy and every input is typed. */
export const QUIET_PORTS: AgentDeskPorts = {
  workspaces: () => [],
  roles: { leadSessionKey: () => null, coordinatorsOf: () => [] },
  holdReasons: () => [],
  agentForTyping: () => 'here',
  deliver: async () => 'typed',
};

export interface TestDesk {
  desk: SessionDesk;
  agents: AgentDesk;
  db: SqliteDatabase;
  tabs: OpenTab[];
  roles: { lead: string | null; coordinators: string[] };
  /** The sessions whose terminal takes no input now. */
  busy: Set<string>;
  /** The sessions that show a choice prompt, where a typed line would answer it. */
  prompting: Set<string>;
  /** What a look for the agent of a session says; 'here' when it is not given. */
  presence: Map<string, AgentPresence>;
  waiting: Array<Pick<WaitingSession, 'sessionKey' | 'state' | 'reason' | 'limit'>>;
  terminal: { answer: InputOutcome; paused?: Promise<void> };
  /** Every text the terminal was asked to type, also those it refused or kept. */
  asked: string[];
  gatewayLines: GatewayLines;
  typed: Array<{ to: string; text: string; submit: boolean }>;
  clock: { at: string };
  tick(ms: number): Promise<void>;
  reports(): Row[];
  row(sql: string, ...params: unknown[]): Row | undefined;
}

/** LEAD, C1, C2 (coordinators when named so) and the workers W and V in w1; X in w2. */
export async function withTestDesk(run: (bench: TestDesk) => Promise<void> | void): Promise<void> {
  const opened = await openSessionBoardDatabase(':memory:');
  if (!opened.ok) throw new Error(opened.reason);
  const { db } = opened;
  const ticks = new Map<number, () => void>();
  const tabs: OpenTab[] = [
    ...['LEAD', 'C1', 'C2', 'W', 'V'].map((key) => ({ id: 't-' + key, sessionKey: key, workspaceId: 'w1', name: 'name-' + key, lastCwd: '/' + key })),
    { id: 't-X', sessionKey: 'X', workspaceId: 'w2', name: 'name-X' },
  ];
  const roles: TestDesk['roles'] = { lead: null, coordinators: [] };
  const busy = new Set<string>();
  const prompting = new Set<string>();
  const presence: TestDesk['presence'] = new Map();
  const waiting: TestDesk['waiting'] = [];
  const terminal: TestDesk['terminal'] = { answer: 'typed' };
  const typed: TestDesk['typed'] = [];
  const asked: TestDesk['asked'] = [];
  const gatewayLines = new GatewayLines();
  const clock = { at: '2026-12-22T08:10:00.000Z' };
  const desk = createSessionDesk({
    db, gatewayLines, tabs: () => tabs, now: () => new Date(clock.at), broadcast: () => {},
    waiting: () => waiting as WaitingSession[],
    scheduler: { every: (ms, tick) => { ticks.set(ms, tick); return { stop: () => { ticks.delete(ms); } }; } },
    ports: {
      workspaces: () => [{ id: 'w1', name: 'One' }, { id: 'w2', name: 'Two' }],
      roles: {
        leadSessionKey: () => roles.lead,
        coordinatorsOf: (workspaceId) => roles.coordinators.filter((key) => tabs.some((tab) => tab.sessionKey === key && tab.workspaceId === workspaceId)),
      },
      holdReasons: (key) => [...(busy.has(key) ? ['SESSION_BUSY'] : []), ...(prompting.has(key) ? ['AWAITING_INPUT'] : [])],
      agentForTyping: (key) => presence.get(key) ?? 'here',
      deliver: async (to, text, submit) => {
        asked.push(text);
        if (terminal.paused) await terminal.paused;
        if (terminal.answer === 'typed' || terminal.answer === 'unentered') typed.push({ to, text, submit });
        return terminal.answer;
      },
    },
  });
  try {
    await run({
      desk, agents: desk.agents, db, tabs, roles, busy, prompting, presence, waiting, terminal, typed, asked, gatewayLines, clock,
      tick: async (ms) => { ticks.get(ms)!(); await new Promise((resolve) => setImmediate(resolve)); },
      reports: () => db.prepare('SELECT * FROM session_reports ORDER BY id').all() as Row[],
      row: (sql, ...params) => db.prepare(sql).get(...params) as Row | undefined,
    });
  } finally {
    desk.stop();
    db.close();
  }
}
