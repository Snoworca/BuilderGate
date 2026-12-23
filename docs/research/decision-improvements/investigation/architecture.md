# Architecture fit — decision request improvements (#416, #413, #415)

Run: 2026-12-14.BuilderGate.decision-improvements. Read-only investigation at HEAD 2ebae192 (+ working-tree PRD with U-3 / PRD-34..42).
Inputs: docs/prd/2026-12-14.decision-improvements.prd.md (now 42 items; U-3 added PRD-34..42), issues.md, code_context.json.

## 0. Layer map (as it is today)

| Layer | Decision module | Search (#300) |
|---|---|---|
| Domain rules | `DecisionService` (server/src/services/decision/DecisionService.ts:507), ports it owns: clock, notifier, session directory (DecisionService.ts:55-74) | `searchAnalyzer.ts`, `bm25Index.ts` (pure, corpus-agnostic) |
| Storage | `decisionDatabase.ts` schema v4 (decisionDatabase.ts:10, step chain :206-215) | `searchStore.ts` `SearchStore` interface (:28-38), implementation hard-wired to `memory_items` (:56-85) |
| Text | `decisionTerminalText.ts` single formatter (FR-DEC-005 AC-6) | — |
| Adapters | REST `decisionRoutes.ts`, MCP `McpDecisionTools.ts` (tool names :64-73, scopes :241-249) | worker entry `searchWorkerEntry.ts`, host `searchWorkerHost.ts`, lifecycle `MemorySearch.ts` |
| Composition | `decisionFeature.ts` (:57-84), called from sealed `server/src/index.ts:1860` | `memoryFeature.ts` `builtSearchAssets` (:87-106) + `new MemorySearch` (:115-125), called from `index.ts:1850` |
| UI | `frontend/src/components/decision/*` | — |

Federation: decision tools are local-only by spreading `MCP_DECISION_TOOL_NAMES` into `LOCAL_ONLY_TOOLS` (McpFederation.ts:32-48), so new tool names added to McpDecisionTools.ts:64-73 inherit SEC-DEC-001 AC-4 with no edit in McpFederation.ts or the sealed McpToolService.ts.

## 1. #416 — overall note input in the decision window (UI only)

- **Layer:** UI only. Server already stores and validates `overallNote` (IR-DEC-001 AC-4; draft route passes it at decisionRoutes.ts:65) and prints the line (FR-DEC-005 AC-1).
- **Where it fits:** `DecisionWindow.tsx` owns the draft; `saveDraft` sends only `{answers, uiLang}` today (DecisionWindow.tsx:568). `DecisionDraftBody` (decisionModel.ts:125-135) gains `overallNote?: string | null`. `DecisionSummary.tsx` renders a controlled textarea at the end of the scrolling summary (PRD-31), not in the fixed bottom row (FR-DEC-007 AC-12 keeps only progress + Decide there).
- **New structure:** none. One rule to respect: the 2,000 code-point limit with IME safety already exists as the private hook `useLimitedInput` (DecisionItemCard.tsx:117, used at :149 with `DECISION_NOTE_MAX_CHARS` decisionModel.ts:778). **Move/export it to a shared module and reuse it; do not copy it** (§10.2 zero duplication).
- **Safe defaults:** absent `overallNote` in the body must keep the stored value (server already does keep-or-set, DecisionService.ts KEEP_OR_SET_DRAFT_FIELDS :879). Read-only after deciding (PRD-8) uses the same component with `readOnly`.
- **Guards hit:** i18nGuards (same keys en/ko), decisionStyleCoverage (every `decision-*` class has a rule).

## 2. #413 — applied mark (ack), unapplied list, followUp, skill, list chip

- **Layers:** storage (schema v5), domain (`DecisionService.ack`, list filter, correction reset), text (followUp line), MCP adapter (new tool), skill doc, UI (list chip).
- **Where it fits:**
  - Storage: nullable columns on `decision_requests` (applied_at, applied_note, applied_by_session_key, plus the answer revision the ack was for). State stays a column set, not a new status: DR-DEC-001 AC-6 status/delivery enums are unchanged (decisionDatabase.ts:15-17), so FR-DEC-001 AC-10 transitions are untouched.
  - Domain: `ack(id, {note}, caller)` in DecisionService only (FR-DEC-001 AC-1 one service). Permission = caller sessionKey exactly equals requester_session_key or delivery_target_session_key (PRD-26, PRD-36). Allowed for any `decided` request regardless of delivery state (PRD-34). `correct()` (DecisionService.ts:1122-1150) clears the applied columns in the same conditional UPDATE (PRD-10), so no second writer exists.
  - Filter: `DECISION_LIST_FILTERS` (DecisionService.ts:147) gains `unapplied`; the MCP schema enum is derived from it, so one source. **`unapplied` is caller-scoped (PRD-35); every other filter is not.** Make the scoping a parameter of `list()` that only MCP passes; REST `GET /api/decisions` (decisionRoutes.ts:171-175) has no session, so the UI must read applied fields from rows, not use the filter.
  - followUp: validated in `decisionRequestValidation.ts` (REQUEST_FIELDS refuses unknown fields), stored inside request_json (no column), read back by get and printed by the single formatter.
  - UI: chip in `DecisionList.tsx` from row fields; design mock first (PRD-27, PRD-32).
- **New structure:** one MCP tool `buildergate.decision.ack` (scope `mcp:decisions.write`), one schema step. No new layer.
- **Must-fix found while reading:** the v4 step is **unguarded** — `db.exec(SCHEMA_V4_STEP);` at decisionDatabase.ts:213 (v1-v3 have `if (version < n)` at :208-211). Once DECISION_SCHEMA_VERSION becomes 5, opening a v4 file re-runs `ALTER TABLE … ADD COLUMN decided_by_agent` and fails with a duplicate-column error, which turns the whole decision feature off (FR-DEC-001 AC-9). The first schema wave must add `if (version < 4)` and a v4→v5 migration test.
- **Audit:** ack's note is user-like text; SEC-DEC-001 AC-5 allows ids and status only.

## 3. #415 — decision.search and decision.revise

### 3.1 revise
- **Layers:** storage (revision log + seen state), domain (`DecisionService.revise`), validation, text (revision line), MCP adapter, UI (marks, stale-decide refusal).
- **Where it fits:** request_json is the only source of item/option text (decisionDatabase.ts:33-38); form_types and doc_hash derive from it, and doc_hash drives duplicate detection (DecisionService.ts:545) and import staleness (DecisionService.ts:903). So revise is **one transaction** that rewrites request_json + form_types + doc_hash and appends a revision row (before/after JSON, reason, optional source question id + answer seq for PRD-24). Because doc_hash changes, PRD-37's "file exported before revise is stale" falls out of the existing FR-DEC-001 AC-13 check with no new code; the other half (refuse revise while a staged import waits) is a new guard.
- **Validation:** reuse `checkDecisionRequest` on the merged body (decisionRequestValidation.ts) so limits (IR-DEC-002 AC-4/AC-5, ≥2 options) have one implementation; add only the revise-specific rules: append-only items/options, keys/order/item type unchanged (PRD-38), never remove an option the stored draft selected, keep ≥2 options (PRD-39). Since chosen options can never be removed server-side, PRD-22's "clear the answer" path only applies to unsaved local choices on an open window (client merge), not to the stored draft.
- **Naming hazard:** `revision` already means the answer/correction revision (decision_requests.revision, decision_answers.revision, `expectedRevision` in FR-DEC-013 AC-2, decisionModel.ts:131). The request-body version needs a **different name** (e.g. `requestVersion`), and the stale-decide check of PRD-41 should send the doc hash or requestVersion the window rendered, never reuse `expectedRevision`. One concept, one name (§10.1).
- **Seen marks (PRD-40):** follow the existing explanation `read_at` pattern (FR-DEC-012 AC-8, route decisionRoutes.ts:261). Prefer extending the one "the user has seen this request's agent updates" call over a second route, so the UI has one entry point.
- **Live update:** `decisions:changed` already makes open windows reread (decisionWindowStore.ts:335-351); revise only has to call `notifier.changed`.

### 3.2 search
- **Layers:** decision domain owns a port; search engine is shared infrastructure; storage of decision terms in decisions.db (PRD-42).
- **Port:** DecisionService receives a `DecisionSearchIndex` interface **defined in the decision module** (same pattern as clock/notifier/paster, FR-DEC-001 AC-2). DecisionService never imports memory/search. Substring fallback (PRD-15) runs in DecisionService over decisions.db when the port reports not-ready, mirroring MemorySearch's `substring` outcome (MemorySearch.ts:63-64).
- **Corpus table:** a `decision_search_parts` table in decisions.db (numeric rowid for Bm25Index ids, request_id, locator such as `item:2/explain:Q3#3`, content, content_hash, scope = workspace_id, updated_at, search_terms, search_analyzer). It satisfies the existing `SearchStore` contract (searchStore.ts:28-38) and keeps memory.db untouched (FR-MEM-019 AC-8). Parts are rewritten on register, draft/submit, explain, and revise.
- **Runtime worker: ONE shared worker thread (PRD-42 decides this).** Reasons: a second Kiwi instance can add up to the PERF-MEM-002 AC-5 budget (800 MB) again; two `createKiwiModelGate` instances would race on the same data folder because both DBs live in `<cwd>/data` (memoryFeature.ts:92-97, decisionDatabase.ts:154-155, index.ts:1851); and duplicating the start/idle/restart lifecycle in a second owner violates §10.2.
- **What sharing needs:**
  1. Protocol: tag `ToSearchWorker` init/changed/removed/search with a closed corpus id `'memory' | 'decision'` (searchProtocol.ts:19-23).
  2. Worker core: one Bm25Index + SearchStore + analyzer pass per corpus (searchWorkerCore.ts:22-26, init :55-91). Kiwi loads once.
  3. Store: parametrize `createSqliteSearchStore` by a closed table descriptor rather than writing a second copy (searchStore.ts:56-85). The worker entry must not import the decision module (dependency would point from shared infra into a feature).
  4. Lifecycle split: today `MemorySearch` both owns the worker and reports memory state. Split into a **process-level host** (start, idle stop after 10 min, one restart after failure, Kiwi bytes, model gate) and **per-corpus clients** (memory keeps FR-MEM-021 status/`memory:search-status`; decision gets its own readiness). `memory.enabled=false` must detach only the memory corpus (MemorySearch.setEnabled at :210-223 currently lets the worker go) — see conflicts in existing_srs_context.json (FR-MEM-023 AC-4, FR-MEM-019 AC-9, FR-MEM-021 AC-2, FR-MEM-020 AC-7).
  5. Composition: the host must exist even when memory.db fails or memory is off, so it is created at composition level and passed to both features. Both features are started only from `server/src/index.ts:1850-1866`, which is hash-pinned (terminal-resource-consumer-manifest.current.json:45, checked by `npm run check:consumer-manifest` inside `test:release-pipeline`, package.json:48,53). **PRD-42 therefore needs one index.ts edit and a reseal**, done last before the commit in a quiet window (CLAUDE.md "재봉인은 커밋 직전에"). A module-level singleton would avoid the reseal but hides a global and breaks test injection — not recommended.
- **Audit:** the search query is user/agent text; SEC-DEC-001 AC-5 forbids logging it (ids/status only).
- **Who builds it (coding workers): ONE worker for the analyzer/worker refactor and the decision search client together.** The corpus-tagged protocol, the per-corpus core, the host split and the decision client must land atomically; splitting them leaves memory running on a half-changed protocol with no second client to prove it. Memory regression (searchWorkerCore.test.ts, MemorySearch.test.ts, MemoryServiceSearch.test.ts, memorySearchKiwi.test.ts) belongs to that same worker.

## 4. Project-rule check

| Rule | How the proposal respects it |
|---|---|
| Dependency inward | Decision domain owns `DecisionSearchIndex`; shared search infra never imports decision code; composition wires adapters. |
| One entry point per concept | ack/revise/search are DecisionService methods (FR-DEC-001 AC-1); REST and MCP stay thin. One formatter for all result lines. One "seen" call. One list filter enum. |
| No duplicated responsibility | One worker lifecycle owner; one validator for request bodies and revise patches; shared `useLimitedInput`; doc_hash rewrite gives stale-import detection for free. |
| Junior-usable, safe defaults | followUp optional; ack refused unless exact session match; revise refused unless pending + requester + no staged import; chosen options cannot be removed; stale window cannot decide (PRD-41); memory off never disables decision search. |
| Non-blocking (§11) | Kiwi/BM25 stay on the worker; decisions use conditional UPDATEs like existing code (FR-DEC-001 AC-3), no new locks. |
| Sealed files | McpToolService.ts untouched (tools flow through MCP_DECISION_TOOL_* spreads). index.ts touched once, only by #415 search, resealed last. |

## 5. Recommended order

1. **#416 first.** UI only, no schema, smallest; it fixes the draft body shape (`overallNote`) and the shared `useLimitedInput` before #415 edits DecisionWindow's draft merge.
2. **#413 second.** Owns **schema v5** (applied columns) and the v4-guard fix at decisionDatabase.ts:213. It adds the first new tool to the pinned tool-name and schema-key lists (McpDecisionTools.test.ts:169-209) and the followUp line in the formatter, so #415 later appends after a settled line order (followUp line before the revision line).
3. **#415 last,** ideally as two waves on top of #413: (a) revise + marks = **schema v6** (revision log, seen state); (b) search + shared worker + index.ts reseal = **schema v7** (search parts table). Search after revise because revise must reindex parts. Each step guarded by `if (version < n)`.

Parallelism: with the 2-subagent cap, #416 ‖ #413 is possible (overlap only decisionModel.ts different interfaces, DecisionWindow.css append-only, messages.en/ko.json). #413 and #415 must be serial: they share DecisionService.ts, decisionDatabase.ts (schema numbers), McpDecisionTools.ts(+test pinned lists), decisionTerminalText.ts, decisionRequestValidation.ts and SKILL.md (code_context.json shared_files).

## 6. Summary
- #416: frontend-only, reuse `useLimitedInput` instead of copying it; no new structure.
- #413: schema v5 columns + `ack` in DecisionService + caller-scoped `unapplied`; fix the unguarded v4 step (decisionDatabase.ts:213) first.
- #415: revise rewrites request_json/form_types/doc_hash in one transaction under a new name (not `revision`); search behind a decision-owned port.
- One runtime search worker (PRD-42) with corpus tags and a host/client split; needs one sealed index.ts edit and reseal.
- Order #416 → #413 (v5) → #415 revise (v6) → #415 search (v7); one coding worker owns the whole analyzer/worker refactor.
