// IR-SBOARD-001 and IR-SBOARD-002: the session fields, their history and the projects over REST. Mounted behind authMiddleware: what is written here is
// written by the user. The error codes are literals because the browser's code table is checked against this file.
import { Router, type Request, type Response } from 'express';
import type { SessionDesk } from '../services/sessionBoard/sessionDesk.js';
import type { MetaChanges, ProjectChanges, ProjectRefusal } from '../services/sessionBoard/sessionMetaStore.js';

type SessionMetaPort = Pick<SessionDesk, 'browserGet' | 'browserList' | 'history' | 'write' | 'projects' | 'createProject' | 'updateProject' | 'mergeProjects'>;

const META_FIELDS = ['project', 'duty', 'goal', 'progress', 'userMemo'];
const PROJECT_FIELDS = ['name', 'rootPath'];

/** The body when it is an object with at least one field and only the offered ones. */
function bodyOf(req: Request, offered: readonly string[]): Record<string, unknown> | undefined {
  const body: unknown = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return undefined;
  const given = Object.keys(body);
  return given.length > 0 && given.every((name) => offered.includes(name)) ? body as Record<string, unknown> : undefined;
}

// @req FR-SBOARD-015 AC-5
function invalid(res: Response, message: string, field?: string): void {
  res.status(400).json({ error: { code: 'SESSION_META_INVALID', message, field } });
}

function sessionNotFound(res: Response): void {
  res.status(404).json({ error: { code: 'SESSION_META_NOT_FOUND', message: 'No open tab and no stored session has this sessionKey.' } });
}

// @req IR-SBOARD-001 AC-4
function routerOver(port: SessionMetaPort | undefined): Router {
  const router = Router();
  router.use((_req, res, next) => {
    if (port) next();
    else res.status(503).json({ error: { code: 'SESSION_BOARD_UNAVAILABLE', message: 'sessions.db could not be opened on this server.' } });
  });
  return router;
}

// @req IR-SBOARD-001 AC-1 AC-2 AC-4
export function createSessionMetaRoutes(port: SessionMetaPort | undefined): Router {
  const router = routerOver(port);
  if (!port) return router;

  router.get('/', (req: Request, res: Response) => {
    const { includeClosed, workspaceId, projectId } = req.query;
    res.json({
      sessions: port.browserList().filter((meta) => (includeClosed === '1' || meta.closedAt === null)
        && (workspaceId === undefined || meta.workspaceId === workspaceId)
        && (projectId === undefined || String(meta.project?.id) === projectId)),
    });
  });

  router.get('/:sessionKey', (req: Request, res: Response) => {
    const session = port.browserGet(String(req.params.sessionKey));
    if (session) res.json({ session });
    else sessionNotFound(res);
  });

  // @req IR-SBOARD-002 AC-3
  router.get('/:sessionKey/history', (req: Request, res: Response) => {
    const result = port.history(String(req.params.sessionKey), req.query.cursor);
    if (result.ok) res.json({ entries: result.entries, nextCursor: result.nextCursor });
    else if (result.code === 'SESSION_META_NOT_FOUND') sessionNotFound(res);
    else invalid(res, 'cursor is the nextCursor of an earlier answer.');
  });

  // @req IR-SBOARD-002 AC-1 AC-4
  router.patch('/:sessionKey', (req: Request, res: Response) => {
    const sessionKey = String(req.params.sessionKey);
    const changes = bodyOf(req, META_FIELDS);
    if (!changes) return invalid(res, `Send at least one of ${META_FIELDS.join(', ')} and nothing else.`);
    // The store checks each value, so what is no text is refused there.
    const result = port.write(sessionKey, { source: 'user', sessionKey: null }, changes as MetaChanges);
    if (result.ok) res.json({ session: port.browserGet(sessionKey) });
    else if (result.code === 'SESSION_META_NOT_FOUND') sessionNotFound(res);
    else invalid(res, `${result.field} has a wrong type or length.`, result.field);
  });
  return router;
}

// @req IR-SBOARD-001 AC-3 AC-4
export function createProjectRoutes(port: SessionMetaPort | undefined): Router {
  const router = routerOver(port);
  if (!port) return router;

  const refuse = (res: Response, code: ProjectRefusal): void => {
    if (code === 'PROJECT_NAME_TAKEN') res.status(409).json({ error: { code: 'PROJECT_NAME_TAKEN', message: 'Another project has this name.' } });
    else if (code === 'PROJECT_NOT_FOUND') res.status(404).json({ error: { code: 'PROJECT_NOT_FOUND', message: 'No project has this id.' } });
    else invalid(res, 'A project takes a name of 1 to 80 characters and a rootPath that is text or null.');
  };

  router.get('/', (_req: Request, res: Response) => {
    res.json({ projects: port.projects() });
  });

  router.post('/', (req: Request, res: Response) => {
    const result = port.createProject((bodyOf(req, PROJECT_FIELDS) ?? {}) as ProjectChanges);
    if (result.ok) res.status(201).json({ project: result.project });
    else refuse(res, result.code);
  });

  router.patch('/:id', (req: Request, res: Response) => {
    const changes = bodyOf(req, PROJECT_FIELDS);
    if (!changes) return refuse(res, 'INVALID_VALUE');
    const result = port.updateProject(Number(req.params.id), changes as ProjectChanges);
    if (result.ok) res.json({ project: result.project });
    else refuse(res, result.code);
  });

  // @req FR-SBOARD-018 AC-1 AC-4
  router.post('/:id/merge', (req: Request, res: Response) => {
    const result = port.mergeProjects(Number(req.params.id), bodyOf(req, ['intoProjectId'])?.intoProjectId);
    if (result.ok) res.json({ project: result.project, movedSessions: result.movedSessions.length });
    else if (result.code === 'PROJECT_NOT_FOUND') refuse(res, result.code);
    else invalid(res, 'intoProjectId is the id of another project.');
  });
  return router;
}
