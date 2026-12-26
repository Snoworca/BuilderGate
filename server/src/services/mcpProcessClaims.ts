// FR-MCP-025 AC-7: the stateless MCP protocol has no connection to keep a claim on, so a claim is kept for the agent
// process that made it. In memory only: a restart of the server ends every claim.
import type { McpCallerProcess, McpCallerProcessResolver, McpCallerRequest } from './mcpCallerSession.js';

/** The start time is worked out from an age in whole seconds, so two reads of one process differ a little. */
const SAME_START_MS = 5_000;
const MAX_CLAIMS = 256;
const MAX_SOCKETS = 512;

export interface McpProcessClaims {
  /** False when no agent process is found behind the request; the claim is then not kept. */
  keep(request: McpProcessClaimRequest, token: string): Promise<boolean>;
  tokenOf(request: McpProcessClaimRequest): Promise<string | undefined>;
  forget(token: string): void;
}

export interface McpProcessClaimRequest extends McpCallerRequest {
  /** Names one socket; without it nothing is remembered about the socket, as its port may be used again. */
  connectionId?: string;
}

export function createMcpProcessClaims(resolve: McpCallerProcessResolver | undefined): McpProcessClaims {
  const claims = new Map<number, { startedAtMs?: number; token: string }>();
  const sockets = new Map<string, McpCallerProcess>();

  const processOf = async (request: McpProcessClaimRequest): Promise<McpCallerProcess | undefined> => {
    if (!resolve || !Number.isInteger(request.listenerPort) || !Number.isInteger(request.clientPort)) return undefined;
    const { connectionId, remoteAddress, listenerPort, clientPort } = request;
    const socket = connectionId && `${connectionId}|${remoteAddress}|${clientPort}`;
    const known = socket ? sockets.get(socket) : undefined;
    if (known) return known;
    const found = await resolve({ remoteAddress, listenerPort, clientPort });
    if (found && socket) setBounded(sockets, socket, found, MAX_SOCKETS);
    return found;
  };

  return {
    keep: async (request, token) => {
      const caller = await processOf(request);
      if (!caller) return false;
      setBounded(claims, caller.pid, { startedAtMs: caller.startedAtMs, token }, MAX_CLAIMS);
      return true;
    },
    tokenOf: async (request) => {
      // Most servers never see a claim; then no process is looked up.
      if (claims.size === 0) return undefined;
      const caller = await processOf(request);
      const claim = caller && claims.get(caller.pid);
      if (!claim) return undefined;
      return Math.abs((claim.startedAtMs ?? 0) - (caller.startedAtMs ?? 0)) <= SAME_START_MS ? claim.token : undefined;
    },
    forget: (token) => {
      for (const [pid, claim] of claims) if (claim.token === token) claims.delete(pid);
    },
  };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  map.delete(key);
  while (map.size >= max) map.delete(map.keys().next().value as K);
  map.set(key, value);
}
