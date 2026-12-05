// SEC-DEC-002: agent markdown and mermaid in the decision window are data BuilderGate draws. Raw HTML
// and scripts never run, links are http(s) only and open a new tab, images show as text, and mermaid
// draws per diagram in the window theme without touching the configuration the vendored editor set.
// Real mermaid runs under jsdom here. It needs CSSStyleSheet, getBBox and getComputedTextLength, which
// jsdom lacks and which are supplied below; taking CSSStyleSheet away again is how a test makes a real
// render throw part way.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';
import { installJsdomEnvironment } from './jsdomEnvironment.ts';

installJsdomEnvironment();

type View = Window & typeof globalThis;
const view = () => document.defaultView as View;
const globals = globalThis as unknown as Record<string, unknown>;
for (const key of ['SVGElement', 'DOMParser', 'XMLSerializer']) {
  if (globals[key] === undefined) globals[key] = (view() as unknown as Record<string, unknown>)[key];
}

/** The style sheet a mermaid render builds; jsdom has no CSSStyleSheet constructor. */
class LayoutStyleSheet {
  cssRules: unknown[] = [];
  replaceSync(): void {}
  insertRule(): number { return 0; }
}
const svgProto = view().SVGElement.prototype as unknown as Record<string, unknown>;
svgProto.getBBox = () => ({ x: 0, y: 0, width: 40, height: 20 });
svgProto.getComputedTextLength = () => 40;
/** Without CSSStyleSheet a real mermaid render throws part way, after it has put its temporary elements in the document. */
function setMermaidLayout(on: boolean): void {
  if (on) globals.CSSStyleSheet = LayoutStyleSheet;
  else delete globals.CSSStyleSheet;
}
setMermaidLayout(true);

const en = JSON.parse(readFileSync(new URL('../../public/locales/messages.en.json', import.meta.url), 'utf8')) as Record<string, string>;
const { installCatalog } = await import('../../src/i18n/i18n.ts');
installCatalog('en', en);
const React = await import('react');
const { act } = React;
const { createRoot } = await import('react-dom/client');
const { DecisionMarkdown } = await import('../../src/components/decision/DecisionMarkdown.tsx');
const { DecisionItemCard } = await import('../../src/components/decision/DecisionItemCard.tsx');
const model = await import('../../src/components/decision/decisionModel.ts');
const { defaultMermaidRenderer } = await import('../../src/editor/core/mermaid-render.ts');
const { default: mermaid } = await import('mermaid');
/** Loaded per test, so a missing module fails the tests that need it and no other. */
const loadDecisionMermaid = () => import('../../src/components/decision/decisionMermaid.ts');

const h = React.createElement;
const mounted = new Set<() => Promise<void>>();
const settle = async () => { await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); }); };

async function render(element: React.ReactElement, theme?: 'light' | 'dark') {
  const container = document.createElement('div');
  if (theme !== undefined) container.setAttribute('data-theme', theme);
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => { root.render(element); });
  await settle();
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  return container;
}

test.afterEach(async () => {
  for (const cleanup of [...mounted]) await cleanup();
  setMermaidLayout(true);
});

/** Waits for a condition the async mermaid render brings about; false when it never came. */
async function eventually(condition: () => boolean, rounds = 200): Promise<boolean> {
  for (let round = 0; round < rounds; round += 1) {
    if (condition()) return true;
    await settle();
  }
  return condition();
}

/** Counts, never nodes: node:assert expands a jsdom node in a failure message without bound. */
const count = (root: ParentNode, selector: string) => root.querySelectorAll(selector).length;

/** The palette the vendored editor draws mermaid in, read from its source: [light, dark] maps of name to colour. */
function editorPalette(): { light: Record<string, string>; dark: Record<string, string> } {
  const source = readFileSync(new URL('../../src/editor/core/mermaid-render.ts', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('function paletteFor'), source.indexOf('defaultMermaidRenderer'));
  const [lightPart, darkPart] = body.split(/\n\s*:\s*\{/);
  const read = (part: string) => Object.fromEntries([...part.matchAll(/(\w+):\s*'(#[0-9a-fA-F]{3,8})'/g)].map((m) => [m[1], m[2].toLowerCase()]));
  return { light: read(lightPart), dark: read(darkPart) };
}
const palette = editorPalette();
/**
 * One colour found only in the light palette and one found only in the dark one. The palettes share
 * values (the dark text colour is the light node colour), so a shared value tells the themes apart in neither direction.
 */
const LIGHT_MARK = palette.light.primaryBorderColor;
const DARK_MARK = palette.dark.primaryColor;
test('SEC-DEC-002 AC-4 AC-8 test harness: each theme mark belongs to its own palette only', () => {
  assert.ok(LIGHT_MARK !== undefined && DARK_MARK !== undefined, 'the editor palette was read');
  assert.ok(!Object.values(palette.dark).includes(LIGHT_MARK), LIGHT_MARK + ' is light only');
  assert.ok(!Object.values(palette.light).includes(DARK_MARK), DARK_MARK + ' is dark only');
});

const FLOW = 'graph TD\nA[Start] --> B[End]';
/** A mermaid block that finished drawing, and one that settled on its source code. */
const DRAWN = '.decision-md-mermaid[data-decision-mermaid="drawn"]';
const AS_SOURCE = '.decision-md-mermaid[data-decision-mermaid="source"]';

// ---- AC-1: raw HTML and scripts ----------------------------------------------------------------

const HOSTILE_MARKDOWN = [
    'Intro <script>window.__decisionPwned = 1</script> and <img src="x" onerror="window.__decisionPwned = 2">.',
    '',
    '<div onclick="window.__decisionPwned = 3">block html</div>',
    '',
    '<iframe src="https://evil.example/"></iframe>',
].join('\n');

/** A card for one item read from the request fields given, with no answer yet. */
function cardFor(request: unknown, index = 0, onChange: (next: unknown) => void = () => undefined) {
  const doc = model.readDecisionDocument(request);
  return h(DecisionItemCard, {
    item: doc.items[index], references: doc.references, choice: model.choicesFromAnswers(doc, [])[index], readOnly: false, hint: null,
    onChange, cardRef: () => undefined,
  });
}

test('SEC-DEC-002 AC-1: script and raw HTML in agent markdown show as text and never become elements or run', async () => {
  const container = await render(h(DecisionMarkdown, { text: HOSTILE_MARKDOWN, references: [] }));
  assert.equal(count(container, 'script, img, iframe, [onclick], [onerror]'), 0, 'no element comes from the agent HTML');
  assert.ok(container.textContent?.includes('<script>window.__decisionPwned = 1</script>'), 'the script tag is shown as text');
  assert.ok(container.textContent?.includes('<iframe src="https://evil.example/"></iframe>'), 'block HTML is shown as text');
  assert.equal((globalThis as Record<string, unknown>).__decisionPwned, undefined, 'nothing the agent wrote ran');
});

test('SEC-DEC-002 AC-1: an item detail drawn on its card keeps agent HTML as text', async () => {
  const container = await render(cardFor({ items: [{ type: 'single', title: 'Pick', detail: HOSTILE_MARKDOWN, options: [{ key: 'a' }] }] }));
  const detail = container.querySelector('.decision-item-detail');
  assert.ok(detail !== null, 'the detail');
  assert.equal(count(detail, 'script, img, iframe, [onclick], [onerror]'), 0);
  assert.ok(detail.textContent?.includes('<script>window.__decisionPwned = 1</script>'));
});

// ---- AC-2: links and images ----------------------------------------------------------------------

test('SEC-DEC-002 AC-2: only http and https links are clickable, and they open in a new tab', async () => {
  const text = [
    '[plain](http://example.com/a) [secure](HTTPS://example.com/b) <https://example.com/c> www.example.com',
    '',
    '[mail me](mailto:a@example.com) [relative](/api/sessions) [anchor](#top) [script](javascript:alert(1))',
    '[data](data:text/html,hi) [ftp](ftp://example.com/x) [styled](vbscript:msgbox(1))',
    '',
    '[defined][1]',
    '',
    '[1]: https://example.com/d',
  ].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }));
  const links = [...container.querySelectorAll('a')];
  assert.deepEqual(links.map((link) => link.textContent), ['plain', 'secure', 'https://example.com/c', 'www.example.com', 'defined'],
    'every http(s) link and nothing else is a link');
  for (const link of links) {
    assert.match(link.getAttribute('href') ?? '', /^https?:\/\//i, 'an http(s) target');
    assert.equal(link.getAttribute('target'), '_blank', 'opens a new tab: ' + link.textContent);
    assert.equal(link.getAttribute('rel'), 'noopener noreferrer', 'the new tab gets no handle on the window: ' + link.textContent);
  }
  for (const label of ['mail me', 'relative', 'anchor', 'script', 'data', 'ftp', 'styled']) {
    assert.ok(container.textContent?.includes(label), 'the text of a refused link stays readable: ' + label);
  }
});

test('SEC-DEC-002 AC-2: an image shows as text with its description and address, and nothing is fetched', async () => {
  const text = 'See ![build graph](https://tracker.example/pixel.png "t") and ![](https://tracker.example/blank.png) here.';
  const container = await render(h(DecisionMarkdown, { text, references: [] }));
  assert.equal(count(container, 'img, picture, source, [src], [srcset]'), 0, 'no element that would load the image');
  const shown = container.textContent ?? '';
  assert.ok(shown.includes(en['decision.markdown.image'] ?? '\u0000'), 'the image is labelled from the catalog');
  assert.ok(shown.includes('build graph'), 'the description the agent gave');
  assert.ok(shown.includes('https://tracker.example/pixel.png'), 'the address as text');
  assert.ok(shown.includes('https://tracker.example/blank.png'), 'an image without a description still shows its address');
  assert.equal(count(container, 'a'), 0, 'the address is text, not a link');
});

test('SEC-DEC-002 AC-2: links and images inside an expanded reference follow the same rules', async () => {
  const references = [{ key: 'R-1', title: 'Ref', body: '[site](https://example.com/r) [mail](mailto:a@example.com) ![logo](https://tracker.example/r.png)', source: null }];
  const container = await render(h(DecisionMarkdown, { text: 'See R-1 now.', references }));
  const chip = container.querySelector('.decision-ref-chip');
  assert.ok(chip !== null, 'the chip');
  await act(async () => { chip.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true })); });
  await settle();
  const links = [...container.querySelectorAll('.decision-ref-panel a')];
  assert.deepEqual(links.map((link) => [link.textContent, link.getAttribute('target'), link.getAttribute('rel')]), [['site', '_blank', 'noopener noreferrer']]);
  assert.equal(count(container, 'img'), 0, 'no image element in the reference');
  assert.ok(container.querySelector('.decision-ref-panel')?.textContent?.includes('https://tracker.example/r.png'));
});

// ---- AC-3: every other field is plain text ---------------------------------------------------------

test('SEC-DEC-002 AC-3: titles, options, reasons, pros, cons and placeholders show as plain text', async () => {
  const html = '<img src="x" onerror="window.__decisionPwned = 4"> **bold** <script>window.__decisionPwned = 5</script>';
  const request = {
    items: [{
      type: 'single',
      title: 'Title ' + html,
      options: [{ key: 'a', label: 'Label ' + html, description: 'Desc ' + html, pros: ['Pro ' + html], cons: ['Con ' + html], recommended: true, recommendReason: 'Why ' + html }],
    }, { type: 'text', title: 'Text item', placeholder: 'Place ' + html }],
  };
  const container = await render(h('div', null, cardFor(request, 0), cardFor(request, 1)));
  assert.equal(count(container, 'img, script, strong, em, [onerror]'), 0, 'no markup from the agent');
  const shown = container.textContent ?? '';
  for (const prefix of ['Title ', 'Label ', 'Desc ', 'Pro ', 'Con ']) assert.ok(shown.includes(prefix + html), prefix.trim() + ' as written');
  assert.ok(shown.includes('Why ' + html), 'the recommendation reason as written');
  assert.equal(container.querySelector('textarea.decision-item-text')?.getAttribute('placeholder'), 'Place ' + html);
  assert.equal((globalThis as Record<string, unknown>).__decisionPwned, undefined);
});

test('SEC-DEC-002 AC-3: a reference title and source show as plain text when the reference expands', async () => {
  const html = '<img src="x" onerror="window.__decisionPwned = 6"> **bold**';
  const references = [{ key: 'R-2', title: 'Title ' + html, body: null, source: 'Source ' + html }];
  const container = await render(h(DecisionMarkdown, { text: 'See R-2.', references }));
  const chip = container.querySelector('.decision-ref-chip');
  assert.ok(chip !== null, 'the chip');
  await act(async () => { chip.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true })); });
  await settle();
  assert.equal(container.querySelector('.decision-ref-title')?.textContent, 'Title ' + html);
  assert.ok(container.querySelector('.decision-ref-source')?.textContent?.includes('Source ' + html));
  assert.equal(count(container, 'img, strong, [onerror]'), 0);
});

// ---- AC-4: mermaid in the window theme, configuration untouched --------------------------------

test('SEC-DEC-002 AC-4: decisionMermaid loads mermaid by dynamic import and never calls mermaid.initialize', () => {
  const source = readFileSync(new URL('../../src/components/decision/decisionMermaid.ts', import.meta.url), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.match(source, /import\(\s*'mermaid'\s*\)/, 'a dynamic import');
  assert.doesNotMatch(source, /from\s+'mermaid'/, 'no static import, which would load mermaid with the window');
  assert.doesNotMatch(source, /\.initialize\s*\(/, 'no global initialize');
});

test('SEC-DEC-002 AC-4: a diagram draws in the palette of the theme it is given, the site configuration unchanged', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const site = JSON.stringify(mermaid.mermaidAPI.getSiteConfig());
  const light = await renderDecisionMermaid(FLOW, 'light');
  const dark = await renderDecisionMermaid(FLOW, 'dark');
  assert.ok('svg' in light && 'svg' in dark, 'both drew');
  assert.ok(light.svg.toLowerCase().includes(LIGHT_MARK), 'light palette ' + LIGHT_MARK);
  assert.ok(!light.svg.toLowerCase().includes(DARK_MARK), 'no dark colour in the light diagram');
  assert.ok(dark.svg.toLowerCase().includes(DARK_MARK), 'dark palette ' + DARK_MARK);
  assert.ok(!dark.svg.toLowerCase().includes(LIGHT_MARK), 'no light colour in the dark diagram');
  assert.equal(JSON.stringify(mermaid.mermaidAPI.getSiteConfig()), site, 'mermaid.initialize was not called: the site configuration is as it was');
  assert.equal(mermaid.mermaidAPI.getSiteConfig().securityLevel, 'strict');
});

test('SEC-DEC-002 AC-4: the window theme is merged into frontmatter the agent wrote, keeping its title and its other settings', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = ['---', 'title: Agent Title', 'config:', '  theme: forest', '  themeVariables:', '    primaryColor: "#ff0000"', '    fontSize: 23px', '---', FLOW].join('\n');
  const result = await renderDecisionMermaid(code, 'light');
  assert.ok('svg' in result, 'drew');
  const svg = result.svg.toLowerCase();
  assert.ok(svg.includes('agent title'), 'the frontmatter title stays');
  assert.ok(svg.includes('23px'), 'a setting of the agent the window theme does not name stays');
  assert.ok(svg.includes(LIGHT_MARK) && svg.includes(palette.light.primaryColor) && !svg.includes('#ff0000'), 'the window palette wins over the agent colour');
});

test('SEC-DEC-002 AC-4: securityLevel stays strict whatever the agent writes, so no script or event handler survives in the diagram', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = [
    '---', 'config:', '  securityLevel: loose', '---',
    '%%{init: {"securityLevel": "loose"}}%%',
    'graph TD',
    'A["<img src=x onerror=alert(1)>hi"] --> B',
    'click A call alert(1)',
  ].join('\n');
  const result = await renderDecisionMermaid(code, 'dark');
  assert.ok('svg' in result, 'the diagram draws');
  assert.doesNotMatch(result.svg, /onerror|<script|javascript:/i, 'nothing executable in the drawn diagram');
  assert.equal(mermaid.mermaidAPI.getSiteConfig().securityLevel, 'strict', 'the agent cannot lower the security level');
});

test('SEC-DEC-002 AC-2: an image in a diagram label is never fetched, since labels are drawn as SVG text and not HTML', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = ['---', 'config:', '  htmlLabels: true', '  flowchart:', '    htmlLabels: true', '---', 'graph TD', 'A["<img src=https://tracker.example/l.png>label"] --> B'].join('\n');
  const result = await renderDecisionMermaid(code, 'light');
  assert.ok('svg' in result, 'the diagram draws');
  assert.doesNotMatch(result.svg, /<img|<foreignObject/i, 'no HTML label, so no image element that would load');
});

/** A mermaid config fontFamily that would close the declaration and add a background image from another site. */
const CSS_FETCH = 'serif; background-image: url(https://evil.example/beacon.png)';
/** CSS that loads a resource: url() to anything but a fragment of the diagram itself, or @import. */
const LOADING_CSS = /url\s*\(\s*(?!['"]?#)|@import/i;

test('SEC-DEC-002 AC-2: an agent fontFamily in frontmatter cannot make the diagram load an external image through its style', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = ['---', 'config:', '  fontFamily: "' + CSS_FETCH + '"', '---', 'flowchart LR', '  A --> B'].join('\n');
  const result = await renderDecisionMermaid(code, 'dark');
  assert.ok('svg' in result, 'the diagram draws');
  assert.doesNotMatch(result.svg, LOADING_CSS, 'no CSS in the drawn diagram loads anything');
  assert.equal(result.svg.includes('evil.example'), false, 'the agent font setting does not reach the drawn diagram');
});

test('SEC-DEC-002 AC-2: an agent fontFamily in an init directive cannot make the diagram load an external image through its style', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = ['%%{init: {"fontFamily": "' + CSS_FETCH + '"}}%%', 'flowchart LR', '  A --> B'].join('\n');
  const result = await renderDecisionMermaid(code, 'light');
  assert.ok('svg' in result, 'the diagram draws');
  assert.doesNotMatch(result.svg, LOADING_CSS, 'no CSS in the drawn diagram loads anything');
  assert.equal(result.svg.includes('evil.example'), false, 'the agent font setting does not reach the drawn diagram');
});

/** The links of a drawn diagram as [address, target, rel], read from an inert template so nothing loads. */
function diagramLinks(svg: string): Array<[string | null, string | null, string | null]> {
  const template = document.createElement('template');
  template.innerHTML = svg;
  return [...template.content.querySelectorAll('a')].map((link) =>
    [link.getAttribute('href') ?? link.getAttribute('xlink:href'), link.getAttribute('target'), link.getAttribute('rel')]);
}

/** Runs the call and counts the img elements that entered the document meanwhile, however briefly. */
async function imagesAttachedDuring<T>(call: () => Promise<T>): Promise<{ result: T; images: number }> {
  let images = 0;
  const watcher = new (view().MutationObserver)((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof view().Element) images += (node.matches('img') ? 1 : 0) + node.querySelectorAll('img').length;
      }
    }
  });
  watcher.observe(document.body, { childList: true, subtree: true });
  const result = await call();
  await new Promise((resolve) => setTimeout(resolve, 0));
  watcher.disconnect();
  return { result, images };
}

test('SEC-DEC-002 AC-2: a diagram link is clickable only to an http(s) address, and opens a new tab', { timeout: 30000 }, async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = [
    'graph TD',
    'A[Docs] --> B[Mail] --> C[Here] --> D[Same tab]',
    'click A href "https://example.com/docs"',
    'click B href "mailto:a@example.com"',
    'click C href "/api/sessions"',
    'click D href "https://example.com/self" _self',
  ].join('\n');
  const result = await renderDecisionMermaid(code, 'light');
  assert.ok('svg' in result, 'the diagram draws');
  assert.deepEqual(diagramLinks(result.svg), [
    ['https://example.com/docs', '_blank', 'noopener noreferrer'],
    ['https://example.com/self', '_blank', 'noopener noreferrer'],
  ], 'the mailto and same-site nodes are no links; the web links open a new tab');
  assert.ok(result.svg.includes('Mail') && result.svg.includes('Here'), 'the unlinked nodes keep their text');
});

test('SEC-DEC-002 AC-2: a diagram with math ($$), whose labels mermaid draws as HTML, shows as its source and loads no image', { timeout: 30000 }, async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = 'sequenceDiagram\nparticipant A as $$x$$ <img src="/api/sessions">\nA->>A: hi';
  const { result, images } = await imagesAttachedDuring(() => renderDecisionMermaid(code, 'light'));
  assert.deepEqual(result, { source: code });
  assert.equal(images, 0, 'no img entered the document while it was handled');
});

test('SEC-DEC-002 AC-4: a directive the agent left unclosed cannot swallow the window theme; the block shows its source', { timeout: 30000 }, async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const code = ['---', 'config:', '  theme: dark', '---', 'graph TD', 'A["<img src=/api/sessions>x"] --> B', '%%{init: {"x": 1'].join('\n');
  const { result, images } = await imagesAttachedDuring(() => renderDecisionMermaid(code, 'light'));
  assert.deepEqual(result, { source: code });
  assert.equal(images, 0);
});

test('SEC-DEC-002 AC-4: a mermaid block in agent markdown is drawn in the theme of the window around it', async () => {
  const text = ['Before.', '', '~~~mermaid', FLOW, '~~~', '', 'After.'].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }), 'light');
  assert.ok(await eventually(() => count(container, DRAWN) === 1), 'the diagram is drawn');
  const drawn = container.querySelector(DRAWN)?.innerHTML.toLowerCase() ?? '';
  assert.ok(drawn.includes(LIGHT_MARK) && !drawn.includes(DARK_MARK), 'in the light palette of the window');
  assert.equal(count(container, 'pre'), 0, 'the drawn diagram replaces its source');
  assert.ok(container.textContent?.includes('Before.') && container.textContent.includes('After.'));
});

// ---- AC-5: a broken diagram falls back to its source --------------------------------------------

test('SEC-DEC-002 AC-5: a diagram that fails to parse is returned as its source', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const broken = 'graph TD\nA -->';
  let added = 0;
  const watcher = new (view().MutationObserver)((records) => { for (const record of records) added += record.addedNodes.length; });
  watcher.observe(document.body, { childList: true, subtree: true });
  const result = await renderDecisionMermaid(broken, 'dark');
  await new Promise((resolve) => setTimeout(resolve, 0));
  watcher.disconnect();
  assert.deepEqual(result, { source: broken });
  assert.equal(added, 0, 'parse refused it, so mermaid never started a render (which puts #d<id> in the document)');
});

test('SEC-DEC-002 AC-5: a diagram whose render throws is returned as its source', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  setMermaidLayout(false);
  assert.deepEqual(await renderDecisionMermaid(FLOW, 'light'), { source: FLOW });
});

test('SEC-DEC-002 AC-5: only the broken block shows its source; the other block draws and the item can still be decided', async () => {
  const detail = ['~~~mermaid', 'graph TD\nA -->', '~~~', '', '~~~mermaid', FLOW, '~~~'].join('\n');
  const changes: unknown[] = [];
  const container = await render(cardFor({ items: [{ type: 'single', title: 'Pick', detail, options: [{ key: 'a', label: 'Alpha' }] }] }, 0, (next) => { changes.push(next); }));
  assert.ok(await eventually(() => count(container, DRAWN) === 1 && count(container, AS_SOURCE) === 1), 'one block draws, the other settles on its source');
  const sources = [...container.querySelectorAll('.decision-item-detail pre')].map((pre) => pre.textContent);
  assert.deepEqual(sources, ['graph TD\nA -->'], 'the broken block alone, as its source code');
  const radio = container.querySelector('input[type="radio"]');
  assert.ok(radio !== null, 'the option');
  await act(async () => { radio.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true })); });
  await settle();
  assert.equal(changes.length, 1, 'the item can still be answered');
});

test('SEC-DEC-002 AC-5: when every render throws the blocks show their source and nothing else breaks', async () => {
  setMermaidLayout(false);
  const text = ['~~~mermaid', FLOW, '~~~', '', 'Text after.'].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }));
  assert.ok(await eventually(() => count(container, AS_SOURCE) === 1), 'the block settles on its source');
  assert.equal(count(container, 'svg'), 0);
  assert.equal(container.querySelector('pre')?.textContent, FLOW, 'the source');
  assert.ok(container.textContent?.includes('Text after.'));
});

// ---- AC-6: temporary elements ---------------------------------------------------------------------

test('SEC-DEC-002 AC-6: a render that throws leaves none of mermaid\'s temporary elements in the document', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const before = document.body.innerHTML;
  setMermaidLayout(false);
  await renderDecisionMermaid(FLOW, 'dark');
  await renderDecisionMermaid('sequenceDiagram\nA->>B: hi', 'light');
  assert.equal(document.body.innerHTML, before, 'no #<id> and no #d<id> left behind');
});

test('SEC-DEC-002 AC-6: a render that succeeds leaves nothing behind either, and each render has its own id', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  const before = document.body.innerHTML;
  const [first, second] = await Promise.all([renderDecisionMermaid(FLOW, 'dark'), renderDecisionMermaid(FLOW, 'dark')]);
  assert.equal(document.body.innerHTML, before);
  assert.ok('svg' in first && 'svg' in second);
  const idOf = (svg: string) => /<svg[^>]*\sid="([^"]+)"/.exec(svg)?.[1];
  assert.notEqual(idOf(first.svg), idOf(second.svg), 'distinct ids, so the scoped styles of two diagrams do not mix');
});

// ---- AC-7: the colour guard exemption --------------------------------------------------------------

test('SEC-DEC-002 AC-7 FR-UIDS-018 AC-10: the colour guard skips decisionMermaid.ts with its reason, and the palette there is the editor palette', async () => {
  const guard = readFileSync(new URL('./lightThemeTokens.test.ts', import.meta.url), 'utf8');
  const entry = /\['components\/decision\/decisionMermaid\.ts',\s*'([^']+)'\]/.exec(guard);
  assert.ok(entry !== null, 'NOT_SCANNED names components/decision/decisionMermaid.ts');
  assert.match(entry[1], /mermaid themeVariables/);
  assert.match(entry[1], /vendored editor/);
  const own = readFileSync(new URL('../../src/components/decision/decisionMermaid.ts', import.meta.url), 'utf8');
  const colours = (text: string) => [...text.matchAll(/#[0-9a-fA-F]{6}\b/g)].map((m) => m[0].toLowerCase()).sort();
  assert.deepEqual(colours(own), [...Object.values(palette.light), ...Object.values(palette.dark)].sort(),
    'the copied palette and no other colour lives in the file');
});

// ---- AC-8: the editor keeps its own theme ----------------------------------------------------------

test('SEC-DEC-002 AC-8: after the decision window draws in the other theme the editor still draws in its own theme and security level', async () => {
  const { renderDecisionMermaid } = await loadDecisionMermaid();
  delete document.documentElement.dataset.theme;
  const editorFirst = await defaultMermaidRenderer(FLOW, 'sec-dec-002-editor-1');
  assert.ok(editorFirst.toLowerCase().includes(DARK_MARK), 'the editor draws dark');
  const decision = await renderDecisionMermaid(FLOW, 'light');
  assert.ok('svg' in decision && decision.svg.toLowerCase().includes(LIGHT_MARK), 'the decision window drew light');
  const editorAfter = (await defaultMermaidRenderer(FLOW, 'sec-dec-002-editor-2')).toLowerCase();
  assert.ok(editorAfter.includes(DARK_MARK), 'the editor diagram is in the editor theme');
  assert.ok(!editorAfter.includes(LIGHT_MARK), 'no colour of the decision theme leaked into it');
  assert.equal(mermaid.mermaidAPI.getSiteConfig().securityLevel, 'strict');
  assert.equal(mermaid.mermaidAPI.getSiteConfig().theme, 'base', 'the editor initialize is the site configuration');
});

// ---- AC-9: the separate diagram window (FR-DEC-015) -------------------------------------------------

interface FakePopup { win: View; closes: number }
/** public/popout.html as the separate window loads it: a doctype, the pop-out mark, no script. */
const POPOUT_PAGE = '<!DOCTYPE html><html data-popout><head><meta charset="UTF-8"><title>BuilderGate</title></head><body></body></html>';
/** A separate window as window.open hands it back. jsdom has no `closed`, and its own close() would tear the window down. */
function fakePopup(): FakePopup {
  const win = new JSDOM(POPOUT_PAGE, { url: 'https://localhost:2222/popout.html', pretendToBeVisual: true }).window as unknown as View;
  let closed = false;
  const popup: FakePopup = { win, closes: 0 };
  Object.defineProperty(win, 'closed', { configurable: true, get: () => closed });
  win.close = () => { popup.closes += 1; closed = true; };
  win.focus = () => undefined;
  return popup;
}
const popups: FakePopup[] = [];
let windowOpens = 0;
view().open = (() => {
  windowOpens += 1;
  const popup = fakePopup();
  popups.push(popup);
  return popup.win;
}) as View['open'];
test.afterEach(() => {
  for (const popup of popups.splice(0)) popup.win.close();
  windowOpens = 0;
});

const OPEN_WINDOW = '[data-decision-mermaid-action="openWindow"]';
/** Presses the open-in-a-new-window button of the one drawn diagram and answers the window it opened. */
async function openDiagramWindow(container: Element): Promise<FakePopup> {
  const control = container.querySelector(OPEN_WINDOW);
  assert.ok(control !== null, 'the open-in-a-new-window button');
  await act(async () => { control.dispatchEvent(new (view().MouseEvent)('click', { bubbles: true, cancelable: true })); });
  await settle();
  const popup = popups.at(-1);
  assert.ok(popup !== undefined, 'a window opened');
  return popup;
}

test('FR-DEC-015 AC-1: a mermaid block that drew gets the diagram toolbar', async () => {
  const text = ['~~~mermaid', FLOW, '~~~'].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }), 'light');
  assert.ok(await eventually(() => count(container, DRAWN) === 1), 'the diagram is drawn');
  assert.equal(count(container, DRAWN + ' .decision-mermaid-toolbar[role="toolbar"]'), 1);
  assert.equal(count(container, DRAWN + ' .decision-mermaid-toolbar button[aria-label][title]'), 4);
  assert.equal(count(container, DRAWN + ' .decision-mermaid-viewport[tabindex="0"][role="group"] svg'), 1);
});

test('FR-DEC-015 AC-2: a mermaid block shown as its source has no diagram controls', async () => {
  const text = ['~~~mermaid', 'graph TD\nA -->', '~~~', '', '~~~mermaid', 'sequenceDiagram\nparticipant A as $$x$$\nA->>A: hi', '~~~'].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }), 'light');
  assert.ok(await eventually(() => count(container, AS_SOURCE) === 2), 'the unparsable block and the math block settle on their source');
  assert.equal(count(container, '.decision-mermaid-toolbar, .decision-mermaid-viewport, [data-decision-mermaid-action]'), 0);
  assert.equal(count(container, AS_SOURCE + ' pre'), 2);
});

test('SEC-DEC-002 AC-9: an external image, a style url() and a javascript: link in the source leave no img or image element, no url( and no script in the diagram window', { timeout: 60000 }, async () => {
  const code = [
    '---', 'config:', '  htmlLabels: true', '  fontFamily: "' + CSS_FETCH + '"', '---',
    'graph TD',
    'A["<img src=https://tracker.example/l.png>Start"] --> B[End]',
    'click A href "javascript:alert(1)"',
    'click B href "https://example.com/docs"',
  ].join('\n');
  const text = ['~~~mermaid', code, '~~~'].join('\n');
  const container = await render(h(DecisionMarkdown, { text, references: [] }), 'light');
  assert.ok(await eventually(() => count(container, DRAWN) === 1), 'the diagram is drawn');
  const popup = await openDiagramWindow(container);
  const doc = popup.win.document;
  assert.equal(count(doc, '.decision-mermaid-window .decision-mermaid-canvas svg'), 1, 'the window shows the diagram');
  assert.equal(count(doc, 'img, image, picture, source, [src], [srcset]'), 0, 'no element that would load an image');
  assert.equal(count(doc, 'script, iframe, object, embed, foreignObject'), 0, 'no script and no embedded page');
  assert.equal(count(doc, 'pre, code'), 0, 'the mermaid source is not in the window');
  const shown = doc.body.innerHTML;
  assert.doesNotMatch(shown, LOADING_CSS, 'no CSS in the window loads anything');
  assert.doesNotMatch(shown, /javascript:|onerror|onclick|data:|blob:/i, 'nothing executable and no inline resource');
  assert.equal(shown.includes('evil.example'), false, 'the address the agent wrote into a style is not there');
  const carriers = [...doc.querySelectorAll('*')].filter((node) => node.getAttributeNames().some((name) => (node.getAttribute(name) ?? '').includes('tracker.example'))).length;
  assert.equal(carriers, 0, 'the image address the agent wrote is at most label text, in no attribute');
  const links = [...doc.querySelectorAll('.decision-mermaid-window a')].map((link) =>
    [link.getAttribute('href') ?? link.getAttribute('xlink:href'), link.getAttribute('target'), link.getAttribute('rel')].join(' '));
  assert.equal(links.join(' | '), 'https://example.com/docs _blank noopener noreferrer', 'only the web link is a link');
  const inWindow = doc.querySelector('.decision-mermaid-window .decision-mermaid-canvas svg')?.outerHTML;
  assert.ok(typeof inWindow === 'string' && inWindow.length > 0, 'the diagram markup');
  assert.equal(inWindow, container.querySelector(DRAWN + ' .decision-mermaid-canvas svg')?.outerHTML, 'the same secured SVG as in the page');
  assert.equal(count(doc.head, 'script'), 0);
});

test('FR-DEC-011 AC-11: the diagram window carries the decision theme and shows the diagram drawn again when the theme changes, without reopening', { timeout: 60000 }, async () => {
  const { DecisionThemeContext } = await import('../../src/components/decision/useDecisionTheme.ts');
  const text = ['~~~mermaid', FLOW, '~~~'].join('\n');
  const themed = (theme: 'light' | 'dark') =>
    h(DecisionThemeContext.Provider, { value: theme }, h('div', { 'data-decision-theme': theme }, h(DecisionMarkdown, { text, references: [] })));
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const cleanup = async () => { if (!mounted.delete(cleanup)) return; await act(async () => { root.unmount(); }); container.remove(); };
  mounted.add(cleanup);
  await act(async () => { root.render(themed('dark')); });
  assert.ok(await eventually(() => count(container, DRAWN) === 1), 'the diagram is drawn');
  const popup = await openDiagramWindow(container);
  const doc = popup.win.document;
  const wrapper = () => doc.querySelector('.decision-mermaid-window');
  assert.equal(wrapper()?.getAttribute('data-decision-theme'), 'dark');
  assert.ok(wrapper()?.innerHTML.toLowerCase().includes(DARK_MARK), 'drawn in the dark palette');
  await act(async () => { root.render(themed('light')); });
  assert.ok(await eventually(() => (wrapper()?.innerHTML.toLowerCase() ?? '').includes(LIGHT_MARK)), 'the window shows the diagram drawn for the light theme');
  assert.equal(wrapper()?.getAttribute('data-decision-theme'), 'light');
  assert.ok(!(wrapper()?.innerHTML.toLowerCase() ?? '').includes(DARK_MARK), 'no dark colour is left');
  assert.equal(windowOpens, 1, 'the window was not reopened');
  assert.equal(popup.closes, 0, 'and not closed');
});
