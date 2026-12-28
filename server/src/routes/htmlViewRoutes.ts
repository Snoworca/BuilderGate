// SEC-MDE-002 (#141), FR-MDE-028 AC-5, AC-6: the HTML viewer's server side.
//
// POST /api/sessions/:id/files/html-view (JWT) checks an .html/.htm file with the file API rules and
// issues a token. GET /api/html-view/<token>/<path> serves that session folder's files without a JWT,
// so the page in the editor's sandboxed iframe can load its stylesheets, scripts, images and fonts
// by relative URL. Every response of that route forces a sandboxed, opaque origin (CSP sandbox
// without allow-same-origin): the page's scripts run but cannot read the application's storage,
// call its API as the user or read the folder's files. The application keeps frame-ancestors 'none'
// everywhere else.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Router, type Request, type RequestHandler, type Response } from 'express';
import type { FileService } from '../services/FileService.js';
import type { InstallationFileGuard } from '../services/installationFiles.js';
import { isBlobTarget, type HtmlViewBlobToken, type HtmlViewResult, type HtmlViewTokenStore } from '../services/HtmlViewTokenStore.js';
import type { OpenedRoomFile } from '../services/messenger/roomService.js';
import { AppError, ErrorCode } from '../utils/errors.js';

/** @req SEC-BGSTAB-007 AC-7: no allow-popups: the address of a new window is one more way out for what a page holds. */
export const HTML_VIEW_SANDBOX = 'sandbox allow-scripts allow-forms allow-modals';
/**
 * @req SEC-BGSTAB-007 AC-7: inline code, data and the files of this route work; no other address is
 * reached. connect-src 'none': no fetch, not even of the page's own folder. img-src, font-src,
 * media-src and frame-src fall back to default-src.
 */
export const HTML_VIEW_CSP = `${HTML_VIEW_SANDBOX}; frame-ancestors 'self'; default-src 'self' data: blob:; connect-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; style-src 'self' 'unsafe-inline' data: blob:; form-action 'self'`;

/** @req FR-MSG-039 AC-3: the one path a blob-source token answers. */
export const HTML_VIEW_BLOB_PATH = 'decision.html';
/** @req FR-MSG-039 AC-3: a room's decision export runs its inline form script and reaches no network address and no form target. It reads no file, so its links may open a window. */
export const HTML_VIEW_BLOB_CSP = `${HTML_VIEW_SANDBOX} allow-popups; frame-ancestors 'self'; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; form-action 'none'`;

/** @req FR-MSG-039 AC-3: the room files a blob-source token reads (RoomService.openRoomFile). */
export interface HtmlViewBlobSource {
  openRoomFile(roomId: string, fileId: string): Promise<Record<string, unknown>>;
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);

/** AC-6: the largest draft one PUT may carry. */
export const HTML_VIEW_DRAFT_LIMIT = 10 * 1024 * 1024;
const DRAFT_TYPES: ReadonlySet<string> = new Set(['text/plain', 'application/octet-stream', 'text/html']);

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * AC-7: a hidden segment ('.env', '.git', '.npmrc') is refused unless it is the segment at the same
 * place in the page file's own folder path, reached through the same folders. A page saved under
 * .buildergate/mcp-docs/ can load its siblings; no page can reach .git or .env beside it.
 */
function hasForeignHiddenSegment(requested: string, page: string): boolean {
  const fold = (s: string): string => (CASE_INSENSITIVE_FS ? s.toLowerCase() : s);
  const normalized = path.posix.normalize(requested.split('/').filter((s) => s !== '').join('/'));
  if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false; // the resolver refuses these
  if (fold(normalized) === fold(page)) return false;
  const segments = normalized.split('/');
  const pageFolder = page.split('/').slice(0, -1);
  return segments.some((segment, i) => {
    if (!segment.startsWith('.')) return false;
    if (i >= pageFolder.length) return true;
    for (let j = 0; j <= i; j += 1) if (fold(segments[j]) !== fold(pageFolder[j])) return true;
    return false;
  });
}

/** The path below the root a request really named. A pnpm package is a link into node_modules/.pnpm, which stays loadable. */
function realRequestOf(root: string, realPath: string): string {
  return toPosix(path.relative(root, realPath)).replace(/(^|\/)node_modules\/\.pnpm(?=\/)/g, '$1node_modules/pnpm');
}

/** The requested path names the token's page (case-folded where the file system folds). */
function samePagePath(requested: string, page: string): boolean {
  const norm = (p: string): string => {
    const joined = path.posix.normalize(p.split('/').filter((s) => s !== '').join('/'));
    return CASE_INSENSITIVE_FS ? joined.toLowerCase() : joined;
  };
  return norm(requested) === norm(page);
}

// FR-MDE-028 AC-6: what a page commonly loads, typed so the browser uses it (nosniff is on).
const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

export function htmlViewContentType(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * What the opaque origin loads only with a CORS grant, by Sec-Fetch-Dest: module scripts, fonts, and
 * scripts and stylesheets marked crossorigin. Nothing else gets the grant, because it is also what
 * lets a script read a file, and a page can carry out what it reads by ways no policy covers (a
 * prerendered link, the address it moves to, WebRTC). The type is checked too: a browser may ask for
 * a JSON module as a script. What stays readable is what a .js or .css file shows once it is loaded
 * (its exports, globals, function text and rules), and the size of an image.
 * @req SEC-BGSTAB-007 AC-7
 */
const CORS_GRANTS: ReadonlyMap<string, RegExp> = new Map([['script', /^text\/javascript/], ['style', /^text\/css/], ['font', /^font\//]]);

function needsCorsGrant(req: Request, contentType: string): boolean {
  return CORS_GRANTS.get(String(req.headers['sec-fetch-dest']))?.test(contentType) ?? false;
}

/** Each segment URL-encoded, '/' kept. */
function encodePath(relative: string): string {
  return relative.split('/').filter((s) => s !== '').map(encodeURIComponent).join('/');
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

function sendError(res: Response, err: unknown): void {
  if (err instanceof AppError) {
    res.status(err.statusCode).json(err.toJSON());
    return;
  }
  console.error('[HtmlViewRoutes] Unexpected error:', err instanceof Error ? err.name : typeof err);
  res.status(500).json(new AppError(ErrorCode.INTERNAL_ERROR).toJSON());
}

/** The login's user id the auth middleware put on the request, or '' without one. */
export function userOf(req: Request): string {
  return (req as Request & { user?: { sub?: string } }).user?.sub ?? '';
}

/** AC-3: set on every response of the view route, before anything else answers. */
const isolationHeaders: RequestHandler = (_req, res, next) => {
  res.removeHeader('X-Frame-Options');
  res.set({
    'Content-Security-Policy': HTML_VIEW_CSP,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    // The sandboxed page has an opaque origin, so its resource loads are cross-origin.
    // The token in the path is the only credential; no cookie or header is honoured here.
    'Cross-Origin-Resource-Policy': 'cross-origin',
  });
  next();
};

export interface HtmlViewRoutes {
  /** Mount under /api/sessions behind the JWT. */
  sessionRouter: Router;
  /** Mount under /api/html-view without the JWT; its DELETE uses options.auth. */
  viewRouter: Router;
}

/** @req FR-MSG-039 AC-3: the token's one document from the room's files; any other path, or a file that is gone, is a 404. */
async function sendBlob(req: Request, res: Response, target: HtmlViewBlobToken, relative: string, blobs: HtmlViewBlobSource | undefined): Promise<void> {
  const opened = relative === HTML_VIEW_BLOB_PATH && blobs ? await blobs.openRoomFile(target.roomId, target.id) : null;
  if (opened?.ok !== true) {
    sendError(res, new AppError(ErrorCode.PATH_NOT_FOUND));
    return;
  }
  const blob = opened as unknown as OpenedRoomFile;
  res.status(200);
  res.set({ 'Content-Security-Policy': HTML_VIEW_BLOB_CSP, 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(blob.size) });
  try {
    if (req.method === 'HEAD') res.end();
    else await pipeline(blob.read(), res);
  } finally {
    blob.release();
  }
}

export function createHtmlViewRoutes(fileService: FileService, store: HtmlViewTokenStore, options: { auth: RequestHandler; isInstallationFile: InstallationFileGuard; blobs?: HtmlViewBlobSource }): HtmlViewRoutes {
  const sessionRouter = Router();

  // POST /api/sessions/:id/files/html-view  { path }
  sessionRouter.post('/:id/files/html-view', async (req: Request<{ id: string }>, res: Response) => {
    const { clears } = store;
    try {
      const filePath = typeof (req.body as { path?: unknown } | undefined)?.path === 'string' ? (req.body as { path: string }).path : '';
      if (!filePath) throw new AppError(ErrorCode.INVALID_INPUT, 'path is required');
      // SEC-FOP-002 AC-7: a file in another worktree of the repository is scoped to that worktree.
      // SEC-FOP-003 AC-6: a file outside the session folder and every worktree, to its own folder.
      const file = await fileService.resolveHtmlViewSource(req.params.id, filePath);
      if (await options.isInstallationFile(file.path)) throw new AppError(ErrorCode.PATH_BLOCKED);
      if (!HTML_EXTENSIONS.has(path.extname(file.name).toLowerCase())) throw new AppError(ErrorCode.INVALID_INPUT, 'not an .html or .htm file');
      const root = file.root;
      const relative = toPosix(path.relative(root, file.path));
      if (relative === '' || relative.startsWith('../') || path.isAbsolute(relative)) throw new AppError(ErrorCode.PATH_TRAVERSAL);
      if (store.clears !== clears) throw new AppError(ErrorCode.INVALID_TOKEN); // @req SEC-BGSTAB-008 AC-7: the login ended meanwhile
      const token = store.issue({ sessionId: req.params.id, userId: userOf(req), root, filePath: relative });
      const folder = path.posix.dirname(relative);
      res.set('Cache-Control', 'no-store');
      res.json({
        token,
        url: `/api/html-view/${token}/${encodePath(relative)}`,
        baseUrl: folder === '.' ? `/api/html-view/${token}/` : `/api/html-view/${token}/${encodePath(folder)}/`,
        ...(file.outside ? { outside: true } : {}),
      });
    } catch (err) {
      sendError(res, err);
    }
  });

  // GET /api/sessions/:id/files/html-view/:token/resources
  sessionRouter.get('/:id/files/html-view/:token/resources', (req: Request<{ id: string; token: string }>, res: Response) => {
    if (store.peek(req.params.token, req.params.id, userOf(req)) === null) {
      sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ entries: store.requests(req.params.token) });
  });

  // PUT /api/sessions/:id/files/html-view/:token/draft  (text/plain or application/octet-stream, UTF-8)
  // AC-6: the editor's unsaved text, served in place of the file so it renders under this route's
  // sandbox CSP rather than inheriting the application's (an iframe srcdoc would).
  sessionRouter.put('/:id/files/html-view/:token/draft', async (req: Request<{ id: string; token: string }>, res: Response) => {
    const refuse = (err: AppError): void => {
      if (!req.complete) {
        // The rest of the body is not wanted: drop it and close once the answer is out.
        res.set('Connection', 'close');
        req.resume();
      }
      sendError(res, err);
    };
    if (store.peek(req.params.token, req.params.id, userOf(req)) === null) {
      refuse(new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
      return;
    }
    const type = (req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (!DRAFT_TYPES.has(type)) {
      refuse(new AppError(ErrorCode.UNSUPPORTED_MEDIA_TYPE, 'send the draft as text/plain or application/octet-stream'));
      return;
    }
    const declared = Number(req.headers['content-length'] ?? NaN);
    if (Number.isFinite(declared) && declared > HTML_VIEW_DRAFT_LIMIT) {
      refuse(new AppError(ErrorCode.FILE_TOO_LARGE));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    try {
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > HTML_VIEW_DRAFT_LIMIT) {
          tooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
    } catch {
      return; // the client went away
    }
    if (tooLarge) {
      refuse(new AppError(ErrorCode.FILE_TOO_LARGE));
      return;
    }
    const body = Buffer.concat(chunks);
    try {
      new TextDecoder('utf-8', { fatal: true }).decode(body);
    } catch {
      sendError(res, new AppError(ErrorCode.INVALID_INPUT, 'the draft is not UTF-8 text'));
      return;
    }
    const n = store.setDraft(req.params.token, req.params.id, userOf(req), body);
    if (n === null) {
      sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
      return;
    }
    res.set('Cache-Control', 'no-store');
    res.json({ draft: n });
  });

  const viewRouter = Router();

  // DELETE /api/html-view/:token (JWT)
  viewRouter.delete('/:token', options.auth, (req: Request<{ token: string }>, res: Response) => {
    if (!store.revoke(req.params.token, userOf(req))) {
      sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
      return;
    }
    res.status(204).end();
  });

  // GET /api/html-view/<token>/<path>
  viewRouter.get(/^\/([^/]+)(?:\/(.*))?$/, isolationHeaders, async (req: Request, res: Response) => {
    const match = /^\/([^/]+)(?:\/(.*))?$/.exec(req.path);
    const token = match?.[1] ?? '';
    const target = store.use(token);
    if (target === null) {
      sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
      return;
    }
    let relative: string;
    try {
      relative = (match?.[2] ?? '').split('/').map((s) => decodeURIComponent(s)).join('/');
    } catch {
      store.record(token, match?.[2] ?? '', 'blocked');
      sendError(res, new AppError(ErrorCode.PATH_TRAVERSAL));
      return;
    }
    if (isBlobTarget(target)) {
      try {
        await sendBlob(req, res, target, relative, options.blobs);
      } catch (err) {
        if (res.headersSent) res.destroy();
        else sendError(res, err);
      }
      return;
    }
    const logged = relative.replace(/\\/g, '/');
    const outcome = (result: HtmlViewResult): void => store.record(token, logged, result);

    if (hasForeignHiddenSegment(logged, target.filePath)) {
      outcome('blocked');
      sendError(res, new AppError(ErrorCode.PATH_BLOCKED, 'Hidden files are not served'));
      return;
    }

    // AC-6: the page path with ?draft serves the latest draft; any other path stays a file.
    const draft = req.query.draft !== undefined && samePagePath(logged, target.filePath) ? store.draft(token) : null;
    if (draft !== null) {
      outcome('loaded');
      res.status(200);
      res.set({ 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': String(draft.body.length) });
      res.end(req.method === 'HEAD' ? undefined : draft.body);
      return;
    }
    let file: { path: string; size: number };
    try {
      file = await fileService.resolveHtmlViewFile(target.sessionId, target.root, relative);
      // @req SEC-BGSTAB-007 AC-6: both rules on the file the path really leads to, past links and short names.
      if (hasForeignHiddenSegment(realRequestOf(target.root, file.path), target.filePath) || await options.isInstallationFile(file.path)) {
        throw new AppError(ErrorCode.PATH_BLOCKED);
      }
    } catch (err) {
      if (err instanceof AppError && err.code === ErrorCode.SESSION_NOT_FOUND) {
        sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
        return;
      }
      outcome(err instanceof AppError && err.code === ErrorCode.PATH_NOT_FOUND ? 'not-found' : 'blocked');
      sendError(res, err);
      return;
    }
    outcome('loaded');
    res.status(200);
    const contentType = htmlViewContentType(file.path);
    res.set({ 'Content-Type': contentType, 'Content-Length': String(file.size) });
    if (needsCorsGrant(req, contentType)) res.set('Access-Control-Allow-Origin', '*');
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(file.path);
    stream.on('error', (err) => {
      console.error('[HtmlViewRoutes] Read failed:', err.message);
      res.destroy(err);
    });
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  });

  // Anything else under the route still gets the isolation headers and no listing.
  viewRouter.use(isolationHeaders, (_req, res) => {
    sendError(res, new AppError(ErrorCode.HTML_VIEW_TOKEN_INVALID));
  });

  return { sessionRouter, viewRouter };
}
