# Attempts

| # | stage | cause | test | result |
|---|---|---|---|---|
| 1 | 1 | mutual outbound links refuse each other (peerLinkManager.ts:510-514) | server/src/services/peer/peerLinkManager.test.ts — "FR-MSG-008 AC-4: two servers that each hold a link to the other (mutual connection codes) end connected" (case appended) | **red** — reproduced |
