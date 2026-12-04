// FR-DEC-004: agent markdown drawn by BuilderGate, reference keys in it drawn as chips that expand
// their reference where they appear. Used for background, item detail and reference bodies.
import { createContext, useContext, useId, useMemo, useState } from 'react';
import type { ComponentProps } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { t } from '../../i18n/i18n.ts';
import {
  REFERENCE_KEY_PROPERTY,
  containsReference,
  remarkDecisionReferences,
  type DecisionReference,
} from './decisionReferences.ts';

export interface DecisionMarkdownProps {
  /** Markdown the agent wrote. */
  text: string;
  /** The request's references; their keys in the text become chips. */
  references: readonly DecisionReference[];
}

type MarkdownComponents = NonNullable<ComponentProps<typeof Markdown>['components']>;
type MarkdownPlugins = ComponentProps<typeof Markdown>['remarkPlugins'];

/**
 * The request's references by key. A context rather than a prop of the markdown components, so
 * those components keep their identity when a reread brings the same references in a new array
 * and an expanded chip is not remounted closed.
 */
const ReferencesContext = createContext<ReadonlyMap<string, DecisionReference>>(new Map());

// @req FR-DEC-004 AC-2
/** A reference key: activating it shows the reference's title, body and source right after it, and again hides them. */
function ReferenceChip({ reference }: { reference: DecisionReference }) {
  const [expanded, setExpanded] = useState(false);
  const panelId = useId();
  return (
    <>
      <button
        type="button"
        className="decision-ref-chip"
        data-decision-ref={reference.key}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((open) => !open)}
      >
        {reference.key}
      </button>
      {expanded && (
        <span className="decision-ref-panel" id={panelId} role="region" aria-label={reference.title} data-decision-ref-panel={reference.key}>
          <span className="decision-ref-title">{reference.title}</span>
          {reference.body !== null && (
            <span className="decision-ref-body"><MarkdownBody text={reference.body} nested /></span>
          )}
          {reference.source !== null && (
            <span className="decision-ref-source">
              <span className="decision-ref-source-label">{t('decision.reference.source')}</span>
              {' '}
              <span className="decision-ref-source-text">{reference.source}</span>
            </span>
          )}
        </span>
      )}
    </>
  );
}

// @req FR-DEC-004 AC-1
/** The span the remark plugin made for a key becomes its chip; any other span stays a span. */
function ReferenceSpan({ node, children, ...rest }: ComponentProps<'span'> & { node?: { properties?: Record<string, unknown> } }) {
  const byKey = useContext(ReferencesContext);
  const key = node?.properties?.[REFERENCE_KEY_PROPERTY];
  const reference = typeof key === 'string' ? byKey.get(key) : undefined;
  if (reference === undefined) return <span {...rest}>{children}</span>;
  return <ReferenceChip reference={reference} />;
}

// @req FR-DEC-004 AC-2
/** A paragraph holding a chip is a block span, so the reference it expands may hold lists and code. */
const TOP_LEVEL_COMPONENTS: MarkdownComponents = {
  span: ReferenceSpan,
  p: ({ node, children, ...rest }) => (containsReference(node)
    ? <span className="decision-md-p">{children}</span>
    : <p {...rest}>{children}</p>),
};

// @req FR-DEC-004 AC-2
/** Inside an expanded reference every paragraph is a block span, since the reference sits in a paragraph. */
const NESTED_COMPONENTS: MarkdownComponents = {
  span: ReferenceSpan,
  p: ({ children }) => <span className="decision-md-p">{children}</span>,
};

// @req FR-DEC-004 AC-1 AC-2
function MarkdownBody({ text, nested }: { text: string; nested: boolean }) {
  const byKey = useContext(ReferencesContext);
  const keySignature = [...byKey.keys()].join('\u0000');
  const remarkPlugins = useMemo(
    (): MarkdownPlugins => [remarkGfm, [remarkDecisionReferences, { keys: keySignature === '' ? [] : keySignature.split('\u0000') }]],
    [keySignature],
  );
  const Root = nested ? 'span' : 'div';
  return (
    <Root className="decision-md">
      <Markdown remarkPlugins={remarkPlugins} components={nested ? NESTED_COMPONENTS : TOP_LEVEL_COMPONENTS}>{text}</Markdown>
    </Root>
  );
}

// @req FR-DEC-004 AC-1 AC-2
export function DecisionMarkdown({ text, references }: DecisionMarkdownProps) {
  const byKey = useMemo(() => {
    const map = new Map<string, DecisionReference>();
    for (const reference of references) if (!map.has(reference.key)) map.set(reference.key, reference);
    return map;
  }, [references]);
  return (
    <ReferencesContext.Provider value={byKey}>
      <MarkdownBody text={text} nested={false} />
    </ReferencesContext.Provider>
  );
}
