import type { ExternalCallKind, ExternalCallTrace } from './externalSessionApi.js';

const MAX_CALLS = 1_000;

/** One call of the external API by a token the server recognised. @req OBS-MCP-002 AC-1 */
export interface ExternalApiCallEntry extends ExternalCallTrace {
  at: string;
  tokenId: string;
  tokenName: string;
  kind: ExternalCallKind;
  status: number;
  /** 'OK' or the error code answered. */
  code: string;
  sourceIp: string;
}

export interface ExternalApiCallRecord {
  add(entry: ExternalApiCallEntry): void;
  /** Newest first. */
  list(): ExternalApiCallEntry[];
}

// @req OBS-MCP-002 AC-3
export function createExternalApiCallRecord(): ExternalApiCallRecord {
  const calls: ExternalApiCallEntry[] = [];
  return {
    add(entry) {
      calls.push(entry);
      if (calls.length > MAX_CALLS) calls.shift();
    },
    list: () => [...calls].reverse(),
  };
}
