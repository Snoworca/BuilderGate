# Strict reviewer brief (r2 window review, round 2 — re-review)

- Worktree: /home/beom/work/git/BuilderGate/.claude/worktrees/lane-2026-11-28.BuilderGate.messenger-team-feedback-wave-4
- Do NOT modify tracked files or commit. Temporary probes only under /tmp/claude-1000/-home-beom-work-git-BuilderGate/b72c143f-10c4-4318-bee4-b23096fdcf41/scratchpad/rev2/ (or temporarily in the worktree if imports need it); delete them and leave `git status` unchanged except the pre-existing untracked .kiwi/ entries. Never touch processes on TCP 2001/2002. No Playwright.
- ROUND RANGE (this round's denominator): `git diff -U0 8974a954644d7cfc7a6b123018ea3b432ea0ffd9 HEAD -- <path>` (read with context as needed; 8974a954 is the tree the round-1 review read; HEAD is the tree after the round-1 fixes). Full lane window for context only: a8617bc154294369a4654843184dd784ef51fc42..HEAD.
- Requirements read-only: `speckiwi show <ID> --root <worktree> --json` for FR-ARCH-001, FR-MSG-014, FR-MSG-019. Frozen design: docs/research/messenger-team-feedback/design/00.design.md; mockup docs/design/messenger-context-menu.html.
- Host decisions already taken (do not re-raise as defects): a corrupt/empty lan.json behaves like a missing one (on by default, D-025); binding at boot without lan.json is intended (D-025); AC-8 lines name the MCP port without its number (D-027); the invited-line kick keeps its confirmation (D-034); the room-row menu still fetches room detail because RoomSummary has no createdBy and new server capability is forbidden (FR-MSG-019 AC-1); FR-MSG-019 AC-9 manifest reseal is done by the host.
- Previously dismissed clean-code items (do not re-raise): splitting messengerContextMenu.ts by size; pre-existing connected-contacts-set duplication; RoomList calling messengerApi.room; import ordering; LanStatus mirrored between server and frontend.
- Round-1 blocking findings (judge whether each is now resolved by the code in the round range; report resolved ids in "resolved_findings", and re-list any unresolved one with its original id):
- A-FND-001: Contact, person and session rows announce only the name; aria-label hides the visible state text (frontend/src/components/Messenger/RoomList.tsx 249)
- A-FND-002: role=button rows contain real buttons (session 'Take out', system-line 'Remove') (frontend/src/components/Messenger/MembersPanel.tsx 131-147)
- A-FND-003: AC-4 panel path is only checked by source regex; a 'Take out' button that does nothing passes every test (tests/unit/messengerContextMenu.test.ts 342-361)
- A-FND-004: Composer's cross-room insert guard is untested (frontend/src/components/Messenger/Composer.tsx 67-78)
- A-FND-005: Room-menu 'Leave room' → onLeftRoom path is untested (frontend/src/components/Messenger/RoomList.tsx 109)
- B-FND-001: AC-3/AC-4 'panel and menu share the confirming action' is checked only by source-text regexes, which pass while the panel button removes a session without asking (frontend/tests/unit/messengerContextMenu.test.ts 287-294, 342-359)
- B-FND-002: The stale-menu guard in useMessengerMenu.show (a slow room fetch must not replace a newer menu) has no test; the harness's hold/release built for it is never used (frontend/tests/unit/msgrDomHarness.ts 72-95)
- B-FND-003: FR-ARCH-001 AC-5 'rendered dimmed and non-activatable' has no rendered test; making disabled items clickable or Enter-activatable breaks no test (frontend/tests/unit/sharedContextMenuDom.test.ts 1-66)
- B-FND-004: The messenger's own focus restore on menu close is not pinned by any test; the 'Esc gives the focus back to the row' assertion is satisfied by ContextMenu itself (frontend/tests/unit/msgrMenuDom.test.ts 75-90)
- C-FND-001: Messenger state projection drops receivingByDefault, so the AC-9 firewall notice depends on a second request that may silently fail (server/src/services/messenger/lanListener.ts 80-82)
- C-FND-002: AC-8/AC-9 dialog wiring is verified by source-text regexes that pass when the lines are no longer rendered (frontend/tests/unit/messengerWindowModel.test.ts 331-389)
- C-FND-003: MCP port-purpose line ends with a dangling parenthetical that reads as if the port were the contacts dialog (frontend/public/locales/messages.ko.json 541)
- A-FND-006: Long press on a nested button opens the row menu and may also click that button (frontend/src/components/Messenger/messengerContextMenu.ts 443-449)
- Your job: (1) decide resolution of the round-1 findings above; (2) find NEW defects introduced or exposed by the round-range changes (P1 correctness vs AC, P2 regressions/side effects, P3 security, P4 error handling, P5 performance, P6 test quality — behavioural, would they fail if code broke?, P7 i18n/accessibility, P8 maintainability).
- Tests: strip-types suite `cd frontend && node --experimental-strip-types --test tests/unit/messenger*.test.ts tests/unit/contextMenu*.test.ts tests/unit/i18nGuards.test.ts tests/unit/tsconfigTestMembership.test.ts`; jsdom suite `cd frontend && npx tsx --tsconfig tsconfig.test.json --import ./tests/unit/assetStubLoader-register.mjs --test tests/unit/msgrMenuDom.test.ts tests/unit/msgrResidualDom.test.ts tests/unit/sharedContextMenuDom.test.ts tests/unit/msgrRowActionsDom.test.ts tests/unit/msgrLanNoticeDom.test.ts`; `npx tsc -p tsconfig.test.json --noEmit` (known: messengerModel.test.ts:471, MosaicContainer.tsx:961); server `cd server && npx tsx --test src/services/messenger/*.test.ts src/routes/messenger*.test.ts`.
- keep/drop: "keep" ONLY with execution proof (exact command, its output, intended output). Unproven functional claims → "residual" (attempt proof first; only use residual when proof is truly impossible and explain why). Style/naming/ordering/comment → "drop" with drop_reason. Clean-code issues (duplication, over-abstraction, naming, size, mixed responsibility, dead code) → separate "clean_code" list with principle + file:line.
- Coverage rows (machine-checked): one row per file in the denominator below {file, hunks_total, anchors[], findings[]}; anchors count == hunks_total, one per DISTINCT hunk content of the ROUND RANGE diff (identical trimmed +/- content counts once; blank-only hunks excluded). Each anchor must be an ENTIRE added/removed line verbatim (+/- prefix allowed) or ONE code symbol token on such a line — never a partial line or a comma list; no @@ headers/paths; no duplicates within a row.
- Denominator (round range):
[
{"file":"frontend/public/locales/messages.en.json","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/public/locales/messages.ko.json","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/src/components/Messenger/MembersPanel.tsx","hunks_total":4,"raw":4,"blank":0},
{"file":"frontend/src/components/Messenger/MessageItem.tsx","hunks_total":3,"raw":3,"blank":0},
{"file":"frontend/src/components/Messenger/Messenger.css","hunks_total":2,"raw":2,"blank":0},
{"file":"frontend/src/components/Messenger/RoomList.tsx","hunks_total":2,"raw":2,"blank":0},
{"file":"frontend/src/components/Messenger/messengerContextMenu.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tests/unit/messengerContextMenu.test.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tests/unit/messengerWindowModel.test.ts","hunks_total":4,"raw":4,"blank":0},
{"file":"frontend/tests/unit/msgrLanNoticeDom.test.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tests/unit/msgrResidualDom.test.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tests/unit/msgrRowActionsDom.test.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tests/unit/sharedContextMenuDom.test.ts","hunks_total":1,"raw":1,"blank":0},
{"file":"frontend/tsconfig.test.json","hunks_total":1,"raw":1,"blank":0},
{"file":"server/src/services/messenger/lanListener.test.ts","hunks_total":2,"raw":2,"blank":0},
{"file":"server/src/services/messenger/lanListener.ts","hunks_total":2,"raw":2,"blank":0}]
- Output: write ONLY a JSON file to .kiwi/sessions/2026-11-29.buildergate.self-w4r2review/analysis/review_round2.json with shape {"resolved_findings":[ids],"findings":[{"id":"R2-FND-nnn" or original id,"axis","verdict":"keep|drop|residual","evidence":{"command","output","intent_output"},"drop_reason","title","location":{"file","line_range"},"description","suggested_fix","is_behavioral","tags"}],"clean_code":[{"id":"R2-CC-nnn","principle","location":{"file","line_range"},"description"}],"coverage_rows":[...]} and reply with a short summary.
