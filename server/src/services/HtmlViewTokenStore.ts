// SEC-MDE-002 AC-4, AC-5 (#141): HTML view tokens. The page in the sandboxed frame loads its own
// resources by relative URL and carries no Authorization header, so the token in the URL stands for
// one session folder of one user. Unlike a download token it is spent many times: it lives until
// 30 minutes after its last use, at most 12 hours, or until the tab that opened it revokes it. The
// page knows the token too, so only the client it was issued to may use it. Each token keeps the
// last 500 requests made through it for the resource panel.
import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { isLoopbackIp, normalizeBootstrapIpEntry } from '../utils/bootstrapAccessPolicy.js';
import { whyRequestIsRemote } from '../utils/localLoginPolicy.js';
import { LinkTokenStore } from './LinkTokenStore.js';

export type HtmlViewResult = 'loaded' | 'not-found' | 'blocked';

export interface HtmlViewRequestRecord {
  /** The requested path relative to the session folder, '/' separated. */
  path: string;
  result: HtmlViewResult;
  /** ISO time. */
  at: string;
}

export interface HtmlViewToken {
  sessionId: string;
  userId: string;
  /** The session folder's real path when the token was issued; every request resolves under it. */
  root: string;
  /** The HTML file the token was issued for, relative to root, '/' separated (AC-6: the draft's path). */
  filePath: string;
}

/** @req FR-MSG-039 AC-2: a token for one file of a room, a decision export served alone; it has no session folder. */
export interface HtmlViewBlobToken {
  kind: 'blob';
  userId: string;
  roomId: string;
  /** The room file id (64 hex). */
  id: string;
}

/** What a token stands for: a session file with its folder, or one room file. */
export type HtmlViewTarget = HtmlViewToken | HtmlViewBlobToken;

/** @req FR-MSG-039 AC-2 */
export function isBlobTarget(target: HtmlViewTarget): target is HtmlViewBlobToken {
  return 'kind' in target && target.kind === 'blob';
}

/** AC-6: the latest unsaved text of the token's page. */
export interface HtmlViewDraft {
  n: number;
  body: Buffer;
}

/** A request, as far as it tells which client sent it. */
export type HtmlViewClientRequest = Pick<IncomingMessage, 'socket' | 'headers'>;

interface Entry {
  target: HtmlViewTarget;
  /** clientOf() of the request it was issued to. */
  client: string;
  issuedAt: number;
  lastUsedAt: number;
  requests: HtmlViewRequestRecord[];
  draft: HtmlViewDraft | null;
  draftCount: number;
}

export const HTML_VIEW_IDLE_MS = 30 * 60_000;
/** @req SEC-BGSTAB-007 AC-8: a page that keeps loading itself does not keep its token for good. */
export const HTML_VIEW_MAX_MS = 12 * 60 * 60_000;
export const HTML_VIEW_REQUEST_LOG_LIMIT = 500;
/** AC-6: all tokens' drafts together; past it the least recently used tokens lose their drafts. */
export const HTML_VIEW_DRAFT_BUDGET_BYTES = 64 * 1024 * 1024;

/**
 * The device a proxy says it answers, without the port, which changes by connection. Every hop counts:
 * most proxies add the sender's address to what the sender wrote. Cloudflare replaces its own header, but
 * another proxy passes it on as the sender wrote it, so which header said it counts as well.
 */
function forwardedClient({ headers }: HtmlViewClientRequest): string {
  const name = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip'].find((header) => headers[header] !== undefined) ?? '';
  const said = headers[name] ?? '';
  const withoutPort = (hop: string) => hop.trim().replace(/^(\d+(?:\.\d+){3}):\d+$/, '$1').replace(/^\[(.+)\](?::\d+)?$/, '$1');
  return `${name} ${[said].flat().join(',').split(',').map(withoutPort).join(',')}`;
}

/**
 * Which client a request comes from. A browser on this computer is one client by either loopback
 * address; the tunnel and a proxy have a loopback address too, so they are told apart. The forwarded
 * address is what the sender claims: it only narrows, and the connection's own address counts as well.
 * @req SEC-BGSTAB-007 AC-8
 */
function clientOf(request: HtmlViewClientRequest, viaTunnel: boolean): string {
  // The sandboxed page asks for its fonts and module scripts with `Origin: null`; that is no other device.
  const { origin: _origin, ...headers } = request.headers;
  const { remoteAddress } = request.socket;
  const remote = whyRequestIsRemote({ remoteAddress, headers, viaTunnel });
  if (remote === null) return 'local';
  const address = isLoopbackIp(remoteAddress) ? 'loopback' : normalizeBootstrapIpEntry(remoteAddress ?? '').toLowerCase();
  return [remote, address, forwardedClient(request)].join(' ');
}

export class HtmlViewTokenStore extends LinkTokenStore<[target: HtmlViewTarget, request: HtmlViewClientRequest], Entry> {
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly capacity: number;
  private readonly draftBudgetBytes: number;
  private readonly viaTunnel: (request: HtmlViewClientRequest) => boolean;

  /** viaTunnel: whether a request came through the built-in tunnel (utils/tunnelEntrance.ts). */
  constructor(options: { now?: () => number; idleMs?: number; capacity?: number; draftBudgetBytes?: number; viaTunnel?: (request: HtmlViewClientRequest) => boolean } = {}) {
    super();
    this.now = options.now ?? Date.now;
    this.idleMs = options.idleMs ?? HTML_VIEW_IDLE_MS;
    this.capacity = options.capacity ?? 256;
    this.draftBudgetBytes = options.draftBudgetBytes ?? HTML_VIEW_DRAFT_BUDGET_BYTES;
    this.viaTunnel = options.viaTunnel ?? (() => false);
  }

  /** A token only the client of `request` may use. */
  issue(target: HtmlViewTarget, request: HtmlViewClientRequest): string {
    this.sweep();
    // Bounded: the least recently used token goes first.
    while (this.entries.size >= this.capacity) {
      let oldest: string | null = null;
      let oldestAt = Infinity;
      for (const [token, entry] of this.entries) {
        if (entry.lastUsedAt < oldestAt) {
          oldest = token;
          oldestAt = entry.lastUsedAt;
        }
      }
      if (oldest === null) break;
      this.entries.delete(oldest);
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.now();
    this.entries.set(token, { target: { ...target }, client: clientOf(request, this.viaTunnel(request)), issuedAt: now, lastUsedAt: now, requests: [], draft: null, draftCount: 0 });
    return token;
  }

  /** The token's target, its idle clock restarted; null when unknown, expired or another client's. */
  use(token: string, request: HtmlViewClientRequest): HtmlViewTarget | null {
    const entry = this.live(token);
    if (entry === null || !this.isOwnClient(entry, request)) return null;
    entry.lastUsedAt = this.now();
    return { ...entry.target };
  }

  /** A session token's target without counting as a use, only for its own session, user and client; a blob token is never one. */
  peek(token: string, sessionId: string | null, userId: string, request: HtmlViewClientRequest): HtmlViewToken | null {
    const entry = this.live(token);
    return entry !== null && this.isOwnClient(entry, request) ? this.sessionTarget(token, sessionId, userId) : null;
  }

  private isOwnClient(entry: Entry, request: HtmlViewClientRequest): boolean {
    return entry.client === clientOf(request, this.viaTunnel(request));
  }

  private sessionTarget(token: string, sessionId: string | null, userId: string): HtmlViewToken | null {
    const target = this.live(token)?.target;
    if (target === undefined || isBlobTarget(target) || target.userId !== userId || (sessionId !== null && target.sessionId !== sessionId)) return null;
    return { ...target };
  }

  /** AC-6: replaces the token's draft and answers its number; null when the token is not this user's in this session. */
  setDraft(token: string, sessionId: string, userId: string, body: Buffer): number | null {
    if (this.sessionTarget(token, sessionId, userId) === null) return null;
    const entry = this.entries.get(token)!;
    entry.draftCount += 1;
    entry.draft = { n: entry.draftCount, body };
    entry.lastUsedAt = this.now();
    this.trimDrafts(token);
    return entry.draftCount;
  }

  /**
   * Drops the drafts of the least recently used tokens until the total fits the budget. The draft
   * just stored stays even when it alone is over: it is the one the user is looking at. A token
   * without its draft serves the saved file for ?draft.
   */
  private trimDrafts(keep: string): void {
    let total = 0;
    for (const entry of this.entries.values()) total += entry.draft?.body.length ?? 0;
    if (total <= this.draftBudgetBytes) return;
    const candidates = [...this.entries.entries()]
      .filter(([token, entry]) => token !== keep && entry.draft !== null)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    for (const [, entry] of candidates) {
      if (total <= this.draftBudgetBytes) break;
      total -= entry.draft!.body.length;
      entry.draft = null;
    }
  }

  /** The token's latest draft (gone with the token), or null. */
  draft(token: string): HtmlViewDraft | null {
    return this.live(token)?.draft ?? null;
  }

  /** Revokes the token when it belongs to userId. */
  revoke(token: string, userId: string): boolean {
    const entry = this.live(token);
    if (entry === null || entry.target.userId !== userId) return false;
    this.entries.delete(token);
    return true;
  }

  record(token: string, path: string, result: HtmlViewResult): void {
    const entry = this.entries.get(token);
    if (entry === undefined) return;
    entry.requests.push({ path, result, at: new Date(this.now()).toISOString() });
    if (entry.requests.length > HTML_VIEW_REQUEST_LOG_LIMIT) entry.requests.splice(0, entry.requests.length - HTML_VIEW_REQUEST_LOG_LIMIT);
  }

  requests(token: string): HtmlViewRequestRecord[] {
    return (this.entries.get(token)?.requests ?? []).map((r) => ({ ...r }));
  }

  private live(token: string): Entry | null {
    const entry = this.entries.get(token);
    if (entry === undefined) return null;
    if (this.isOver(entry)) {
      this.entries.delete(token);
      return null;
    }
    return entry;
  }

  private isOver(entry: Entry): boolean {
    const now = this.now();
    return now - entry.lastUsedAt > this.idleMs || now - entry.issuedAt > HTML_VIEW_MAX_MS;
  }

  private sweep(): void {
    for (const [token, entry] of this.entries) {
      if (this.isOver(entry)) this.entries.delete(token);
    }
  }
}
