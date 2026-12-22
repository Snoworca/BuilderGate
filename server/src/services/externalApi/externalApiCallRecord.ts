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
  /** How many refusals this row stands for, when more than one; the other fields are of the last. @req OBS-MCP-002 AC-4 */
  count?: number;
}

export interface ExternalApiCallRecord {
  add(entry: ExternalApiCallEntry): void;
  /** Newest first. */
  list(): ExternalApiCallEntry[];
}

const isRefused = ({ status }: ExternalApiCallEntry): boolean => status >= 400;

const isSameRefusal = (a: ExternalApiCallEntry, b: ExternalApiCallEntry): boolean => (
  a.code === b.code && a.session?.sessionKey === b.session?.sessionKey);

/** The row a refusal adds to. The path does not count: a caller could change it each time. @req OBS-MCP-002 AC-4 */
function repeatedRow(newestFirst: readonly ExternalApiCallEntry[], entry: ExternalApiCallEntry): ExternalApiCallEntry | undefined {
  if (!isRefused(entry)) return undefined;
  const ofToken = newestFirst.filter(({ tokenId }) => tokenId === entry.tokenId);
  const lastTaken = ofToken.findIndex((row) => !isRefused(row));
  return ofToken.slice(0, lastTaken === -1 ? undefined : lastTaken).find((row) => isSameRefusal(row, entry));
}

// @req OBS-MCP-002 AC-3 AC-4
export function createExternalApiCallRecord(): ExternalApiCallRecord {
  let newestFirst: ExternalApiCallEntry[] = [];
  return {
    add: (entry) => {
      const repeated = repeatedRow(newestFirst, entry);
      const row = repeated ? { ...entry, count: (repeated.count ?? 1) + 1 } : entry;
      newestFirst = [row, ...newestFirst.filter((one) => one !== repeated)].slice(0, MAX_CALLS);
    },
    list: () => newestFirst,
  };
}
