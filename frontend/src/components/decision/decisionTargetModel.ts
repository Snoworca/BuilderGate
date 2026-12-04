// FR-DEC-007: the target session picker of the decision window, without React. When the result cannot reach the
// requester session, the user picks another; the sessions most likely to be the same agent come first.
import type { DecisionDeliveryView, DecisionRecord, DecisionTargetCandidate } from './decisionModel.ts';

export type { DecisionTargetCandidate } from './decisionModel.ts';

/** The rules in the order the picker lists them. */
export const DECISION_TARGET_RULES = ['cwd-and-agent', 'cwd', 'workspace', 'rest'] as const;
export type DecisionTargetRule = (typeof DECISION_TARGET_RULES)[number];

/** Where the request came from, as the record says. */
export interface DecisionTargetOrigin {
  cwd: string | null;
  agentKind: string | null;
  workspaceId: string | null;
}

export interface RankedDecisionTarget extends DecisionTargetCandidate {
  rule: DecisionTargetRule;
}

export interface DecisionTargetList {
  targets: RankedDecisionTarget[];
  /** The one session meeting the first rule, or null when none or several do. */
  preselected: string | null;
}

/** A path without its trailing separators; null stays null so an unknown cwd never matches. */
const pathOf = (path: string | null): string | null => (path === null || path === '' ? null : path.replace(/[\\/]+$/, '') || path);

const same = (a: string | null, b: string | null): boolean => a !== null && b !== null && a === b;

function ruleOf(origin: DecisionTargetOrigin, candidate: DecisionTargetCandidate): DecisionTargetRule {
  const sameCwd = same(pathOf(origin.cwd), pathOf(candidate.cwd));
  if (sameCwd && same(origin.agentKind, candidate.agentKind)) return 'cwd-and-agent';
  if (sameCwd) return 'cwd';
  if (same(origin.workspaceId, candidate.workspaceId)) return 'workspace';
  return 'rest';
}

// @req FR-DEC-007 AC-4 AC-7
/**
 * The candidates ordered same cwd and agent kind, same cwd, same workspace, rest, keeping their order within a rule.
 * excludeSessionKey is the session the delivery types into now, which is not offered again.
 */
export function rankDecisionTargets(
  origin: DecisionTargetOrigin,
  candidates: readonly DecisionTargetCandidate[],
  excludeSessionKey: string | null = null,
): DecisionTargetList {
  const ranked = candidates
    .filter((candidate) => candidate.sessionKey !== excludeSessionKey)
    .map((candidate) => ({ ...candidate, rule: ruleOf(origin, candidate) }));
  const targets = DECISION_TARGET_RULES.flatMap((rule) => ranked.filter((target) => target.rule === rule));
  const first = targets.filter((target) => target.rule === 'cwd-and-agent');
  return { targets, preselected: first.length === 1 ? first[0].sessionKey : null };
}

type RequesterFacts = Pick<DecisionRecord, 'requesterAlive' | 'requesterSessionKey'>;

// @req FR-DEC-007 AC-4 AC-7
/** The delivery failed because its session closed, or it still types into the requester session, which is gone. */
export function isDeliveryTargetGone(record: RequesterFacts, delivery: DecisionDeliveryView): boolean {
  if (delivery.failure === 'SESSION_GONE') return true;
  const intoRequester = delivery.targetSessionKey === null || delivery.targetSessionKey === record.requesterSessionKey;
  return !record.requesterAlive && intoRequester;
}

// @req FR-DEC-007 AC-4
/** The picker shows where the delivery offers Choose another session, when its target is gone or the user asked. */
export function showsTargetPicker(record: RequesterFacts, delivery: DecisionDeliveryView | null, asked: boolean): boolean {
  if (delivery === null || !delivery.actions.includes('choose-session')) return false;
  return asked || isDeliveryTargetGone(record, delivery);
}
