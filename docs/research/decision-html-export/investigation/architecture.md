# Architecture options — decision request as one HTML file (#360)

Investigated 2026-12-05 on `kiwi/orch/2026-12-05.BuilderGate.decision-html-export/integration` (7ec13bf8). Read-only; nothing was built or run.
Inputs: PRD `docs/prd/2026-12-05.decision-html-export.prd.md` (items a–l of the mock-up are confirmed), mock-up `docs/design/2026-12-05.decision-html-download.html`, SRS `docs/spec/55.decision-request.srs.md`. Facts and symbols are in `code_context.json`.

## 1. Facts that shape the design

1. The server already parses agent markdown: `decisionRequestValidation.ts` imports `fromMarkdown` (`mdast-util-from-markdown`, with `micromark`). It has no GFM extension and no HTML serializer. `react-markdown` in the window uses the same parser underneath, plus `remark-gfm`.
2. Mermaid runs only in a browser. `renderDecisionMermaid` returns the secured SVG; `secureDiagram` is private and needs a DOM. The secured SVG is **not cached**: it lives in `MermaidBlock` state and in the DOM, and a collapsed card or closed reference has none.
3. A request body never changes after `register`; `doc_hash` is the sha256 of the verbatim body. "Changed since export" can only mean another id (superseded/replaced), another status, or another server.
4. No column records who decided, and `decision_answers.via` is a CHECK-constrained enum.
5. `saveDraft` + `submit` already are "fill, preview, then 결정하기". `checkDraft`/`checkDecision` are the one validator.
6. MCP decision tools are declared in `McpDecisionTools.ts` by a name tuple; `McpToolService.ts` and `McpFederation.ts` pick new names up without edits. `index.ts` and `McpToolService.ts` are hash-pinned by the consumer manifest.
7. `buildergate.editor.open_html` already saves agent files to `.buildergate/mcp-docs/` in the session folder and returns the absolute path, but its writer refuses content above `maxFileSize` (default 1 MiB).
8. MCP request bodies are capped at 1 MiB (`MAX_MCP_REQUEST_BODY_BYTES`); REST JSON bodies at about 6.3 MiB by default (`requestBodyLimitBytes`).

## 2. Designs

### A. Server generator; markdown rendered on the server; the browser sends secured SVGs (recommended)

- **New pure module** `server/src/services/decision/decisionExportHtml.ts`: `buildDecisionExportHtml({record, request, explanations, senderDraft, theme, lang, savedAt, diagrams}) -> {html, bytes, diagrams: {drawn, asSource}}`. No I/O, no clock, no DOM: unit-testable as a string function.
- **Markdown**: `fromMarkdown(text, {extensions:[gfm()], mdastExtensions:[gfmFromMarkdown()]})` then a small own mdast-to-HTML serializer (about 150 lines) that mirrors `DecisionMarkdown.tsx`: every text escaped; `html` nodes emitted as escaped text; links kept only when `^https?://` with `target=_blank rel="noopener noreferrer"`, else a span; images as label + alt + address text; `code` with lang `mermaid` replaced by the supplied SVG or by `<pre><code>` source; reference keys as a `<button>` + hidden panel (the split rule of `splitReferenceText` ported or shared). A direct `micromark()` HTML output cannot do the last four, so the AST route is needed.
- **Diagrams**: the export button calls `renderDecisionMermaid(code, theme)` for every mermaid fence of the request (background, item details, reference bodies, explanation answers), drawn or not, and POSTs `{theme, uiLang, diagrams:[{sha256OfSource, svg}]}`. The server matches by the sha256 of the fence source it finds itself; an unmatched or refused diagram becomes source text and is counted in the answer. The MCP path sends no diagrams, so every diagram is source text and the answer says so (PRD-10).
- **Routes**: `POST /api/decisions/:id/export` (JWT) answers `text/html` with `Content-Disposition`; the browser saves it through a Blob link, or `navigator.share({files})` on phones. No `DownloadTokenStore`: the POST response is the file.
- **MCP**: `buildergate.decision.export {id, lang?}` calls the same builder and hands the HTML to an injected `DecisionExportWriter` (interface owned by the decision module) that writes into the **caller** session folder under `.buildergate/mcp-docs/DR-<n>-<title>.html` and returns `{path, fileName, bytes, documentHash, diagrams, warning}`.
- **Reuse**: `DecisionService.get`/`explanations`, `decisionBodyHash`, `DECISION_TERMINAL_FRAME` pattern for fixed strings, `decisionTerminalLang`, `renderDecisionMermaid`, `decisionModel` rules (as the reference for the form script), `docFileName` slug rule.
- **New dependencies**: `micromark-extension-gfm` and `mdast-util-gfm` in `server/package.json` (both already resolved in the frontend tree through `remark-gfm`; same author as the parser already used). Zero-dependency variant: skip them and lose tables, strikethrough and bare-URL links in the file, which breaks parity with the window (the request tool advertises "GFM tables"). Not recommended.
- **Cost**: the serializer and the reference-chip rule exist twice (React components in the browser, serializer on the server). A parity test with shared fixtures (same markdown through `DecisionMarkdown` under jsdom and through the serializer, compared on text content, link targets, absence of `img`/`script`) keeps them together.

### B. Browser generates the whole file; the server stores what the browser sent

- The button renders the form body with `react-dom/server` `renderToStaticMarkup` over a static variant of the decision components and saves the file itself. For MCP, the server would need an open screen to ask (`decisions:changed`-style request, wait for an upload).
- **Reuse**: highest for markup; zero new server dependencies.
- **Breaks**: PRD-4 and PRD-10. An agent export with no screen open cannot produce a file; with a screen open it becomes a cross-device round trip with timeouts. The server would also store browser-built HTML it cannot check. The components carry interactive state (`useState`, popout viewers) that a static render has to strip.
- Verdict: rejected; kept only as the reason A exists.

### C. Server embeds the request JSON; the file renders markdown itself with an inlined parser

- The file is a fixed shell: CSS + a bundled script (markdown parser + form code) + the request as JSON; the script renders on open.
- **Reuse**: one renderer for browser and MCP; no server serializer.
- **Breaks**: PRD-8 ("static HTML before export; the file's script does not interpret the text"). Needs a build step that bundles a parser into a server-shipped string (new build pipeline stage in a repository where builds are already fragile), adds 40–100 KB to every file, and moves the sanitising boundary into code that runs on the receiver's machine. Mermaid still cannot be bundled (several MB), so diagrams need the SVG path of A anyway.
- Verdict: rejected.

## 3. Recommendation: A, with these fixed points

### 3.1 File layout

```
<!doctype html><html lang="{ui lang}" data-decision-theme="{light|dark}">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-{hash of the fixed script}'; img-src data:; base-uri 'none'; form-action 'none'">
<style>…fixed CSS, tokens of one theme, print rule…</style>
<body>…static HTML: notice, header, background, item fieldsets with real input/label, sender's choice marks, Q&A, name field, buttons, footer…
<script type="application/json" id="bgdr-request">…export manifest JSON…</script>
<script>…fixed form code…</script>
```

- The inline script is a **constant** of the server build. Its sha256 goes into the CSP, so an injected second script cannot run even if an escape bug existed. No `connect-src`, no fonts, no external image.
- The manifest in the non-executing script tag holds only what the form code needs: `{v, id, hash, title, lang, savedAt, items:[{no, key, type, min, max, maxLength, allowOther, options:[{key,label}]}], labels}`. It is serialized with `<`, `>`, `&`, U+2028 and U+2029 written as `\uXXXX`, so `</script>` in agent text cannot close the tag.
- The form code never writes agent text with `innerHTML`; it only reads inputs, builds text and sets `textContent`.
- A decided/closed request exports with the inputs `disabled` and filled and no result buttons (archive file).
- The sender's draft is shown as a "sender's choice" mark and a read-only memo; the form starts empty (PRD-5, FR-DEC-003 AC-7).

### 3.2 Result format

Human-readable summary, a fixed separator line, then one machine line:

```
BGDR1:<base64url of UTF-8 JSON>
{"v":1,"id":"DR-0042","hash":"<doc_hash, 64 hex>","by":"<name>","at":"<ISO time of the file's clock>","lang":"ko",
 "answers":[{"itemNo":1,"selectedOptionKeys":["a"],"otherText":null,"text":null,"note":"…","via":"user"}],"overallNote":null}
```

- `BGDR1` carries the schema version in the prefix; an unknown `BGDRn` is refused with its own reason.
- The importer finds the last `BGDR\d+:[A-Za-z0-9_-]+` in the pasted text or file after removing whitespace inside the token, so greetings, line wraps and quoting marks do not matter. base64url has no `+ / =`, which messengers do not mangle.
- Limits: result text at most 64 KiB (UTF-8 bytes) before decoding; decoded JSON at most 64 KiB; name 1–80 code points after trim; `answers` at most `form_types.length`. Everything after that goes through `checkDecision` (option keys, form types, note 2,000, text `maxLength` in code points, multiple min).
- Only the machine line is trusted as data; the human summary is never parsed and never shown as markup.

### 3.3 Import and "who decided"

- `DecisionService.checkImportedResult(id, text) -> {ok, decidedBy, decidedAt, answers, checks}` or a failure: `DECISION_RESULT_UNREADABLE` (400), `DECISION_RESULT_OTHER_REQUEST` (409, carries the other id), `DECISION_RESULT_STALE` (409, hash differs), `DECISION_RESULT_TOO_LARGE` (413); a request that is not pending answers the existing `DECISION_STATE_CONFLICT`; bad answers answer the existing `DECISION_ANSWER_INVALID` / `DECISION_NOTE_TOO_LONG` / `DECISION_TEXT_TOO_LONG`.
- `POST /api/decisions/:id/import` (JWT) validates and **stages**: one staged result per request (new table `decision_imports` or columns on the row; schema version 3), last one wins, `decisions:changed` is broadcast. It writes no answer.
- `buildergate.decision.import {id, result}` (scope `mcp:decisions.write`) calls the same method with `stagedBy` = the caller session. It can only stage. The tool answer is `{staged:true, decidedBy, checks}` and never the answers' effect.
- The window shows a staged result as "a result waiting for your confirmation" with the preview of the mock-up; "fill with this" copies the answers into `choices` and saves the draft with `decidedBy` (`PUT /:id/draft` gains an optional `importedFrom` marker); the normal summary then shows the server `previewText`, and 결정하기 is the unchanged `submit`.
- The decider is stored on the request row at fill time (`decided_by_name`, `decided_by_source = 'file'`, `imported_by`). The user may still change answers after filling. Proposed rule: while the submitted answers equal the staged ones the result text reads "decided by <name> (result received as a file, imported by <user>)"; when they differ it reads "based on a result from <name>, changed by <user>". `formatDecisionResult` gets the line from `DecisionResultSource`; the name passes `sanitizeTerminalText`. This rule is an open question in `intent.json` (Q6).

### 3.4 MCP export path the agent can read

- Target: `<caller session cwd>/.buildergate/mcp-docs/DR-<n>-<title>.html` (title cut at 40 characters, characters not allowed in file names and spaces replaced by `-`), overwritten on a repeat export of the same request.
- The writer is injected into `McpDecisionControl` (`exportWriter(sessionKey, fileName, html) -> absolute path`) and implemented in `index.ts` over the file API path rules. It needs its own 5 MB bound because `writeEditorFile` stops at `maxFileSize` (1 MiB default).
- The answer repeats the warning of the menu: the file holds the whole request.
- A caller without a live session (compacted agent whose tab closed) has no folder: answer `DECISION_EXPORT_NO_FOLDER` rather than writing under `server/data`.

### 3.5 Limits

| What | Limit | Where checked |
|---|---|---|
| exported file | 5 MiB of UTF-8 | builder result, before answering or writing; refusal `DECISION_EXPORT_TOO_LARGE` |
| one supplied SVG | 1 MiB, at most as many as the request has mermaid fences (`DECISION_REQUEST_LIMITS.mermaidBlocks` = 10 per request, plus those of explanation answers) | export route; an oversized one becomes source text |
| export POST body | existing `requestBodyLimitBytes` (about 6.3 MiB default) | existing middleware |
| result text | 64 KiB | import route and tool, before decoding |
| MCP import request | 1 MiB (`MAX_MCP_REQUEST_BODY_BYTES`) | existing boundary |

### 3.6 Security checks on browser-supplied SVG

The browser is the authenticated user, yet the file leaves the machine, so the server re-checks cheaply without a DOM: refuse (fall back to source) an SVG string that contains `<script`, `<foreignObject`, `<image`, `<img`, `<iframe`, `<object`, `<embed`, an ` on[a-z]+=` attribute, `javascript:`, `@import`, or `url(` not followed by `#`. The CSP is the second layer (`img-src data:` only, no `connect-src`). This is a refusal list on top of `secureDiagram`, not a second sanitiser that rewrites.

## 4. Guards and tests that will react

| Guard | Why it reacts | What to do |
|---|---|---|
| `tools/wave3/terminal-resource-consumer-manifest.test.mjs` (`npm run check:consumer-manifest`, inside `test:release-pipeline`) | `server/src/index.ts` is hash-pinned and must change (route options, export writer in `decisionControl`). `McpToolService.ts` changes only if `decisionRequesterOf`/deps change | Edit, then reseal with `tools/wave3/terminal-resource-consumer-manifest-reseal.ts` as the last step before the commit; read the dry-run lines |
| `server/src/services/TerminalResourcePolicy.test.ts` (inventory, `unregisteredCallSites`) | Scans all of `server/src` and `frontend/src`; reacts to `maxEntries`-like names and `resourceLimits.*` reads | New code reads no `resourceLimits.*` and avoids option names such as `maxEntries`/`maxBytes` that the AST matcher knows; run this file once |
| `server/src/services/McpServerInstructionsLength.test.ts` | 4,096 characters | Add no sentence to `MCP_SERVER_INSTRUCTIONS`; put usage in the tool descriptions and `mcp-skills/decision-request/SKILL.md` (which `OPS-DEC-001` ships) |
| `frontend/tests/unit/apiErrorMessages.test.ts` + `API_ERROR_KEYS` | Derives codes from the `FAILURE_STATUS` text of `decisionRoutes.ts` | Every new failure code gets a table row and `apiError.<CODE>` in en and ko |
| `frontend/tests/unit/i18nGuards.test.ts` | Key sync, dead keys, Hangul in `src` literals, `t()` at module load | New menu/preview strings through the catalogs; fixed strings of the file live in a server ko/en table, not in `frontend/src` |
| `frontend/tests/unit/decisionStyleCoverage.test.ts` | Every `decision-*` class in `components/decision/*.tsx` needs a rule in `DecisionWindow.css` | Add rules for the button, menu, import panel |
| `frontend/tests/unit/lightThemeTokens.test.ts` and `decisionLightTheme.test.ts` | Colour literals in frontend sources; contrast of the light window | New CSS uses tokens. The file's CSS is a server string with literal colours: outside the frontend scan, so it needs its own contrast test against the values of design §3.6 (NFR-DEC-001) |
| `frontend/package.json` `test:unit:decision` and `frontend/tsconfig.test.json` | The script lists files; an unlisted test never runs or is not type-checked | Add each new `decision*.test.ts` to both |
| `McpDecisionTools.test.ts`, `McpSecurity*.test.ts`, `McpFederation` tests | Tool list, scopes, LOCAL_ONLY, audit by id | New names in `MCP_DECISION_TOOL_NAMES`; `REQUIRED_SCOPE`; `AUDITED_BY_ID`; audit never carries the result text or the name |
| `decisionDatabase.test.ts` | Schema version 2 is asserted (DR-DEC-001 AC-10) | Version 3 step + upgrade test |
| `server/tools/packaged-import-meta-guard.test.mjs` / build copy steps | New server dependency and any asset read at run time | Keep CSS and the form script as TypeScript string constants, not files read through `import.meta.url` |

## 5. Risks

1. **Renderer drift**: two markdown renderers. Mitigation: shared fixture parity test; the serializer refuses unknown node types by emitting escaped text.
2. **Form-rule drift**: the form script is a third copy of the answer rules. Mitigation: the server import check is the judge; a jsdom test runs the fixed script against the same cases as `decisionModel.test.ts`.
3. **Sealed file**: `index.ts` edit forces a reseal; a reseal on a moving tree is the known trap.
4. **Identity**: the name is text. The UI and the terminal text must say "name written in the file, not verified".
5. **Self-decision by an agent**: `decision.import` stages only; the test must prove that no MCP call sequence changes `status` or writes revision ≥ 1.
6. **Path readability**: a Windows server with a WSL agent returns a Windows path. Return the absolute path as the server sees it plus the path relative to the session folder.
7. **Phone**: `navigator.share` with files needs a user gesture and is absent on desktop Firefox; fall back to the Blob download.
