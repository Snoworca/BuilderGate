# Architecture fit — 2026-12-05.BuilderGate.decision-followup

Read-only investigation at HEAD `1ccc45a7`. Inputs: PRD-1..PRD-10, issues #355–#358, bug-repro.json. Details: `intent.json`, `code_context.json`, `existing_srs_context.json`.

## Fit per issue

| Issue | Layer | Fits where | New structure |
|---|---|---|---|
| #355 | MCP tool layer (server) | `McpToolService.ts`: `handleMessageSend` result, `toolDescription`, `MCP_SERVER_INSTRUCTIONS` | None. Text only; delivery mode and gateway unchanged. |
| #356 | Decision window (frontend) | `MermaidBlock` in `DecisionMarkdown.tsx` wraps the SVG that `renderDecisionMermaid` already secured | One pure model (`decisionMermaidView.ts`) and one component (`DecisionMermaidViewer.tsx`). The new window reuses the pop-out page and helpers (`/popout.html`, `preparePopupDocument`, `OwnerDocumentContext`) through a React portal. No new sanitiser, no new dependency. |
| #357 | Decision server + window | `DecisionService.checkDraft`, `decisionRequestValidation.fitMarkdownShape`, `DecisionExplanationThread`, `DecisionSummary`, `DecisionItemCard`, `.gitignore` | One shared code-point length helper in `decisionModel.ts`. The hold-reason label table is exported from `DecisionDeliveryBanner.tsx`, not copied. |
| #358 | Styles; server test runner | `UsageLimits.css` token; `test-runner.ts` clock freeze | None. |

## Constraints that shape the work

- **Consumer manifest.** `McpToolService.ts` and `server/src/index.ts` are hash-pinned. #355 edits `McpToolService.ts`, so the manifest is resealed with `tools/wave3/terminal-resource-consumer-manifest-reseal.ts`. The reseal runs once, after the last edit to that file and right before the commit. Run the dry run first, then `npm run check:consumer-manifest`. Keep `index.ts` unchanged; the default `paste` delivery stays.
- **Sealed `WsRouter.ts`.** No clock parameter can be added. #358-2 swaps `Date.now` inside the tests and restores it in `finally`. The 3 s refusal of stale queued input is designed behaviour and stays.
- **Instruction length.** The instructions measure about 2,107 characters, and about 2,450 with a realistic alias suffix. The limit is 4,096, so one more sentence fits. `McpServerInstructionsLength.test.ts` keeps guarding it.
- **Colour and style guards.** Viewer CSS uses tokens only (`lightThemeTokens.test.ts`). Every new `decision-*` class needs a rule (`decisionStyleCoverage.test.ts`). Viewer colours do not go in `decisionMermaid.ts`; it is the one `NOT_SCANNED` exception.
- **i18n.** New `decision.mermaid.*` and `apiError.DECISION_TEXT_TOO_LONG` keys go into both catalogs. No `t()` call at module load. No Korean in `src` literals.
- **Vendored editor.** `frontend/src/editor/**` is not edited (PRD-7, FR-MDE-005). The editor preview mermaid could get zoom only by editing `core/mermaid-render.ts` or by wrapping its widget DOM from outside. This run reports that and does neither.
- **Security of the diagram window.** It is same-origin and runs no script of its own. The opener draws its DOM, and the only diagram content is the SVG that `secureDiagram` already cleaned (no images, inert `url()`, http(s) links only).

## Ordering and shared files (`--serial`)

`DecisionWindow.css` and both locale catalogs are shared by #356 and #357. With one wave at a time, conflicts can only be textual. Suggested order: #358 (small; turns the known red test green, so the baseline is clean), #355, #357, #356. Run the reseal at the end of the #355 wave. The #355 reproduction test is untracked today and has no skip marks.

## Verification surfaces

- Server: `npx tsx --test` on `McpMessageSendReplyWait.test.ts`, `McpServerInstructionsLength.test.ts`, `src/services/decision/*.test.ts`, `McpDecisionTools.test.ts`, `decisionRoutes.test.ts`; the monolithic runner for #358-2.
- Frontend: the decision unit glob, plus `lightThemeTokens.test.ts` and `i18nGuards.test.ts`.
- Release: `npm run test:release-pipeline`, which includes the manifest check.
- 2222 verification server: the #357 hold reason and preview; the #356 controls and new window at 1280 px and 390 px. Use MCP port 23333 and never 3333/3334.
- Run memory rule: no `assert.equal` or `deepEqual` on DOM nodes.
