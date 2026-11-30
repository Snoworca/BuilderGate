# Stage 1 partition

- Lanes: 1 — wave-1 (FR-MCP-016, FR-MSG-004; #268 paste retry, MCP-port messenger keys).
- Write set: 14 paths from lanes.lock.json; exclusive-lane hubs roomService.ts and the locale catalogs are owned by this lane alone in this stage.
- Host-only: consumer manifest reseal (server/src/index.ts is catalogued), docs/spec replay.
- Review: one lane per stage by graph shape (every later wave depends on an earlier one); no split to review. Decided under --auto.
