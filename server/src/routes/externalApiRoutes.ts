// SEC-MCP-005, IR-MCP-007, IR-MCP-008: the session API for programs outside BuilderGate.
import { Router, type ErrorRequestHandler, type Request, type Response } from 'express';
import type { ExternalApiCallRecord } from '../services/externalApi/externalApiCallRecord.js';
import type { ExternalApiTokenStore, ExternalApiTokenView } from '../services/externalApi/externalApiTokenStore.js';
import type { ExternalCall, ExternalCallAnswer, ExternalCallKind, ExternalSessionApi } from '../services/externalApi/externalSessionApi.js';
import { createFixedWindowRateLimiter } from '../services/fixedWindowRateLimiter.js';
import { normalizeBootstrapIpEntry } from '../utils/bootstrapAccessPolicy.js';

export interface ExternalApiRoutesDeps {
  store: () => ExternalApiTokenStore;
  api: ExternalSessionApi;
  calls: ExternalApiCallRecord;
  now?: () => number;
}

export interface ExternalApiRoutes {
  router: Router;
  /** For a body the shared parser refused. Mount it on the same path, before the server's own error handler. */
  onError: ErrorRequestHandler;
}

const TOKEN_REFUSALS = {
  invalid: ['TOKEN_INVALID', 'Send a valid external API token in the Authorization: Bearer header'],
  expired: ['TOKEN_EXPIRED', 'This external API token has expired'],
  revoked: ['TOKEN_REVOKED', 'This external API token was revoked'],
} as const;

/** @req SEC-MCP-005 AC-4 AC-5 AC-7 AC-8, OBS-MCP-002 AC-1 */
export function createExternalApiRoutes(deps: ExternalApiRoutesDeps): ExternalApiRoutes {
  const now = deps.now ?? Date.now;
  const limiter = createFixedWindowRateLimiter({ windowMs: 60_000, now });

  /** The token of an allowed call, or the refusal. A refused token the store knows is returned too, for the record. */
  function admit(req: Request, res: Response): { token?: ExternalApiTokenView; refusal?: ExternalCallAnswer } {
    const store = deps.store();
    if (!store.available) return { refusal: refusal(503, 'EXTERNAL_API_UNAVAILABLE', 'The external API token store is unavailable') };
    const found = store.authenticate(bearerOf(req));
    if (found.status !== 'ok') {
      const [code, message] = TOKEN_REFUSALS[found.status];
      return { token: found.status === 'invalid' ? undefined : found.token, refusal: refusal(401, code, message) };
    }
    void store.touch(found.token.id);
    const waitSeconds = limiter.take(found.token.id, found.token.ratePerMinute);
    if (waitSeconds === 0) return { token: found.token };
    res.setHeader('Retry-After', String(waitSeconds));
    return { token: found.token, refusal: refusal(429, 'RATE_LIMITED', `This token may make ${found.token.ratePerMinute} calls a minute`) };
  }

  /** Admits the call, runs it and records it. kind is undefined for a path that is not a call. */
  async function serve(req: Request, res: Response, kind: ExternalCallKind | undefined, run: (token: ExternalApiTokenView) => ExternalCallAnswer | Promise<ExternalCallAnswer>): Promise<void> {
    const at = new Date(now()).toISOString();
    const { token, refusal: refused } = admit(req, res);
    const answer = refused ?? await runSafely(() => run(token!));
    if (token && kind) {
      const { code = 'OK' } = (answer.body.error ?? {}) as { code?: string };
      deps.calls.add({ at, tokenId: token.id, tokenName: token.name, kind, status: answer.status, code, sourceIp: ipOf(req), ...answer.trace });
    }
    res.setHeader('Cache-Control', 'no-store');
    res.status(answer.status).json(answer.body);
  }

  const handle = (toCall: (req: Request) => ExternalCall) => (req: Request, res: Response): Promise<void> => {
    const call = toCall(req);
    return serve(req, res, call.kind, (token) => deps.api.call(token, call, ipOf(req)));
  };

  const router = Router();
  router.post('/sessions/input', handle((req) => ({ kind: 'input', body: req.body })));
  router.get('/sessions', handle(() => ({ kind: 'list' })));
  router.get('/sessions/:session', handle((req) => ({ kind: 'status', session: String(req.params.session) })));
  router.get('/sessions/:session/output', handle((req) => ({ kind: 'output', session: String(req.params.session), lines: req.query.lines })));
  router.post('/sessions/:session/control', handle((req) => ({ kind: 'control', session: String(req.params.session), body: req.body })));
  router.use((req, res) => serve(req, res, undefined, () => refusal(404, 'NOT_FOUND', 'The external API has no such call')));

  // @req IR-MCP-007 AC-8
  const onBadUrl: ErrorRequestHandler = (error, req, res, next) => (
    error instanceof URIError ? serve(req, res, kindOfSessionUrl(req), () => refusal(400, 'VALIDATION_ERROR', 'The URL cannot be decoded')) : next(error));
  router.use(onBadUrl);

  const onError: ErrorRequestHandler = (error, req, res, _next) => serve(req, res, req.path.endsWith('/control') ? 'control' : 'input', () => (
    (error as { type?: string }).type === 'entity.too.large'
      ? refusal(413, 'PROMPT_TOO_LARGE', 'The request body is too large')
      : refusal(400, 'VALIDATION_ERROR', 'The request body must be valid JSON')));
  return { router, onError };
}

/** Only the Authorization header counts: a token in a URL ends up in logs and histories. */
function bearerOf(req: Request): string {
  return /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? '';
}

/** An IPv4 caller of a dual-stack listener is named by its IPv4 address. */
function ipOf(req: Request): string {
  return normalizeBootstrapIpEntry(req.ip ?? req.socket.remoteAddress ?? '');
}

function kindOfSessionUrl({ method, path }: Request): ExternalCallKind {
  if (method === 'POST') return 'control';
  return path.endsWith('/output') ? 'output' : 'status';
}

function refusal(status: number, code: string, message: string): ExternalCallAnswer {
  return { status, body: { error: { code, message } }, trace: {} };
}

async function runSafely(run: () => ExternalCallAnswer | Promise<ExternalCallAnswer>): Promise<ExternalCallAnswer> {
  try {
    return await run();
  } catch (error) {
    // The message may quote the prompt, so only the kind of error is logged.
    console.error('[ExternalApi] Call failed:', error instanceof Error ? error.name : typeof error);
    return refusal(500, 'INTERNAL_ERROR', 'Internal server error');
  }
}
