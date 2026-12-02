# Cause candidates

1. **high** — an inbound hello whose node equals the name of an outbound link this server holds is refused with `PEER_NAME_IN_USE`; when both servers hold a link to each other, both refuse.
   - `server/src/services/peer/peerLinkManager.ts:510-514` (HEAD)
   - Mutual links are created because redeeming a code never checks whether the issuer already links here: `server/src/services/messenger/contacts.ts` redeemContactCode.
   - Smallest failing unit: two `createPeerLinkManager` instances each holding a link to the other.

Related requirement: FR-MSG-008 AC-4 (pasting a connection code connects without the other side accepting). Guard to keep: FR-MCP-016 AC-6 test "a hello under the name of a link this server dials is refused …" (impostor case).
