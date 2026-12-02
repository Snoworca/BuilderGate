### DR-DEC-001 — Decision requests, their bodies and their answers are stored in decisions.db

| Field | Value |
| --- | --- |
| Type | data |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:339, phase:1 |
| Risk | medium |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/339 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md), [Design amended for PRD-47](../research/decision-request/design/00.design.1.md) |

#### Requirement

The server shall persist each decision request with its verbatim JSON body, its answers and its explanation answers in the SQLite database data/decisions.db under the server working directory, identified by a server-sequential id DR-<n>, so that requests, input types and user choices survive a restart, and shall write no per-request files.

#### Rationale

- AC-1 ← PRD-14
- AC-2 ← PRD-14
- AC-3 ← PRD-14, PRD-17, PRD-47
- AC-4 ← PRD-15, PRD-47
- AC-5 ← PRD-14
- AC-6 ← PRD-14
- AC-7 ← PRD-16
- AC-8 ← PRD-15, PRD-47
- [2026-12-02] AC-9 ← PRD-14

#### Acceptance Criteria

- [ ] AC-1: WHEN the server starts THE SYSTEM SHALL open data/decisions.db, relative to the server working directory, with node:sqlite, set PRAGMA journal_mode to wal and PRAGMA busy_timeout to 2000, and create the schema when the file is new.
- [ ] AC-2: WHEN the user_version of decisions.db is greater than the schema version the server knows THE SYSTEM SHALL leave the file unchanged and return {ok:false, code, reason} from the open call instead of throwing.
- [ ] AC-3: WHEN schema version 1 is created THE SYSTEM SHALL create the tables decision_requests (with request_json TEXT and without doc_path), decision_answers, decision_explanations (without answer_path) and decision_explanation_answers, the last with the columns request_id, question_id, seq, body TEXT, answered_at, answered_by_session_key and answered_by_alias.
- [ ] AC-4: WHEN a request is registered THE SYSTEM SHALL store its JSON body verbatim in decision_requests.request_json with its sha256 in doc_hash, in the same transaction as its row, read the items from that JSON rather than splitting them into columns, and write no file under data/decisions/<id>/.
- [ ] AC-5: WHEN requests are registered THE SYSTEM SHALL assign server-sequential ids DR-<n> zero-padded to at least four digits, so the 42nd request is DR-0042.
- [ ] AC-6: WHEN a request row is written THE SYSTEM SHALL hold its status as one of pending, decided, cancelled, dismissed or superseded, and its delivery state in separate columns as one of none, waiting, delivered, failed or recorded.
- [ ] AC-7: WHEN a request is registered, its answers are saved and the server restarts THE SYSTEM SHALL return the same request body, status and answers as before the restart.
- [ ] AC-8: WHEN the server has created decisions.db in a checkout THE SYSTEM SHALL keep it out of git status, because .gitignore lists server/data/decisions.db* beside the memory.db entries, with no entry for a server/data/decisions/ folder since none is created.
- [ ] AC-9: WHEN a request is registered and answered THE SYSTEM SHALL store the form type (single, multiple or text) of every item as the form_types summary in decision_requests and the form_type of each answered item in decision_answers.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-001, D-002, D-003, D-004, D-007, D-016. Module folder server/src/services/decision/; new decisionDatabase.ts follows server/src/services/memory/memoryDatabase.ts:111-152 and server/src/utils/nodeSqlite.ts (no throw, {ok:false,code,reason}). Column set of design §6.2; the answer columns of decision_requests keep only the latest-answer summary. decision_explanation_answers is created in version 1 so phase 2 (#346) needs no migration. Constraints: C-008 (no locks), C-009 (in-memory DB in tests).
- [2026-12-03] Design amended for PRD-47 (docs/research/decision-request/design/00.design.1.md): D-001, D-002, D-003, D-016 now keep request bodies in decision_requests.request_json and explanation answers in decision_explanation_answers.body; no data/decisions/<id>/ files, no docPath; texts name buildergate.decision.get instead of a file path.

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #339) |
| 2026-12-02 | AC-4 keeps only question and option text out of the database; AC-9 added: per-item form types are stored (decision_requests.form_types, decision_answers.form_type) | kiwi-srs verifier round 1 (F-003): PRD-14 asks for the form type in the DB (design §6.2) |
| 2026-12-03 | AC-3, AC-4, AC-8, title and statement: request JSON in decision_requests.request_json, explanation answers in decision_explanation_answers.body, no doc_path or answer_path, no data/decisions/<id>/ files, .gitignore lists only decisions.db* | PRD-47 (user answer U-9, 2026-12-03): request bodies and explanation answers live in decisions.db; design amended in 00.design.1.md |

### FR-DEC-001 — One DecisionService owns registration, draft, submit, dismiss and listing rules

| Field | Value |
| --- | --- |
| Type | functional |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:339, phase:1 |
| Risk | high |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/339 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md) |

#### Requirement

The server shall implement every decision request rule — register, draft, submit, cancel, dismiss, list and get — in one DecisionService that REST routes and MCP tools call as thin callers, and shall keep every request until the user or the agent closes it.

#### Rationale

- AC-1 ← PRD-14, PRD-16
- fills: PRD-14 / hole / for AC-2, the repository rule that tests do not need network, filesystem or clock
- fills: PRD-14 / hole / for AC-3, two screens can decide one request at once (design §3.3, §6.2)
- AC-4 ← PRD-39
- fills: PRD-36 / hole / for AC-5, closing a request without deciding (intake A1)
- fills: PRD-14 / hole / for AC-6, an agent can upload the same request twice (design §5.2)
- AC-7 ← PRD-36, PRD-44, PRD-20
- AC-8 ← PRD-16
- AC-9 ← PRD-14
- AC-10 ← PRD-14

#### Acceptance Criteria

- [ ] AC-1: WHEN a REST route or an MCP tool registers, drafts, submits, cancels, dismisses, lists or gets a decision request THE SYSTEM SHALL run the operation through the single DecisionService, so the same input through REST or MCP leaves the same stored state.
- [ ] AC-2: WHEN DecisionService is constructed THE SYSTEM SHALL take its clock, document store, paster, notifier and session directory as interfaces that the decision module defines, so its tests run on an in-memory database without network, real filesystem or real clock.
- [ ] AC-3: WHEN two submits for the same pending request arrive concurrently THE SYSTEM SHALL let exactly one succeed through one conditional update WHERE status='pending' inside a transaction, and return the current state to the other, without any lock.
- [ ] AC-4: WHEN the user changes a selection, own text or note THE SYSTEM SHALL store it as the draft in decision_answers revision 0, merged per item with last write wins.
- [ ] AC-5: WHEN the user closes a pending request without deciding THE SYSTEM SHALL set its status to dismissed, mark its waiting explanation questions superseded, drop its undelivered prompts and type nothing into any terminal.
- [ ] AC-6: WHEN a requester registers a request whose body hash equals that of its own pending request THE SYSTEM SHALL create no new request and return the existing id as duplicateOf.
- [ ] AC-7: WHEN a pending request is older than 24 hours THE SYSTEM SHALL flag it stale in list data and keep it, deleting or expiring no request automatically.
- [ ] AC-8: WHEN the requester tab is closed THE SYSTEM SHALL keep its requests and report them with requesterAlive false, through the existing onTabsRemoved hook.
- [ ] AC-9: WHEN decisions.db cannot be opened THE SYSTEM SHALL turn off only the decision feature, answer decision MCP calls with MCP_DECISION_STORE_UNAVAILABLE and start every other server feature normally.
- [ ] AC-10: WHEN a status change is requested THE SYSTEM SHALL allow only the transitions of design §6.3 — pending to decided, cancelled, dismissed or superseded, and decided back to pending only by cancel and edit of a waiting delivery — and answer any other change with the current state.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |
| Requirement | DR-DEC-001 | depends_on | DecisionService stores through the decision database |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-005, D-006, D-008, D-009, D-010, D-011, D-012, D-013, D-028. server/src/services/decision/DecisionService.ts follows server/src/services/todo/TodoService.ts; decisionFeature.ts assembles open, service and notifier like server/src/services/memory/memoryFeature.ts. Requester-gone uses onTabsRemoved (WorkspaceService.ts:177). Dismiss releases the hold of D-116 and the agent sees the state only through decision.get and decision.list. Constraints: C-008, C-009.

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #339) |

### IR-DEC-001 — REST API for decision requests and the decisions:changed broadcast

| Field | Value |
| --- | --- |
| Type | interface |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:339, phase:1 |
| Risk | medium |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/339 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md) |

#### Requirement

The server shall expose the decision request operations to the web client through JWT-protected REST routes under /api/decisions and shall announce every decision state change to every connected screen with a decisions:changed message.

#### Rationale

- AC-1 ← PRD-6, PRD-16
- AC-2 ← PRD-6
- fills: PRD-11 / hole / for AC-3, the window preview must be the text that will be typed
- fills: PRD-9 / hole / for AC-4, input limits of design §7
- AC-5 ← PRD-13

#### Acceptance Criteria

- [ ] AC-1: WHEN a client calls GET /api/decisions, GET /api/decisions/:id, PUT /api/decisions/:id/draft, POST /api/decisions/:id/submit or POST /api/decisions/:id/dismiss THE SYSTEM SHALL serve it behind the existing JWT middleware and answer 401 without a valid token.
- [ ] AC-2: WHEN a decision route fails THE SYSTEM SHALL answer an error code that maps to an apiError.<CODE> key present in both catalogs, none of them reusing the existing apiError.DECISION_MISMATCH for another meaning.
- [ ] AC-3: WHEN PUT /api/decisions/:id/draft succeeds THE SYSTEM SHALL return previewText built by the same decisionTerminalText.ts formatter that delivery uses.
- [ ] AC-4: WHEN a draft carries an item note or the overall note longer than 2,000 characters THE SYSTEM SHALL reject the draft with a length error and store nothing.
- [ ] AC-5: WHEN a decision request is registered, drafted, submitted, cancelled, dismissed, superseded or changes delivery state THE SYSTEM SHALL broadcast decisions:changed with the id and a small pending summary by calling broadcastAll on app.get('wsRouter') from server/src/index.ts.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |
| Requirement | FR-DEC-001 | depends_on | routes are thin callers of DecisionService |
| Requirement | FR-DEC-005 | depends_on | draft previewText comes from the result formatter |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-014, D-115, D-117 (notes), D-015, I-001. server/src/routes/decisionRoutes.ts. The sealed server/src/ws/WsRouter.ts stays unedited (C-001). server/src/index.ts is hash-pinned: reseal with tools/wave3/terminal-resource-consumer-manifest-reseal.ts as the last step before the commit and pass npm run check:consumer-manifest (I-001, C-002). Run server/src/services/TerminalResourcePolicy.test.ts after editing index.ts (C-011).

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #339) |

### IR-DEC-002 — MCP tool buildergate.decision.request validates the request and answers at once

| Field | Value |
| --- | --- |
| Type | interface |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:340, phase:1 |
| Risk | high |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/340 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md), [Design amended for PRD-47](../research/decision-request/design/00.design.1.md) |

#### Requirement

The BuilderGate MCP server shall offer buildergate.decision.request, which accepts a decision request as JSON whose explanation fields are markdown, validates it, stores it through DecisionService and returns its id and web address at once without waiting for the user.

#### Rationale

- AC-1 ← PRD-4, PRD-24
- AC-2 ← PRD-24
- AC-3 ← PRD-5, PRD-22, PRD-23
- fills: PRD-5 / hole / for AC-4, size limits of intake A5
- AC-5 ← PRD-6, PRD-25
- AC-6 ← PRD-7, PRD-43, PRD-47
- AC-7 ← PRD-7
- fills: PRD-33 / hole / for AC-8, AC-9, replaces is accepted from the first schema so the format does not change in phase 2 (intake A3)
- AC-10 ← PRD-43, PRD-45
- fills: PRD-4 / defect / for AC-11, the name clashes with the file-job decision prompt
- AC-12 ← PRD-4, PRD-12

#### Acceptance Criteria

- [ ] AC-1: WHEN an MCP client lists tools THE SYSTEM SHALL list buildergate.decision.request, buildergate.decision.get, buildergate.decision.list, buildergate.decision.cancel and buildergate.decision.guide from McpDecisionTools.ts, each input schema having additionalProperties false.
- [ ] AC-2: WHEN a decision tool fails THE SYSTEM SHALL return {ok:false, code} as the tool result instead of throwing.
- [ ] AC-3: WHEN decision.request is called THE SYSTEM SHALL accept title, lang, background, references[] (key, title, body, source), items[] of type single, multiple or text with detail, min, max, placeholder, maxLength and allowOther (default true), options (key, label, description, pros, cons, recommended, recommendReason, kind "decline") and an optional replaces.
- [ ] AC-4: WHEN a request has more than 20 items, more than 10 options in an item, more than 20,000 characters in a markdown field, more than 256 KB in total, a mermaid block over 20 KB or more than 10 mermaid blocks THE SYSTEM SHALL answer DECISION_TOO_LARGE with the field and the limit and store nothing.
- [ ] AC-5: WHEN a request is malformed, including a single or multiple item with fewer than 2 options, THE SYSTEM SHALL answer DECISION_INVALID with the JSON path, the reason and the guide tool name buildergate.decision.guide, store nothing and show nothing to the user.
- [ ] AC-6: WHEN a valid request is registered THE SYSTEM SHALL return at once id, status, urlPath (/?decision=<id>), url, openClients (the number of browser screens connected at that moment), duplicateOf and a hint naming buildergate.decision.get as the way to re-read the original, with no docPath.
- [ ] AC-7: WHEN url is built THE SYSTEM SHALL use the origin of the latest authenticated web request, else https://localhost:<PORT> of the web server, and never the MCP listener origin.
- [ ] AC-8: WHEN replaces names an existing request THE SYSTEM SHALL store it as replaces_id of the new request.
- [ ] AC-9: WHEN replaces names an unknown id THE SYSTEM SHALL answer DECISION_NOT_FOUND and store nothing.
- [ ] AC-10: WHEN the MCP tool list is read THE SYSTEM SHALL include no tool that waits for the user's answer, no tool that decides for the user and no tool that edits an existing request (no decision.update).
- [ ] AC-11: WHEN the decision code is scanned THE SYSTEM SHALL contain no exported type named DecisionRequest and no field named decisionId in new code or WebSocket payloads, using DecisionRecord and id instead.
- [ ] AC-12: WHEN the example request of design §5.1 is submitted THE SYSTEM SHALL return an id and a url, and decision.get with that id SHALL return the same original request.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |
| Requirement | FR-DEC-001 | depends_on | decision.request registers through DecisionService |
| Requirement | IR-FOP-002 | related_to | naming: no DecisionRequest type and no decisionId field, to stay clear of the file-job decision prompt |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-017, D-018, D-023, D-024, D-025, D-026, D-027, D-029, D-033, D-035, I-001. server/src/services/McpDecisionTools.ts follows server/src/services/McpTodoTools.ts (isMcpDecisionTool, callMcpDecisionTool, name/schema/dispatch/description arrays spread into the registration points of McpToolService.ts, so later tools need no further edit there). Limits live in decisionRequestValidation.ts. webOrigin() is injected; index.ts:227 gives the port fallback; never McpToolService.ts:923. The effect of replaces arrives in #347. buildergate.decision.explain is added in #346. McpToolService.ts is hash-pinned: reseal last and pass npm run check:consumer-manifest (C-002). Naming rule C-003.
- [2026-12-03] Design amended for PRD-47 (docs/research/decision-request/design/00.design.1.md): D-026 now keep request bodies in decision_requests.request_json and explanation answers in decision_explanation_answers.body; no data/decisions/<id>/ files, no docPath; texts name buildergate.decision.get instead of a file path.

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #340) |
| 2026-12-03 | AC-6: no docPath in the reply; the hint names buildergate.decision.get | PRD-47 (user answer U-9, 2026-12-03): request bodies and explanation answers live in decisions.db; design amended in 00.design.1.md |

### IR-DEC-003 — MCP tools buildergate.decision.get, list and cancel

| Field | Value |
| --- | --- |
| Type | interface |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:340, phase:1 |
| Risk | medium |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/340 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md), [Design amended for PRD-47](../research/decision-request/design/00.design.1.md) |

#### Requirement

The BuilderGate MCP server shall let any session-bound agent reread a decision request with its answers, list requests by state, and withdraw a pending request, so an agent whose context was compacted or a new session can continue.

#### Rationale

- AC-1 ← PRD-12, PRD-16, PRD-47
- AC-2 ← PRD-13
- AC-3 ← PRD-24
- AC-4 ← PRD-24

#### Acceptance Criteria

- [ ] AC-1: WHEN a session-bound caller calls decision.get with an id THE SYSTEM SHALL return the original request parsed from request_json, status, revision, answers with via, the overall note, explanations with their answer bodies, delivery state, delivered text and urlPath, whichever session registered it, decision.get being the only route back to the original since no file path exists.
- [ ] AC-2: WHEN decision.list is called THE SYSTEM SHALL filter by pending (default), decided, cancelled, dismissed, superseded or all, order the rows by longest wait first, and return summary rows with requesterAlive, pendingQuestions and urlPath and without request bodies.
- [ ] AC-3: WHEN a session-bound caller with mcp:decisions.write cancels a pending request THE SYSTEM SHALL set it cancelled, record the cancelling session, and close its waiting questions and undelivered input.
- [ ] AC-4: WHEN decision.cancel names a decided request THE SYSTEM SHALL refuse it and return the current state.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |
| Requirement | FR-DEC-001 | depends_on | get, list and cancel read and change state through DecisionService |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-030, D-031, D-032. List rows carry no bodies (intake A7); cancel by any session-bound caller (intake A4).
- [2026-12-03] Design amended for PRD-47 (docs/research/decision-request/design/00.design.1.md): D-030 now keep request bodies in decision_requests.request_json and explanation answers in decision_explanation_answers.body; no data/decisions/<id>/ files, no docPath; texts name buildergate.decision.get instead of a file path.

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #340) |
| 2026-12-03 | AC-1: decision.get returns the original from request_json and the explanation answer bodies, without docPath | PRD-47 (user answer U-9, 2026-12-03): request bodies and explanation answers live in decisions.db; design amended in 00.design.1.md |

### SEC-DEC-001 — Decision tools are session-bound, scoped, local-only and audited by id

| Field | Value |
| --- | --- |
| Type | security |
| Target | decision-request |
| Status | planned |
| Priority | high |
| Tags | issue:340, phase:1 |
| Risk | high |
| Stability | evolving |
| Verification Method | test |
| GitHub Issue | https://github.com/Snoworca/BuilderGate/issues/340 |
| Related Docs | [PRD](../prd/2026-12-02.decision-request.prd.md), [Design](../research/decision-request/design/00.design.md) |

#### Requirement

The server shall allow decision tools only to callers bound to a BuilderGate session through the scopes mcp:decisions.read and mcp:decisions.write, shall take the requester identity from the connection, shall never relay decision tools to peer servers, and shall audit them without user text.

#### Rationale

- AC-1 ← PRD-24
- AC-2 ← PRD-24, PRD-46
- AC-3 ← PRD-24
- AC-4 ← PRD-24
- fills: PRD-14 / hole / for AC-5, the memory tools already keep user text out of audit records (McpToolService.ts:976-981)

#### Acceptance Criteria

- [ ] AC-1: WHEN a default session-bound actor is created THE SYSTEM SHALL grant mcp:decisions.read (get, list, guide) and mcp:decisions.write (request, cancel, explain), while the fixed MCP access key scopes stay without them.
- [ ] AC-2: WHEN a decision tool is called by an actor without actor.sessionKey THE SYSTEM SHALL refuse it with DECISION_REQUESTER_REQUIRED before the scope check, and SHALL accept a fixed-key connection that has claimed a session.
- [ ] AC-3: WHEN decision.request is called THE SYSTEM SHALL read the requester (session key, alias, tab id, agent kind, workspace id and name, cwd) from actor.sessionKey and take none of these from the arguments.
- [ ] AC-4: WHEN tools are listed or relayed across peer links THE SYSTEM SHALL keep every buildergate.decision.* tool in LOCAL_ONLY_TOOLS, so no peer relay routes it and its schema has no server property.
- [ ] AC-5: WHEN a decision tool call is audited THE SYSTEM SHALL record ids and status only, never markdown or user text.

#### Verification Evidence

| Evidence ID | Type | Reference | Covers | Notes |
| --- | --- | --- | --- | --- |

#### Trace Links

| Type | Reference | Relation | Notes |
| --- | --- | --- | --- |
| Requirement | IR-DEC-002 | depends_on | scopes and requester binding guard the decision tools |
| Requirement | IR-DEC-003 | depends_on | scopes and requester binding guard the decision tools |
| Requirement | SEC-MCP-004 | extends | AC-3 (extends the AC-2 list): session default scopes gain mcp:decisions.read and mcp:decisions.write; fixed key AC-1 unchanged |
| Requirement | FR-MCP-022 | extends | AC-11 (exception to AC-6): decision tools are LOCAL_ONLY_TOOLS without a server property |

#### Research / Analysis

- -

#### Implementation Notes

- Design: D-019, D-020, D-021, D-022, D-034, I-005. Scopes go to DEFAULT_MCP_SCOPES only, not FIXED_MCP_ACCESS_KEY_SCOPES (McpSecurityContract.ts:90-135); update the exact-list assertions in McpManagementTools.test.ts:296-322 and expectedDefaultMcpScopes in server/src/test-runner.ts:6338-6362 (asserted at :12144-12145). LOCAL_ONLY_TOOLS is McpFederation.ts:29. The session-default scope list and the server-property exception list of the MCP scope are extended by this requirement (Trace Links, extends).

#### Change Notes

| Date | Change | Reason |
| --- | --- | --- |
| 2026-12-02 | Created | kiwi-srs run 2026-12-02.buildergate.decision-request from the approved PRD docs/prd/2026-12-02.decision-request.prd.md and the frozen design (GitHub #340) |
| 2026-12-02 | Trace Links notes hand-edited to the new AC numbers: SEC-MCP-004 AC-2 → AC-3, FR-MCP-022 AC-6 → AC-11 | kiwi-srs verifier round 2 (F-001..F-005): round 1 appended new ACs instead of rewriting; Trace Links rows have no ID column and no tool addresses them, so they were edited by hand |

### FR-DEC-002 — One SKILL.md teaches agents to write decision requests through buildergate.decision.guide