// SEC-DEC-004, FR-DEC-011 AC-14: the document an agent HTML background is shown in. One pure function builds it for the
// decision window and for the exported file; the agent HTML goes into its body as it is, and the policy in its head
// decides whether agent scripts may run.
import { createHash } from 'node:crypto';
import { DECISION_EXPORT_THEME_TOKENS, type DecisionExportTheme, type DecisionExportThemeTokens } from './decisionExportForm.js';
import { DECISION_REQUEST_LIMITS } from './decisionRequestValidation.js';

// @req IR-DEC-002 AC-15
export const DECISION_BACKGROUND_HTML_MAX_BYTES = DECISION_REQUEST_LIMITS.backgroundHtmlBytes;

// @req SEC-DEC-004 AC-9 AC-10
// @req FR-DEC-011 AC-14
/**
 * The one script BuilderGate puts in the frame. It starts in the theme the frame name carries (unless the document fixes
 * one), follows bgdr-theme messages from the parent, reports the document height, and opens web links in a new tab.
 */
export const DECISION_HTML_FRAME_SCRIPT = [
  '(function(){',
  'var d=document.documentElement;',
  "function theme(t){if(t!=='light'&&t!=='dark')return;d.setAttribute('data-theme',t);d.style.colorScheme=t;}",
  "if(!d.hasAttribute('data-theme'))theme(window.name==='dark'?'dark':'light');",
  'var last=-1;',
  "function report(){var h=Math.max(0,Math.ceil(d.getBoundingClientRect().height));if(h===last)return;last=h;window.parent.postMessage({type:'bgdr-html-height',h:h},'*');}",
  "window.addEventListener('message',function(e){var m=e.data;if(e.source===window.parent&&m&&m.type==='bgdr-theme')theme(m.theme);});",
  "document.addEventListener('click',function(e){var t=e.target;var a=t&&t.closest?t.closest('a[href]'):null;if(!a)return;e.preventDefault();var u=String(a.href);if(/^https?:/i.test(u))window.open(u,'_blank','noopener');},true);",
  "if(typeof ResizeObserver==='function')new ResizeObserver(report).observe(d);",
  "window.addEventListener('load',report);",
  'report();',
  '})();',
].join('');

// @req SEC-DEC-004 AC-3
export const DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE = "'sha256-" + createHash('sha256').update(DECISION_HTML_FRAME_SCRIPT, 'utf8').digest('base64') + "'";

const FIXED_POLICY = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'";
const FONT_SANS = 'system-ui,-apple-system,"Segoe UI",Roboto,"Noto Sans KR",sans-serif';
const FONT_MONO = 'ui-monospace,SFMono-Regular,Consolas,monospace';

const themeBlock = (theme: DecisionExportTheme, tokens: DecisionExportThemeTokens): string => '{--bg:' + tokens.bg + ';--fg:' + tokens.text
  + ';--muted:' + tokens.muted + ';--line:' + tokens.line + ';--accent:' + tokens.accentText + ';--raised:' + tokens.raised
  + ';--font-sans:' + FONT_SANS + ';--font-mono:' + FONT_MONO + ';color-scheme:' + theme + '}';

// @req FR-DEC-011 AC-14
/** The variables of both themes from the export palette, on a transparent page. */
const BASE_STYLESHEET = ':root,html[data-theme="light"]' + themeBlock('light', DECISION_EXPORT_THEME_TOKENS.light)
  + '\nhtml[data-theme="dark"]' + themeBlock('dark', DECISION_EXPORT_THEME_TOKENS.dark)
  + '\nhtml,body{background:transparent;margin:0}'
  + '\nbody{color:var(--fg);font:15px/1.5 var(--font-sans);overflow-wrap:anywhere}'
  + '\ncode,pre{font-family:var(--font-mono)}a{color:var(--accent)}';

export interface DecisionHtmlDocumentOptions {
  /** Whether agent scripts may run: their inline code runs only with this set. */
  scripts: boolean;
  /** A theme written on html, for a document no script switches (the exported file). */
  theme?: DecisionExportTheme;
}

// @req SEC-DEC-004 AC-2 AC-3 AC-4
// @req FR-DEC-011 AC-14
export function buildDecisionHtmlDocument(html: string, options: DecisionHtmlDocumentOptions): string {
  const scriptSrc = options.scripts ? "'unsafe-inline'" : DECISION_HTML_FRAME_SCRIPT_CSP_SOURCE;
  return '<!doctype html>\n<html' + (options.theme === undefined ? '' : ' data-theme="' + options.theme + '"') + '><head>'
    + '<meta http-equiv="Content-Security-Policy" content="' + FIXED_POLICY + '; script-src ' + scriptSrc + '">'
    + '<style>' + BASE_STYLESHEET + '</style>'
    + '<script>' + DECISION_HTML_FRAME_SCRIPT + '</script>'
    + '</head><body>' + html + '</body></html>';
}

// @req SEC-DEC-004 AC-5
/** A script element, an on…= attribute inside a tag, or a javascript: URL as an attribute value. */
const SCRIPT_SIGNS = [/<script\b/i, /<[a-z][^<>]*?[\s/"']on[a-z]+\s*=/i, /=\s*(?:["']\s*)?javascript\s*:/i];

// @req SEC-DEC-004 AC-5
export function decisionHtmlHasScripts(html: string): boolean {
  return SCRIPT_SIGNS.some((sign) => sign.test(html));
}

// @req FR-DEC-003 AC-23
/** The HTML background of a request, or null when it has none (blank HTML counts as none). */
export function decisionBackgroundHtml(request: unknown): string | null {
  if (typeof request !== 'object' || request === null) return null;
  const html = (request as { backgroundHtml?: unknown }).backgroundHtml;
  return typeof html === 'string' && html.trim() !== '' ? html : null;
}

/** The frame of a request as the window shows it: the blocked document always, the allowed one only when there are scripts to allow. */
export interface DecisionBackgroundFrame {
  scripted: boolean;
  blocked: string;
  allowed: string | null;
}

// @req SEC-DEC-004 AC-2 AC-5 AC-7
// @req FR-DEC-003 AC-23
export function decisionBackgroundFrame(request: unknown): DecisionBackgroundFrame | null {
  const html = decisionBackgroundHtml(request);
  if (html === null) return null;
  const scripted = decisionHtmlHasScripts(html);
  return {
    scripted,
    blocked: buildDecisionHtmlDocument(html, { scripts: false }),
    allowed: scripted ? buildDecisionHtmlDocument(html, { scripts: true }) : null,
  };
}
