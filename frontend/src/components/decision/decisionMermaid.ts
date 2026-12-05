// SEC-DEC-002: mermaid diagrams in agent markdown, drawn per diagram in the decision window theme.
//
// The vendored editor owns the one global mermaid configuration (it calls mermaid.initialize once,
// with securityLevel strict). This module never calls initialize: it passes theme base and the
// window palette inside the diagram text, as an init directive after anything the agent wrote, so
// mermaid merges them over the agent frontmatter for this diagram only. render() and parse() start
// every diagram from the site configuration again, so nothing set here reaches an editor diagram.
// securityLevel is a secure key that neither frontmatter nor directives can set, so it stays strict.
// Labels are drawn as SVG text, not HTML: an HTML label keeps an agent <img> (mermaid's sanitizer
// allows it), which the browser would fetch and mermaid would wait on. Math ($$) labels are HTML
// whatever that setting says, so a diagram with math shows as its source. What mermaid draws still
// passes the link and image rules of agent markdown before it reaches the window.

export type DecisionMermaidTheme = 'light' | 'dark';

/** The drawn diagram, or the source code to show in its place when it cannot be drawn. */
export type DecisionMermaidResult = { svg: string } | { source: string };

// @req SEC-DEC-002 AC-4 AC-7
/**
 * The diagram palette of the vendored editor (paletteFor in editor/core/mermaid-render.ts), copied
 * because that module does not export it and the vendored tree is not ours to change (FR-MDE-005).
 * The colour guard of lightThemeTokens.test.ts skips this file for these literals.
 */
const PALETTE: Record<DecisionMermaidTheme, Readonly<Record<string, string>>> = {
  light: {
    primaryColor: '#dbeafe',
    primaryTextColor: '#0f2e4d',
    primaryBorderColor: '#3b82f6',
    secondaryColor: '#fef3c7',
    secondaryTextColor: '#4a3208',
    secondaryBorderColor: '#f59e0b',
    tertiaryColor: '#dcfce7',
    tertiaryTextColor: '#0f3d24',
    tertiaryBorderColor: '#22c55e',
    lineColor: '#64748b',
    textColor: '#1f2937',
    noteBkgColor: '#fae8ff',
    noteBorderColor: '#c026d3',
    noteTextColor: '#4a044e',
  },
  dark: {
    primaryColor: '#1e3a5f',
    primaryTextColor: '#dbeafe',
    primaryBorderColor: '#60a5fa',
    secondaryColor: '#4a3208',
    secondaryTextColor: '#fef3c7',
    secondaryBorderColor: '#fbbf24',
    tertiaryColor: '#14532d',
    tertiaryTextColor: '#dcfce7',
    tertiaryBorderColor: '#4ade80',
    lineColor: '#94a3b8',
    textColor: '#e5e7eb',
    noteBkgColor: '#4a044e',
    noteBorderColor: '#e879f9',
    noteTextColor: '#fae8ff',
  },
};

/** The only link targets an agent may make clickable, in markdown and in diagrams. */
const WEB_LINK = /^https?:\/\//i;

// @req SEC-DEC-002 AC-2
export function isWebLink(href: string): boolean {
  return WEB_LINK.test(href);
}

const XLINK = 'http://www.w3.org/1999/xlink';

/** CSS that would load a resource: url() to anything but a fragment of the diagram itself, and the image functions. */
const LOADING_CSS_FUNCTION = /\burl\s*\((?!\s*['"]?#)|(?:-webkit-)?image-set\s*\(|\bimage\s*\(|\bsrc\s*\(/gi;

// @req SEC-DEC-002 AC-2
/**
 * The CSS with every resource load made invalid, so the browser drops that declaration or rule.
 * Backslashes go first: a CSS escape could otherwise spell url( in a way the pattern does not see.
 */
function inertCss(css: string): string {
  return css.replace(/\\/g, '').replace(/@import/gi, '@blocked').replace(LOADING_CSS_FUNCTION, 'blocked(');
}

// @req SEC-DEC-002 AC-2
/**
 * The drawn diagram with every image removed, every resource load in its CSS made invalid, and every
 * link that is not http(s) unwrapped to its content; the remaining links open a new tab. Read through
 * an inert template, so nothing loads.
 */
function secureDiagram(svg: string): string {
  const template = document.createElement('template');
  template.innerHTML = svg;
  for (const image of template.content.querySelectorAll('img, image')) image.remove();
  for (const style of template.content.querySelectorAll('style')) style.textContent = inertCss(style.textContent ?? '');
  for (const styled of template.content.querySelectorAll('[style]')) styled.setAttribute('style', inertCss(styled.getAttribute('style') ?? ''));
  for (const link of template.content.querySelectorAll('a')) {
    const targets = [link.getAttribute('href'), link.getAttributeNS(XLINK, 'href')].filter((href) => href !== null);
    if (targets.length > 0 && targets.every(isWebLink)) {
      link.setAttribute('target', '_blank');
      link.setAttribute('rel', 'noopener noreferrer');
    } else {
      link.replaceWith(...link.childNodes);
    }
  }
  return template.innerHTML;
}

/** Ids of temporary render elements; mermaid uses them in CSS selectors, so no characters useId would give. */
let renderCount = 0;

/** The site font settings, read from the configuration the vendored editor set. */
type SiteFonts = { fontFamily?: string; altFontFamily?: string };

// @req SEC-DEC-002 AC-2 AC-4
/**
 * The diagram with the window theme and text labels appended as an init directive. Directives merge
 * over the frontmatter config and later directives over earlier ones, so these win where the agent
 * set the same keys, and the agent title and other settings stay. The keys mermaid writes into the
 * diagram style as they are (the fonts and themeCSS) are pinned to the site values, so agent text
 * never becomes CSS that could load a resource.
 */
function withWindowTheme(code: string, theme: DecisionMermaidTheme, site: SiteFonts): string {
  const fontFamily = site.fontFamily ?? '';
  const directive = JSON.stringify({
    theme: 'base',
    themeVariables: PALETTE[theme],
    fontFamily,
    altFontFamily: site.altFontFamily ?? fontFamily,
    themeCSS: '',
    htmlLabels: false,
    flowchart: { htmlLabels: false },
  });
  return `${code}\n%%{init: ${directive}}%%\n`;
}

// @req SEC-DEC-002 AC-2 AC-4 AC-5 AC-6
/**
 * Draws one agent diagram in the given theme. A diagram mermaid cannot parse or draw comes back as
 * its source code; mermaid's temporary elements are removed whether the render succeeds or throws.
 */
export async function renderDecisionMermaid(code: string, theme: DecisionMermaidTheme): Promise<DecisionMermaidResult> {
  if (code.includes('$$')) return { source: code };
  const { default: mermaid } = await import('mermaid');
  const themed = withWindowTheme(code, theme, mermaid.mermaidAPI.getSiteConfig());
  const parsed = await mermaid.parse(themed, { suppressErrors: true });
  // An unclosed directive of the agent swallows the appended one; then the diagram is not drawn.
  if (parsed === false || parsed.config.theme !== 'base' || parsed.config.htmlLabels !== false) return { source: code };
  renderCount += 1;
  const id = `decision-mermaid-${renderCount}`;
  try {
    const { svg } = await mermaid.render(id, themed);
    return { svg: secureDiagram(svg) };
  } catch {
    // mermaid reports a failed render by throwing; here it is one block that shows its source instead.
    return { source: code };
  } finally {
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
  }
}
