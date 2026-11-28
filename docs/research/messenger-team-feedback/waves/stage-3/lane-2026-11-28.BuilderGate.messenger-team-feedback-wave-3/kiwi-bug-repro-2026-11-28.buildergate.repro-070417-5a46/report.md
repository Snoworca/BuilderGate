# kiwi-bug-repro report — issue #277

- **Result**: `reproduced` (stage 1, attempt 1)
- **Symptom**: two servers that each hold a link to the other never connect.
- **Most likely cause** (high): `server/src/services/peer/peerLinkManager.ts:510-514` refuses an inbound hello whose node names an outbound link this server holds (`PEER_NAME_IN_USE`); with links in both directions both sides refuse. Mutual links arise because redeeming a connection code does not check whether the issuer already links here.
- **Related requirement**: FR-MSG-008 AC-4 (pasting a connection code connects without acceptance) — contradicted, so a bug. Guard that must stay green: FR-MCP-016 AC-6 impostor tests in the same file.
- **Reproduction test**: `server/src/services/peer/peerLinkManager.test.ts` — `FR-MSG-008 AC-4: two servers that each hold a link to the other (mutual connection codes) end connected` (appended case)
- **Red output** (`cd server && npx tsx --test src/services/peer/peerLinkManager.test.ts`):

```
✖ FR-MSG-008 AC-4: two servers that each hold a link to the other (mutual connection codes) end connected
  + actual - expected
    actual: [ 'disconnected', 'disconnected' ],
    expected: [ 'connected', 'connected' ],
```
