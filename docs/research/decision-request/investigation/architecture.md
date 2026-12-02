# Decision Request — Architecture Fit and Boundary Review

- Run: 2026-12-02.BuilderGate.decision-request (read-only investigation; no code, SRS or docs changed)
- Base: integration branch at `00f71e96` (code identical to `f16a2c05` for the files cited)
- Inputs: PRD `docs/prd/2026-12-02.decision-request.prd.md` (approved), design `docs/design/2026-12-02.decision-request.html`, issues #339–#349, prior-tech-research.md, prior-ux-research.md
- Line numbers are from this commit and will drift. Prefer the symbol names.
- Companion file: `existing_srs_context.json` (SRS matches, relations, new-scope proposal).

## 1. Verdict

The feature fits the existing "one service + REST window + MCP tool module" shape (todo, loop, memory) without a new layer. Nothing requires editing sealed sources (`WsRouter.ts`) or `SessionManager.ts`. The real risks are not missing seams but **duplicated responsibility** in four places (terminal paste factory, paste queue, mermaid init, theme scoping) and **two boundary hazards** (the vendored editor tree and the messenger module's paste helper). Each has a cheap fix if decided before wave decomposition.

## 2. Where each part sits

| Part | Existing seam it uses (verified) | New code | Fit |
|---|---|---|---|
| Storage | `utils/nodeSqlite.ts` (`inTransaction`), `memory/memoryDatabase.ts` `openMemoryDatabase` (:111; never throws, `user_version`, WAL, `busy_timeout 2000` :134-148) | `services/decisions/decisionDatabase.ts` opening `data/decisions.db` | Good. Separate file is correct: `memory.db` is tied to `memory.enabled` (FR-MEM-023) and a search worker. |
| Assembly | `memory/memoryFeature.ts` (open → service → MCP control → broadcast; feature off on failure) | `services/decisions/decisionFeature.ts` | Good. Mirror it; do not add a third assembly style. |
| Service | Todo/Loop/Memory: service owns rules, REST + MCP are thin | `DecisionService` (register, draft, submit, cancel, dismiss, explain, list, get) | Good. Both REST and MCP must call it; no rule in routes or tool module. |
| MCP tools | `McpTodoTools.ts` pattern (names, schemas `additionalProperties:false`, `REQUIRED_SCOPE`, `isMcpXxxTool`, `callMcpXxxTool` returning `{ok:false,code}`); 4 registration points in `McpToolService.ts` (import :53-75, names :274-276, schemas :443, dispatch :964-988, descriptions :3146) | `McpDecisionTools.ts` | Good. Audit like memory (:976-981, OBS-MEM-001): ids only. |
| Scopes | `DEFAULT_MCP_SCOPES` / `FIXED_MCP_ACCESS_KEY_SCOPES` (`McpSecurityContract.ts`:90-135) | `mcp:decisions.read/write` in DEFAULT only | Good; follows SEC-MEM-002. Collides with the "exactly" wording of SEC-MCP-004 AC-2 (see JSON). |
| Federation | `LOCAL_ONLY_TOOLS` (`McpFederation.ts`:29-41) | add decision tool names | Good; FR-MCP-022 AC-6 wording is already stale (room/memory/rename_self are local-only too). |
| Caller identity | `mcpCallerSession.ts` → `actor.sessionKey` (FR-MCP-026/025) | none | Good. Reject unbound callers (`actor.sessionKey` empty), like SEC-MEM-002 AC-4 `UNBOUND_ACTOR`. |
| Notify | `WsRouter.broadcastAll` via `app.get('wsRouter')` in `index.ts` (:528, :1695, :1702) | `decisions:changed` | Good; call only, never edit `WsRouter.ts`. |
| Browser feed | `hooks/useServerFeed.ts` (GET on connect + broadcast value, drops stale reads; FR-MEM-014/022) and `registerAppEventHandler` (`WebSocketContext.tsx`:1562) | `useDecisions` | Good — see correction C2: use `useServerFeed`, not a copy of `useTodos`. |
| Window | `WindowDialog` modeless (`dialog/types.ts`), `popoutStore.ts` (FR-UIDS-028/032) | `components/decision/` | Good. |
| Terminal input | `createSessionInputGateway` + `buildRoomPaste` + `submitWithSeparateEnter` as composed in `createMessengerPaster` (`index.ts`:681-715) | decision paster | Fit is good, but see D1/B2. |
| Busy/choice signal | `tab.awaitingInput` (`WorkspaceService.applyAwaitingInput` :944-949), `session.status`, `getAgentRuntimeInfo`, `getBracketedPasteMode`, `readInputReplayState` | readiness predicate | Partial; see D2/B3. |
| Markdown | `react-markdown` + `remark-gfm` in `package.json` (:78, :82), 0 imports today | read-only `MarkdownView` | Good; revives listed unused deps (CLAUDE.md residue list). |
| Mermaid | `editor/core/mermaid-render.ts` `defaultMermaidRenderer` (:108-134), exported via `editor/index.ts`:33 | — | **Risky**, see D3/B1. |
| Theme | `theme/appTheme.ts`:13, `components/editor/editorTheme.ts`:8/:11, `tokens.css`:26 | `decisionTheme.ts`, `useDecisionTheme` | Partial, see D4. |
| i18n | `messages.{en,ko}.json`, `apiErrorMessages.ts`, `i18nGuards.test.ts` | `decision.*`, `apiError.DECISION_*` | Good; see naming N1. |
| Deep link | none (no `location.search` reader in `frontend/src`; only `history.pushState` for back-button panels) | `?decision=<id>` consumer | New seam; see B4. |

## 3. Duplicated responsibility (fix by sharing, not copying)

**D1 — Trusted paster factory.** `createMessengerPaster` in `index.ts`:681-715 composes target resolution (`resolveMcpGatewayTarget(sessionKey,'0')`), `buildRoomPaste`, a per-call gateway with `evaluateInputPolicy: ok`, `readReplayState`, and `submitWithSeparateEnter`. A decision paster needs exactly the same composition with a different `source`, audit tag and actor type. Copying it creates two "trusted local input" paths that will drift (e.g. a future replay-policy fix lands in one). Recommendation: lift it into one factory `createTrustedPaster({ source, auditLabel, actorType })` in the composition root and use it for both. This is the only touch to existing messenger wiring and is behavior-neutral for messenger.

**D2 — Paste queue with park/retry.** `RoomService` owns a private non-blocking queue (`pasteQueues`, `parked`, `enqueuePaste`/`drainPastes` :228-231, :2741-2783), volatile by design. The design asks for "a small queue of the same shape" in `DecisionService`, persisted in DB. Two queues writing into the same PTY are a cross-feature ordering hazard: a room paste and a decision paste to one session are not serialized against each other, so one can land inside the other's composer text. Options: (a) accept and document (each paste is atomic bracketed text; interleaving is between whole pastes, not within); (b) a shared per-session paste lane used by both. Recommend (a) for this run with an explicit note, because (b) refactors messenger (out of scope); the decision queue's own state lives in DB, the lane itself stays in memory.

**D3 — Mermaid initialization.** `defaultMermaidRenderer` initializes the global `mermaid` module once, reading `<html data-theme>` (`isLightDocument` :59-61, `moduleLoaded` flag). mermaid's config is a module singleton. A decision-window renderer that calls `mermaid.initialize` with its own theme would race the editor's renderer: whichever initializes last wins for both, and the editor's `moduleLoaded` guard means it will not re-apply its theme. Recommend one owner of mermaid config: a theme-parameterized render that re-initializes per call inside one shared serialized function (or passes theme per diagram through an init directive — unverified under `securityLevel:'strict'`). Where that function lives is boundary B1.

**D4 — Theme scoping tokens.** `tokens.css` only re-scopes **dark inside light** (`:root[data-theme="light"] [data-editor-theme="dark"]` joins the dark block, :26). There is no light-inside-dark scope; light values are bound only to `:root[data-theme="light"]` (:405). The design's "rebind the light set on the window root" needs both directions: `[data-decision-theme="light"]` added to the light block and `:root[data-theme="light"] [data-decision-theme="dark"]` added to the dark block. Do this as selectors on the existing blocks — do not copy the light palette into a decision stylesheet (a second palette would drift from FR-UIDS-018 AC-3 contrast evidence). `lightThemeTokens.test.ts` must keep passing.

**D5 — Theme preference module.** `editorTheme.ts` + `useEditorTheme.ts` already implement "read/write localStorage key, change event, hook". The decision theme is the same mechanism with another key and a different default (app theme instead of day). Recommend parameterizing (key, event, default resolver) once rather than a third near-copy; if that touches editor code, keep the editor's behavior byte-for-byte and report.

**D6 — Result-text sanitizing.** `buildRoomPaste` strips only paste markers (`pasteFrame.ts`:21-22). Control-character stripping exists separately in `terminal.input` validation (`McpToolService.ts`:1424, `terminal.input` rejects rather than strips; the `[from:` guard follows at :1427). The decision formatter needs strip-all-C0-except-LF plus marker removal. Put it next to the formatter as one function; do not add a third variant inside `McpToolService`.

## 4. Boundary-violation risks

**B1 — Vendored editor tree.** `mermaid-render.ts` is under `frontend/src/editor/`, a separate tsconfig project (`tsconfig.editor.json`) that `tsconfig.app.json` excludes. FR-MDE-005 treats that tree as a port (AC-1 counts files/lines; AC-7 forbids `localStorage`/`fetch`/`react-router` in it). Adding a theme parameter there edits the vendored tree; importing the editor barrel from the decision window may also pull editor code into the main chunk. Options: (a) a small app-side `decision/mermaidView.ts` that imports `mermaid` directly and owns the shared serialized init (D3), copying only the palette constants — duplication of ~30 lines of palette; (b) export a theme-taking renderer from `editor/core` and accept an FR-MDE-005 update. Recommend (a) with the editor's renderer routed through the same serialized initializer only if the race (D3) is observed; otherwise both live with "last init wins" being harmless as long as the decision renderer re-initializes before every render and the editor is not rendering at the same instant. This is a judgment call to record in the design lock.

**B2 — Messenger module as a library.** `buildRoomPaste` and `ROOM_PASTE_SOURCE` live in `services/messenger/pasteFrame.ts`. Importing messenger internals from `services/decisions` makes decisions depend on messenger. The function is feature-neutral (bracketed frame + readiness check). Recommend moving the neutral part to `services/input/bracketedPaste.ts` and re-exporting from `pasteFrame.ts` for messenger (keeps FR-MSG-004 tests intact). If the move is judged out of scope, the import is tolerable but should be the only cross-feature import.

**B3 — Readiness signals are single-subscriber.** `SessionManager.onAwaitingInputChange` (:4455) and `WorkspaceService.onTabUpdated` (:938) each store **one** callback; the first is taken by `WorkspaceService` (:146), the second by `index.ts` (:2537, broadcast). The design proposes periodic polling to avoid widening them. Cheaper and event-driven: fan out inside the existing `index.ts`:2537 callback (`if (event.changes.awaitingInput === false) decisionFeature.retry(sessionKey)`). That edits only the composition root, not `SessionManager.ts` (which would trigger repo-wide guards such as `TerminalResourcePolicy.test.ts`). Keep a slow tick as a backstop for "busy → idle" transitions that produce no tab update.

**B4 — First URL-driven screen.** `?decision=<id>` is the first query-string router. Read it once after login, open the window, then `history.replaceState` it away; otherwise a mobile refresh reopens the full-screen view, contradicting the intent of FR-UIDS-026 ("panels do not reopen after refresh"). Keep the parser in one module so a later router can absorb it.

**B5 — Origin for returned URLs.** Existing MCP URLs use the MCP listener origin (`McpToolService.ts`:923 `request.origin ?? deps.mcpOrigin()`; FR-MCP-021 AC-2). Decision URLs must use the web port (`index.ts`:227 `PORT`). Inject a `webOrigin()` dep into the decision control; do not reuse `origin` from the MCP request context (wrong port by construction).

**B6 — HTML viewer is not reused, by design.** `open_html` writes into the session cwd (`.buildergate/mcp-docs/`) and serves through a sandboxed opaque-origin token route bound to session and folder (SEC-MDE-002 AC-2..4). A decision page must call authenticated APIs and survive session loss, so it is an app React view. No requirement change is needed; FR-MCP-013 stays as is.

**B7 — Instructions budget.** `MCP_SERVER_INSTRUCTIONS` (`McpToolService.ts`:180-205) is owned by several requirements (FR-MCP-002 AC-9, FR-MCP-009, FR-MCP-011 AC-5, FR-MCP-012 AC-8, FR-MCP-013 AC-3, FR-MCP-031) and `buildMcpServerInstructions` appends user aliases (FR-MCP-010) at runtime. A "≤ 4,096 chars" test must measure the built string with a realistic alias list, not the constant alone, or it passes while production truncates.

**B8 — Skills over MCP (#348).** `server/discover` declares `capabilities: { tools: {} }` (:2593) and the legacy initialize declares `tools` only (:2369). `MODERN_NAMED_METHODS` already lists `resources/read` (:230) but nothing handles it. Adding `resources` + the extension and the `skills/*` methods touches IR-MCP-006 (AC-2 unknown-method 404, AC-3 capabilities). Keep it on the 2026-07-28 path only, as the design says.

## 5. Naming and terminology (IR-FOP-002 overlap)

**N1.** The file-operation conflict flow already owns: WS event `file-job:decision-required`, field `decisionId` (UUID), server type `FileJobDecisionRequest` (`fileJobRunner.ts`:74), store action `DECISION_ANSWERED`/`DECISION_REQUIRED`, `askedDecisionsRef`/`pendingDecisions` in `FileExplorerWindow.tsx`, and API error `DECISION_MISMATCH` with i18n key `apiError.DECISION_MISMATCH` (`apiErrorMessages.ts`:25). Rules for the new feature:
- Module and type names carry the feature noun: `services/decisions/`, `components/decision/`, `DecisionService`, `DecisionRecord` — never a bare exported `DecisionRequest` type or a field named `decisionId` in new WS payloads (use `id` with the `DR-` value).
- WS events `decisions:changed` (and `decision:open` if kept) do not collide with `file-job:*`.
- New error codes (`DECISION_INVALID`, `DECISION_NOT_FOUND`, `DECISION_TOO_LARGE`, `DECISION_REQUESTER_REQUIRED`, `MCP_DECISION_STORE_UNAVAILABLE`) share the `DECISION_` prefix with `DECISION_MISMATCH`; no exact clash, but any new REST error mapped to `apiError.*` must be checked against that key.
- SRS text: scope 55 should say "agent decision request (결정 요청)" and state that IR-FOP-002's "결정 요청" is the file-job conflict prompt.

**N2.** Request ids `DR-<n>` look like SRS Data Requirement ids (`DR-MEM-001`, `DR-MEM-002` exist in 54.agent-memory). Format differs (no scope segment), so SpecKiwi parsing is not affected, but agents writing `DR-0042` into commits or trace comments may confuse readers. Acceptable; note it in SKILL.md ("DR-n is a decision id, not a requirement id").

## 6. Corrections to prior research

| # | Prior claim | Fact at this commit |
|---|---|---|
| C1 | `useTodos.ts`:21 cited as if under `hooks/` | File is `frontend/src/components/Todo/useTodos.ts`; line 21 is correct. |
| C2 | New feature should copy the `useTodos` pattern (change-only broadcast + REST reread, 100 ms debounce) | A generic `frontend/src/hooks/useServerFeed.ts` exists (GET on connect, broadcast carries the value, stale-read guard; FR-MEM-014/022). For the badge/list, broadcast a small pending summary and use `useServerFeed`; reread one request by REST only for an open window. |
| C3 | Periodic retry is needed because `onAwaitingInputChange` is single-callback | True, and `WorkspaceService.onTabUpdated` is also single-callback (:938), held by `index.ts`:2537. Fan-out in that callback gives event-driven retry without touching `SessionManager` (B3). |
| C4 | `SessionInputGateway.ts`:33-45 "source list; adding a source means updating it and consumers" | The list is documentary: `submitInput` does not validate `source` (:130). Messenger's `messenger-room` is not in the list. Add the decision source for audit clarity, but it is not a gate. |
| C5 | Design 3.5: when DECSET 2004 is off, join lines with "｜" and paste one line | Contradicts the readiness meaning of `AGENT_NOT_READY` in `pasteFrame.ts` (:6-10) and FR-MSG-004 AC-2: no 2004 means "not an agent TUI" (vim/less/shell). Typing a joined line into a shell or editor is unsafe. Treat `AGENT_NOT_READY` as **hold** (delivery waiting) with "Insert now" disabled and "Copy text" offered. Must not be implemented inside the shared `buildRoomPaste`. |
| C6 | Design 3.6: rebind `tokens.css` light set on the window root "like data-editor-theme" | `data-editor-theme` only provides dark-in-light. Light-in-dark needs a new selector on the light block (D4). |
| C7 | Design 3.6/5: reuse `mermaid-render.ts` with a theme path | It is in the vendored editor project (B1) and its init is a global singleton (D3). |
| C8 | Tech research §1.2 dispatch range :964-988 | Matches; memory audit at :976-981 confirmed. `LOCAL_ONLY_TOOLS` is at `McpFederation.ts`:29 (cited :30-46; fine). `openMemoryDatabase` at :111 (cited :105-128; fine). |

## 7. Recommended structure

```
server/src/services/decisions/
  decisionDatabase.ts     open data/decisions.db (never throws), schema, user_version
  DecisionService.ts      rules + state machine (design 6.3); injected clock; no Express, no WS
  decisionText.ts         result/explain text formatter + sanitizer (D6)
  decisionDelivery.ts     per-session delivery state in DB, retry on signal + slow tick
  decisionFeature.ts      assembly (like memoryFeature.ts)
server/src/services/input/bracketedPaste.ts   neutral frame (B2), re-exported by messenger/pasteFrame.ts
server/src/services/McpDecisionTools.ts       McpTodoTools pattern
server/src/routes/decisionRoutes.ts           JWT, thin
server/src/mcp-skills/decision-request/SKILL.md (copied to dist like shell-integration)
frontend/src/components/decision/             window, list, card, MarkdownView, mermaidView, target picker
frontend/src/hooks/useDecisions.ts            via useServerFeed
frontend/src/theme/decisionTheme.ts           (or a parameterized editorTheme helper, D5)
```

Dependency direction: `DecisionService` knows only interfaces it owns (`DecisionPaster`, `DecisionClock`, `DecisionNotifier`, `SessionDirectory`); `index.ts` supplies them. Tests then need no network, filesystem (`:memory:` DB) or real clock — the same property `memoryFeature` tests rely on.

## 8. Open items for the design lock

1. D1 shared trusted paster: approve the small `index.ts` refactor.
2. D2 accept independent queues (documented) vs. shared lane (deferred).
3. B1/D3 mermaid owner: app-side renderer vs. editor export (FR-MDE-005 update).
4. C5 non-2004 sessions: hold (recommended) vs. one-line fallback (design).
5. B3 fan-out in `index.ts`:2537 callback vs. polling only.
