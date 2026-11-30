# kiwi-srs-feasibility — messenger (2026-11-28.buildergate.messenger.v01)

- Target: messenger. Mode: live (speckiwi CLI with --root; the MCP server is bound to another root).
- Evaluated: FR-MSG-017 (71, medium), FR-MSG-018 (60, medium), FR-MSG-019 (83, high). Verdict: conditionally-ready.
- Policy: .kiwi/feasibility-policy.yaml (medium → evolving). Applied draft → evolving for all three; no user-confirmation items.
- Verification: eval_iter1.json — critical 0, high 0, medium 5, low 3.
- Ordering for wave decomposition: FR-ARCH-001 and #277 (FR-MSG-008 AC-9..16, 18, 19) first; FR-MSG-017 server before UI; FR-MSG-019 AC-6 after FR-MSG-017; FR-MSG-018 last. FR-MSG-008 AC-17 (#272 failure causes) may follow FR-MSG-017 (medium finding 3). roomService.ts, contacts.ts, RoomList.tsx and MembersPanel.tsx are shared hot files.
