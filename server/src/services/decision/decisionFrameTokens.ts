// SEC-DEC-004 AC-1: the tokens a decision window loads its HTML background frame with. Issued behind the JWT, each names
// one request and whether its scripts may run; the frame route takes them without a JWT, so they cannot be guessed and expire.
import { randomBytes } from 'node:crypto';

// @req SEC-DEC-004 AC-1
export const DECISION_FRAME_TOKEN_TTL_MS = 5 * 60_000;
const DEFAULT_CAPACITY = 512;

export interface DecisionFrameGrant {
  decisionId: string;
  scripts: boolean;
}

export interface DecisionFrameTokensOptions {
  now?: () => number;
  ttlMs?: number;
  capacity?: number;
}

// @req SEC-DEC-004 AC-1
export class DecisionFrameTokens {
  private readonly grants = new Map<string, DecisionFrameGrant & { expiresAt: number }>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly capacity: number;

  constructor(options: DecisionFrameTokensOptions = {}) {
    this.now = options.now ?? Date.now;
    this.ttlMs = options.ttlMs ?? DECISION_FRAME_TOKEN_TTL_MS;
    this.capacity = options.capacity ?? DEFAULT_CAPACITY;
  }

  issue(grant: DecisionFrameGrant): string {
    this.dropExpired();
    while (this.grants.size >= this.capacity) {
      const oldest = this.grants.keys().next();
      if (oldest.done) break;
      this.grants.delete(oldest.value);
    }
    const token = randomBytes(32).toString('base64url');
    this.grants.set(token, { decisionId: grant.decisionId, scripts: grant.scripts, expiresAt: this.now() + this.ttlMs });
    return token;
  }

  /** The grant of a live token issued for this request, or null. */
  use(token: string, decisionId: string): DecisionFrameGrant | null {
    const grant = this.grants.get(token);
    if (grant === undefined) return null;
    if (this.now() >= grant.expiresAt) {
      this.grants.delete(token);
      return null;
    }
    return grant.decisionId === decisionId ? { decisionId: grant.decisionId, scripts: grant.scripts } : null;
  }

  private dropExpired(): void {
    const now = this.now();
    for (const [token, grant] of this.grants) if (now >= grant.expiresAt) this.grants.delete(token);
  }
}
