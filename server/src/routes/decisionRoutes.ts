// FR-DEC-001 AC-1: the decision window's REST surface. Every rule stays in DecisionService; a route only
// reads the request and answers the service's outcome.
import { Router, type Request, type Response } from 'express';
import { DECISION_STORE_UNAVAILABLE } from '../services/decision/decisionDatabase.js';
import type { DecisionFrameTokens } from '../services/decision/decisionFrameTokens.js';
import { buildDecisionHtmlDocument, decisionBackgroundHtml, decisionHtmlFramePolicy, decisionHtmlHasScripts } from '../services/decision/decisionHtmlFrame.js';
import {
  DECISION_IMPORT_BY_USER,
  type DecisionBatchOutcome, type DecisionDeliveryOutcome, type DecisionDraftInput, type DecisionExplanationsOutcome, type DecisionFailure, type DecisionOutcome, type DecisionService,
} from '../services/decision/DecisionService.js';

const FAILURE_STATUS = {
  DECISION_NOT_FOUND: 404,
  DECISION_INVALID: 400,
  DECISION_ANSWER_INVALID: 400,
  DECISION_NOTE_TOO_LONG: 400,
  DECISION_TEXT_TOO_LONG: 400,
  DECISION_STATE_CONFLICT: 409,
  DECISION_TARGET_GONE: 409,
  DECISION_DOCUMENT_UNAVAILABLE: 500,
  DECISION_QUESTION_TOO_LONG: 400,
  DECISION_QUESTION_WAITING: 409,
  DECISION_RESULT_UNREADABLE: 400,
  DECISION_RESULT_OTHER_REQUEST: 409,
  DECISION_RESULT_STALE: 409,
  DECISION_RESULT_TOO_LARGE: 413,
  DECISION_EXPORT_TOO_LARGE: 413,
  DECISION_EXPORT_NO_FOLDER: 409,
  DECISION_BATCH_NOT_FOUND: 404,
  // @req FR-DEC-022 AC-3
  DECISION_NOT_PERMITTED: 403,
} satisfies Record<DecisionFailure['code'], number>;

const failureMessage = (failure: DecisionFailure): string => {
  switch (failure.code) {
    case 'DECISION_NOT_FOUND': return `decision request not found: ${failure.id}`;
    case 'DECISION_INVALID':
    case 'DECISION_ANSWER_INVALID':
    case 'DECISION_NOTE_TOO_LONG':
    case 'DECISION_TEXT_TOO_LONG':
    case 'DECISION_QUESTION_TOO_LONG':
    case 'DECISION_RESULT_UNREADABLE':
    case 'DECISION_RESULT_TOO_LARGE':
    case 'DECISION_EXPORT_NO_FOLDER':
    case 'DECISION_DOCUMENT_UNAVAILABLE': return failure.reason;
    case 'DECISION_RESULT_OTHER_REQUEST': return `the result belongs to decision request ${failure.id}`;
    case 'DECISION_RESULT_STALE': return `the result was written for another version of decision request ${failure.id}`;
    case 'DECISION_EXPORT_TOO_LARGE': return `the exported file of decision request ${failure.id} would be ${failure.bytes} bytes, above the limit`;
    case 'DECISION_QUESTION_WAITING': return `item ${failure.itemNo} of decision request ${failure.id} already has a question waiting for its answer`;
    case 'DECISION_STATE_CONFLICT': return `decision request ${failure.decision.id} is ${failure.decision.status}`;
    case 'DECISION_TARGET_GONE': return `the target session of decision request ${failure.id} is closed`;
    case 'DECISION_BATCH_NOT_FOUND': return `no Send all batch has the id ${failure.id}`;
    case 'DECISION_NOT_PERMITTED': return `only the session that asked for decision request ${failure.id} or received its result may mark it applied`;
  }
};

// @req IR-DEC-006 AC-8
/** The HTTP status of every failure the decision service answers. */
export const DECISION_FAILURE_STATUS: Readonly<Record<DecisionFailure['code'], number>> = FAILURE_STATUS;

// @req IR-DEC-001 AC-2
/** Every error code a decision route answers; each has an apiError.<CODE> key in both catalogs. */
export const DECISION_ROUTE_ERROR_CODES: readonly string[] = [...Object.keys(FAILURE_STATUS), DECISION_STORE_UNAVAILABLE, 'DECISION_DELIVERY_FAILED'];

// @req FR-DEC-013 AC-2
/** The draft fields of a draft or submit request body, with the client's UI language for the result text; expectedRevision makes a submit Decide again. */
// @req FR-DEC-023 AC-14
const draftOf = (req: Request): DecisionDraftInput => ({
  answers: req.body?.answers, overallNote: req.body?.overallNote, uiLang: req.body?.uiLang, pressEnter: req.body?.pressEnter,
  expectedRevision: req.body?.expectedRevision, requestVersion: req.body?.requestVersion,
});

// @req FR-DEC-001 AC-1 AC-10
/** A refused change also carries the current state, so the screen can show it. */
function answer(res: Response, outcome: DecisionOutcome): void {
  if (outcome.ok) {
    res.json({ decision: outcome.decision });
    return;
  }
  res.status(FAILURE_STATUS[outcome.code]).json({
    error: { code: outcome.code, message: failureMessage(outcome) },
    ...(outcome.code === 'DECISION_STATE_CONFLICT' ? { decision: outcome.decision } : {}),
  });
}

// @req FR-DEC-006 AC-3 AC-4 AC-5 AC-9
/** The decision with its delivery as the window shows it. */
function answerDelivery(res: Response, outcome: DecisionDeliveryOutcome): void {
  if (outcome.ok) res.json({ decision: outcome.decision, delivery: outcome.delivery });
  else answer(res, outcome);
}

// @req IR-DEC-008 AC-3 AC-6 AC-7
/** A Send all batch with its progress. */
function answerBatch(res: Response, outcome: DecisionBatchOutcome): void {
  if (outcome.ok) res.json({ batch: outcome.batch });
  else answer(res, outcome);
}

// @req FR-DEC-012 AC-2 AC-7 AC-8 AC-10
/** The explanation questions of the request as the window shows them. */
function answerExplanations(res: Response, outcome: DecisionExplanationsOutcome): void {
  if (outcome.ok) res.json({ explanations: outcome.explanations });
  else answer(res, outcome);
}

// @req IR-DEC-006 AC-2
/** A file name as the value of filename* (RFC 5987): UTF-8, every byte outside attr-char percent-encoded. */
const rfc5987 = (name: string): string => encodeURIComponent(name).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());

type DecisionHandler = (decisions: DecisionService, req: Request, res: Response) => void;

/** service() is undefined while decisions.db could not be opened; the handler then answers 503. */
const withService = (service: () => DecisionService | undefined) => (handle: DecisionHandler) => (req: Request, res: Response) => {
  const decisions = service();
  if (!decisions) {
    res.status(503).json({ error: { code: 'DECISION_STORE_UNAVAILABLE' satisfies typeof DECISION_STORE_UNAVAILABLE, message: 'The decision store could not be opened on this server.' } });
    return;
  }
  handle(decisions, req, res);
};

// @req SEC-DEC-004 AC-1 AC-4
/** Set on a frame answer only: the frame keeps an opaque origin even opened on its own, and only this origin may frame it. */
const FRAME_SANDBOX = 'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox';

// @req SEC-DEC-004 AC-1 AC-2 AC-3 AC-4
// @req FR-DEC-003 AC-23
/**
 * GET /:id/:token without a JWT: the document of the request's HTML background, built by the one builder, for a live
 * token issued for that request. The answer carries its own CSP; anything refused keeps the app headers.
 */
export function createDecisionFrameRoutes(service: () => DecisionService | undefined, frames: DecisionFrameTokens): Router {
  const router = Router();
  router.get('/:id/:token', withService(service)((decisions, req, res) => {
    const grant = frames.use(req.params.token, req.params.id);
    const found = grant === null ? null : decisions.get(req.params.id);
    const html = found?.ok ? decisionBackgroundHtml(found.decision.request) : null;
    if (grant === null || html === null) {
      res.status(404).json({ error: { code: 'DECISION_NOT_FOUND', message: 'decision frame not found' } });
      return;
    }
    res.status(200).set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': decisionHtmlFramePolicy(grant.scripts) + "; frame-ancestors 'self'; " + FRAME_SANDBOX,
      'X-Frame-Options': 'SAMEORIGIN',
      'Cache-Control': 'no-store',
    }).end(buildDecisionHtmlDocument(html, { scripts: grant.scripts }));
  }));
  return router;
}

// @req FR-DEC-001 AC-1 AC-9
/** service() is undefined while decisions.db could not be opened; every route then answers 503. */
export function createDecisionRoutes(service: () => DecisionService | undefined, frames: DecisionFrameTokens): Router {
  const router = Router();
  const using = withService(service);

  // @req IR-DEC-008 AC-2
  // Declared before every /:id route, so delivery is never read as a request id.
  router.get('/delivery/batch/plan', using((decisions, _req, res) => {
    res.json({ plan: decisions.deliveryBatchPlan(), running: decisions.runningDeliveryBatches() });
  }));

  // @req IR-DEC-008 AC-3
  /** Send all: {ids, modes}; answered at once with the batch, which runs on. */
  router.post('/delivery/batch', using((decisions, req, res) => answerBatch(res, decisions.startDeliveryBatch({ ids: req.body?.ids, modes: req.body?.modes }))));

  // @req IR-DEC-008 AC-6
  router.get('/delivery/batch/:batchId', using((decisions, req, res) => answerBatch(res, decisions.deliveryBatch(req.params.batchId))));

  // @req IR-DEC-008 AC-7
  router.post('/delivery/batch/:batchId/stop', using((decisions, req, res) => answerBatch(res, decisions.stopDeliveryBatch(req.params.batchId))));

  router.get('/', using((decisions, req, res) => {
    const listed = decisions.list(req.query.status);
    if (listed.ok) res.json({ decisions: listed.decisions });
    else answer(res, listed);
  }));

  // @req FR-DEC-023 AC-11 AC-15
  router.get('/:id', using((decisions, req, res) => answer(res, decisions.get(req.params.id, { includeVersions: req.query.includeVersions === '1' }))));

  // @req SEC-DEC-004 AC-1 AC-5 AC-7
  // @req FR-DEC-003 AC-23
  /** Fresh frame tokens for one window: the blocked document always, the allowed one only when there are scripts to allow. */
  router.post('/:id/background-frame', using((decisions, req, res) => {
    const found = decisions.get(req.params.id);
    if (!found.ok) {
      answer(res, found);
      return;
    }
    const html = decisionBackgroundHtml(found.decision.request);
    if (html === null) {
      res.json({ frame: null });
      return;
    }
    const scripted = decisionHtmlHasScripts(html);
    const requestId = req.params.id;
    res.json({
      frame: {
        scripted,
        blocked: frames.issue({ requestId, scripts: false }),
        allowed: scripted ? frames.issue({ requestId, scripts: true }) : null,
      },
    });
  }));

  // @req FR-DEC-005 AC-6
  /** previewText is the text delivery would type for these answers, built by the same formatter. */
  router.put('/:id/draft', using((decisions, req, res) => {
    const saved = decisions.saveDraft(req.params.id, draftOf(req));
    if (!saved.ok) {
      answer(res, saved);
      return;
    }
    const preview = decisions.resultText(req.params.id);
    res.json({ decision: saved.decision, ...(preview.ok ? { previewText: preview.text } : {}) });
  }));

  // @req FR-DEC-007 AC-1
  // @req FR-DEC-013 AC-3
  /** previewText is the text Decide again would type for these answers (expectedRevision required); nothing is written. */
  router.post('/:id/correction-preview', using((decisions, req, res) => {
    const preview = decisions.correctionPreview(req.params.id, draftOf(req));
    if (preview.ok) res.json({ previewText: preview.text });
    else answer(res, preview);
  }));

  router.post('/:id/submit', using((decisions, req, res) => {
    answer(res, decisions.submit(req.params.id, draftOf(req)));
  }));

  router.post('/:id/dismiss', using((decisions, req, res) => answer(res, decisions.dismiss(req.params.id))));

  // @req FR-DEC-006 AC-3 AC-4 AC-5 AC-9
  router.get('/:id/delivery', using((decisions, req, res) => answerDelivery(res, decisions.deliveryView(req.params.id))));

  // @req FR-DEC-006 AC-4 AC-5 AC-9
  /** Insert now, Retry, Choose another session (sessionKey) and Record only; answered once the typing it starts is done. */
  router.post('/:id/delivery', using((decisions, req, res) => {
    decisions.deliveryAction(req.params.id, { action: req.body?.action, sessionKey: req.body?.sessionKey })
      .then((outcome) => answerDelivery(res, outcome))
      .catch((error: unknown) => {
        console.warn('[Decision] delivery action failed', error instanceof Error ? error.message : String(error));
        res.status(500).json({ error: { code: 'DECISION_DELIVERY_FAILED', message: 'The delivery action could not be completed.' } });
      });
  }));

  // @req FR-DEC-006 AC-10
  /** Cancel and edit: back to pending with the answers as the draft, or the current state when it lost. */
  router.delete('/:id/delivery', using((decisions, req, res) => answer(res, decisions.cancelDelivery(req.params.id))));

  // @req FR-DEC-012 AC-7 AC-8
  router.get('/:id/explanations', using((decisions, req, res) => answerExplanations(res, decisions.explanationViews(req.params.id))));

  // @req FR-DEC-012 AC-2 AC-4 AC-12
  /** Asks the agent about item :n: the question, the UI language for the prompt frame, and a chosen session if any. */
  router.post('/:id/items/:n/explanations', using((decisions, req, res) => {
    const itemNo = /^[0-9]+$/.test(req.params.n) ? Number(req.params.n) : req.params.n;
    answerExplanations(res, decisions.ask(req.params.id, itemNo, { question: req.body?.question, uiLang: req.body?.uiLang, sessionKey: req.body?.sessionKey }));
  }));

  // @req FR-DEC-012 AC-8
  /** Declared before /:id/explanations/:q, which would otherwise take read as a question id; answeredThrough bounds the answers shown. */
  // @req FR-DEC-023 AC-13
  router.post('/:id/explanations/read', using((decisions, req, res) => answerExplanations(res, decisions.markExplanationsRead(req.params.id, req.body?.answeredThrough, req.body?.requestVersion))));

  // @req FR-DEC-012 AC-5 AC-6 AC-9 AC-12
  /** Insert now, Ask again or Choose another session (sessionKey) for one question; answered once its typing is done. */
  router.post('/:id/explanations/:q', using((decisions, req, res) => {
    decisions.explanationAction(req.params.id, req.params.q, { action: req.body?.action, sessionKey: req.body?.sessionKey })
      .then((outcome) => answerExplanations(res, outcome))
      .catch((error: unknown) => {
        console.warn('[Decision] explanation action failed', error instanceof Error ? error.message : String(error));
        res.status(500).json({ error: { code: 'DECISION_DELIVERY_FAILED', message: 'The explanation action could not be completed.' } });
      });
  }));

  // @req FR-DEC-012 AC-10
  router.delete('/:id/explanations/:q', using((decisions, req, res) => answerExplanations(res, decisions.withdrawExplanation(req.params.id, req.params.q))));

  // @req IR-DEC-006 AC-1 AC-2 AC-3
  /**
   * The request as one HTML file to save, for a request in any status: {theme, uiLang, diagrams: [{sourceHash, svg}]}.
   * The file is built for this answer and stored nowhere; the two headers count the diagrams drawn and left as source.
   */
  router.post('/:id/export', using((decisions, req, res) => {
    const exported = decisions.exportHtml(req.params.id, { theme: req.body?.theme, lang: req.body?.uiLang, diagrams: req.body?.diagrams });
    if (!exported.ok) {
      answer(res, exported);
      return;
    }
    const { file } = exported;
    res.status(200).set({
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Disposition': `attachment; filename="decision.html"; filename*=UTF-8''${rfc5987(file.fileName)}`,
      'Cache-Control': 'no-store',
      'X-Decision-Diagrams-Drawn': String(file.diagrams.drawn),
      'X-Decision-Diagrams-As-Source': String(file.diagrams.asSource),
    }).end(file.html);
  }));

  // @req IR-DEC-006 AC-4 AC-7
  // @req FR-DEC-007 AC-9
  /** Checks a pasted result and keeps it for the user to apply ({result}); previewText is the server text of its answers. Nothing is decided. */
  router.post('/:id/import', using((decisions, req, res) => {
    const staged = decisions.stageImportedResult(req.params.id, req.body?.result, DECISION_IMPORT_BY_USER);
    if (!staged.ok) {
      answer(res, staged);
      return;
    }
    res.json({ staged: true, decidedBy: staged.decidedBy, decidedAt: staged.decidedAt, checks: staged.checks, previewText: staged.decision.stagedImport?.previewText ?? '' });
  }));

  // @req IR-DEC-006 AC-5 AC-7
  /** Fills the draft from the staged result; the request stays pending until the user presses Decide. */
  router.post('/:id/import/fill', using((decisions, req, res) => answer(res, decisions.fillFromImport(req.params.id))));

  // @req IR-DEC-006 AC-6 AC-7
  router.delete('/:id/import', using((decisions, req, res) => answer(res, decisions.discardImport(req.params.id))));

  return router;
}
