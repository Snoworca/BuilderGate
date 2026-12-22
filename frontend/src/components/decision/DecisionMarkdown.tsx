// FR-DEC-004: agent markdown drawn by BuilderGate, reference keys in it drawn as chips that expand
// their reference where they appear. Used for background, item detail and reference bodies.
// SEC-DEC-002: raw HTML stays text, only http(s) links are clickable and open a new tab, images
// show as text, and mermaid blocks draw through decisionMermaid.ts in the window theme.
// FR-DEC-011: a mermaid block is drawn again whenever the decision theme changes.
import { createContext, memo, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ComponentProps } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { t } from '../../i18n/i18n.ts';
import { isWebLink } from '../../utils/webLink.ts';
import {
  REFERENCE_KEY_PROPERTY,
  containsReference,
  remarkDecisionReferences,
  type DecisionReference,
} from './decisionReferences.ts';
import { renderDecisionMermaid, type DecisionMermaidResult, type DecisionMermaidTheme } from './decisionMermaid.ts';
import { DecisionMermaidViewer } from './DecisionMermaidViewer.tsx';
import { DecisionThemeContext } from './useDecisionTheme.ts';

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

// @req SEC-DEC-002 AC-2
/** An http(s) link opens in a new tab that gets no handle on this window; any other link is its text. */
function AgentLink({ href, title, children }: ComponentProps<'a'>) {
  if (href === undefined || !isWebLink(href)) return <span className="decision-md-link">{children}</span>;
  return <a href={href} title={title} target="_blank" rel="noopener noreferrer">{children}</a>;
}

// @req SEC-DEC-002 AC-2
/** An image is never fetched: it shows as a label, its description and its address, all text. */
function AgentImage({ src, alt }: ComponentProps<'img'>) {
  return (
    <span className="decision-md-image">
      <span className="decision-md-image-label">{t('decision.markdown.image')}</span>
      {alt ? <>{' '}<span className="decision-md-image-alt">{alt}</span></> : null}
      {typeof src === 'string' && src !== '' ? <>{' '}<span className="decision-md-image-url">{src}</span></> : null}
    </span>
  );
}

/** The part of a hast node a code block is read from. */
interface HastNode {
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

// @req SEC-DEC-002 AC-4
/** The source of a fenced mermaid block (pre > code.language-mermaid), or null for any other pre. */
function mermaidSource(node: unknown): string | null {
  const code = (node as HastNode | undefined)?.children?.find((child) => child.tagName === 'code');
  const classes = code?.properties?.className;
  if (code === undefined || !Array.isArray(classes) || !classes.includes('language-mermaid')) return null;
  return (code.children ?? []).map((child) => child.value ?? '').join('').replace(/\n$/, '');
}

// @req SEC-DEC-002 AC-4
// @req FR-DEC-011 AC-10
/** The theme of the window the element sits in: the nearest data-decision-theme or data-theme, dark when it does not say light. */
function windowTheme(element: Element | null): DecisionMermaidTheme {
  const themed = element?.closest('[data-decision-theme], [data-theme]');
  const theme = themed?.getAttribute('data-decision-theme') ?? themed?.getAttribute('data-theme');
  return theme === 'light' ? 'light' : 'dark';
}

// @req SEC-DEC-002 AC-4 AC-5
// @req FR-DEC-011 AC-10
// @req FR-DEC-015 AC-1 AC-2
/**
 * One mermaid block: its source until the diagram is drawn, and only its source when it cannot be.
 * Inside a decision surface it is drawn in the surface theme and drawn again when that changes; the
 * diagram already shown stays until the new one is ready.
 */
function MermaidBlock({ code }: { code: string }) {
  const boxRef = useRef<HTMLDivElement>(null);
  const surfaceTheme = useContext(DecisionThemeContext);
  const [shown, setShown] = useState<{ result: DecisionMermaidResult; theme: DecisionMermaidTheme } | null>(null);
  useEffect(() => {
    let current = true;
    const theme = surfaceTheme ?? windowTheme(boxRef.current);
    renderDecisionMermaid(code, theme).then(
      (next) => { if (current) setShown({ result: next, theme }); },
      () => { if (current) setShown({ result: { source: code }, theme }); },
    );
    return () => { current = false; };
  }, [code, surfaceTheme]);
  const drawn = shown !== null && 'svg' in shown.result ? { svg: shown.result.svg, theme: shown.theme } : null;
  return (
    <div ref={boxRef} className="decision-md-mermaid" data-decision-mermaid={shown === null ? 'pending' : drawn === null ? 'source' : 'drawn'}>
      {drawn === null
        ? <pre><code>{code}</code></pre>
        // A drawn diagram gets the viewer and its controls; a block shown as source gets none.
        : <DecisionMermaidViewer svg={drawn.svg} theme={drawn.theme} />}
    </div>
  );
}

// @req SEC-DEC-002 AC-4
/** A fenced mermaid block becomes a diagram; any other pre stays as it is. */
function AgentPre({ node, children, ...rest }: ComponentProps<'pre'> & { node?: unknown }) {
  const code = mermaidSource(node);
  if (code === null) return <pre {...rest}>{children}</pre>;
  return <MermaidBlock key={code} code={code} />;
}

/** What every agent text gets, wherever it is drawn. */
const AGENT_CONTENT: MarkdownComponents = { a: AgentLink, img: AgentImage, pre: AgentPre };

// @req FR-DEC-004 AC-2
/** A paragraph holding a chip is a block span, so the reference it expands may hold lists and code. */
const TOP_LEVEL_COMPONENTS: MarkdownComponents = {
  ...AGENT_CONTENT,
  span: ReferenceSpan,
  p: ({ node, children, ...rest }) => (containsReference(node)
    ? <span className="decision-md-p">{children}</span>
    : <p {...rest}>{children}</p>),
};

// @req FR-DEC-004 AC-2
/** Inside an expanded reference every paragraph is a block span, since the reference sits in a paragraph. */
const NESTED_COMPONENTS: MarkdownComponents = {
  ...AGENT_CONTENT,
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
/** Memoized: a change elsewhere in the window does not parse the same text again. */
export const DecisionMarkdown = memo(function DecisionMarkdown({ text, references }: DecisionMarkdownProps) {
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
});
