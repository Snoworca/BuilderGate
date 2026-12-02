// FR-DEC-001 AC-1: the decision window's REST surface. Every rule stays in DecisionService; a route only
// reads the request and answers the service's outcome.
import { Router, type Request, type Response } from 'express';
import { DECISION_STORE_UNAVAILABLE } from '../services/decision/decisionDatabase.js';
import type { DecisionDraftInput, DecisionFailure, DecisionOutcome, DecisionService } from '../services/decision/DecisionService.js';

const FAILURE_STATUS = {
  DECISION_NOT_FOUND: 404,
  DECISION_INVALID: 400,
  DECISION_STATE_CONFLICT: 409,
  DECISION_DOCUMENT_UNAVAILABLE: 500,
} satisfies Record<DecisionFailure['code'], number>;

const failureMessage = (failure: DecisionFailure): string => {
  switch (failure.code) {
    case 'DECISION_NOT_FOUND': return `decision request not found: ${failure.id}`;
    case 'DECISION_INVALID':
    case 'DECISION_DOCUMENT_UNAVAILABLE': return failure.reason;
    case 'DECISION_STATE_CONFLICT': return `decision request ${failure.decision.id} is ${failure.decision.status}`;
  }
};

/** The draft fields of a draft or submit request body, with the client's UI language for the result text. */
const draftOf = (req: Request): DecisionDraftInput => ({ answers: req.body?.answers, overallNote: req.body?.overallNote, uiLang: req.body?.uiLang });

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

// @req FR-DEC-001 AC-1 AC-9
/** service() is undefined while decisions.db could not be opened; every route then answers 503. */
export function createDecisionRoutes(service: () => DecisionService | undefined): Router {
  const router = Router();
  const using = (handle: (decisions: DecisionService, req: Request, res: Response) => void) => (req: Request, res: Response) => {
    const decisions = service();
    if (!decisions) {
      res.status(503).json({ error: { code: DECISION_STORE_UNAVAILABLE, message: 'The decision store could not be opened on this server.' } });
      return;
    }
    handle(decisions, req, res);
  };

  router.get('/', using((decisions, req, res) => {
    const listed = decisions.list(req.query.status);
    if (listed.ok) res.json({ decisions: listed.decisions });
    else answer(res, listed);
  }));

  router.get('/:id', using((decisions, req, res) => answer(res, decisions.get(req.params.id))));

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

  router.post('/:id/submit', using((decisions, req, res) => {
    answer(res, decisions.submit(req.params.id, draftOf(req)));
  }));

  router.post('/:id/dismiss', using((decisions, req, res) => answer(res, decisions.dismiss(req.params.id))));

  return router;
}
