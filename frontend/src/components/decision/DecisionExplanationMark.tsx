// FR-DEC-012 AC-8: the marks of an item or a request with explanation questions — a question waiting for its answer,
// and an answer not read yet. Each is a glyph with its words for a screen reader, so it is not told by its shape alone.
import { t, type MessageKey } from '../../i18n/i18n.ts';

export type DecisionExplanationMarkKind = 'waiting' | 'unread';

const MARK_GLYPH = { waiting: '\u25f7', unread: '\u25cf' } satisfies Record<DecisionExplanationMarkKind, string>;

const MARK_LABEL = {
  waiting: 'decision.explain.waitingMark',
  unread: 'decision.explain.unreadMark',
} satisfies Record<DecisionExplanationMarkKind, MessageKey>;

export interface DecisionExplanationMarkProps {
  kind: DecisionExplanationMarkKind;
  className: string;
  /** The words also as the tooltip, where the mark stands without its item's words around it. */
  titled?: boolean;
}

// @req FR-DEC-012 AC-8
export function DecisionExplanationMark({ kind, className, titled = false }: DecisionExplanationMarkProps) {
  const label = t(MARK_LABEL[kind]);
  return (
    <span className={className} title={titled ? label : undefined}>
      <span aria-hidden="true">{MARK_GLYPH[kind]}</span>
      <span className="ui-visually-hidden">{label}</span>
    </span>
  );
}
