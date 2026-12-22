import type { ExternalCallKind, ExternalCallTrace } from './externalSessionApi.js';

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

export function createExternalApiCallRecord(): ExternalApiCallRecord {
  return { add: () => undefined, list: () => [] };
}
