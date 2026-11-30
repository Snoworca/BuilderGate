# Architecture fit — messenger team feedback (#265 #268 #271 #272 #273 #275 #277)

Investigator: architecture-fit. Base: HEAD `9c0d46aa`. Read-only survey; line numbers are HEAD.

## 0. Module map (what already exists)

| Layer | Module | Role relevant to this run |
|---|---|---|
| Peer transport | `server/src/services/peer/peerLinkManager.ts` | One WebSocket per link, both directions call over it. `peers` map keyed by link name (outbound) or hello `node` (inbound). `handleHello` (:494-526) authenticates first, then refuses `PEER_NAME_IN_USE` if an outbound link of that name exists (:510-514). Dialer receiving `bye PEER_NAME_IN_USE` backs off to the longest wait (:574). `syncLinks` (:243-268) lets a new outbound link take an inbound peer's place (drops its conn, keeps outbox). `onConnected` hook (:77). |
| Peer auth | `server/src/services/messenger/peerAuth.ts`, `keys.ts` | Messenger keys first (pairing token -> contact key bound to node on first use, ticket -> room key), then MCP fixed key (only via MCP listener, never via LAN listener). |
| Contacts / net | `server/src/services/messenger/contacts.ts` | `redeemContactCode` (:389-408) creates an outbound `kind:'contact'` link whose `accessKey` is the one-time pairing token; `roomLinkElsewhere` / same-server merge (FR-MSG-008 AC-8, commit `c83aafe1`); `onPeerConnected` (:654) renames links to the remote's real name. Uses a promise chain `serially` (not a blocking lock). |
| Rooms | `server/src/services/messenger/roomService.ts` (2108 lines) | Host-centric room model. Server-to-server calls are `ROOM_PEER.*` tools (:70-85) dispatched by `roomPeerTools.ts`, transported with `peerLinkManager.call` (`index.ts:1889`, scope `mcp:room`). `onLinkConnected(name)` hook already called from `index.ts:1840`. Paste pipeline `pasteBatch`/`pasteOnce` (:1586-1640). |
| LAN listener | `server/src/services/messenger/lanListener.ts` | Dedicated messenger port (MCP port + 1), allow-list, `receiving` default false (fallback :248). |
| MCP listener | `server/src/index.ts:1793-1830` | `/mcp/peer` on the MCP port also accepts messenger keys (same `peerLinkManager.accept`). |
| Frontend | `frontend/src/components/Messenger/*` | `RoomList`, `RoomView`, `MembersPanel`, `JoinDialog`, `RoomFormDialog`, `ContactsDialog`, `useMessenger`; zero `onContextMenu`. |
| Shared menu | `frontend/src/components/ContextMenu/*` | `ContextMenu.tsx` normalizes via `contextMenuModel.ts` `normalizeContextMenuItems` (drops actionless childless items, :54-57). Used by Grid, Sidebar, Terminal, MetadataBar, Git chip. |
| i18n | `frontend/public/locales/messages.{en,ko}.json` | All UI strings; FR-MSG-013 AC-5, FR-I18N-003. |

## 1. Per-issue fit

### #275 — disabled menu items vanish (bug, frontend, smallest)
- Owner: `frontend/src/components/ContextMenu/contextMenuModel.ts` `normalizeLevel`. Fix: keep an item when `disabled === true` even without `onClick`/children. Do not add no-op `onClick` in callers (`gitChipMenu.ts:30,33`) — that duplicates the rule in every caller.
- Invariant: FR-ARCH-001 AC-2/AC-3 still omit actionless, childless, non-disabled items and parents whose children were all removed; separator cleanup (AC-4) unchanged. A disabled leaf must remain non-activatable (shared menu already ignores clicks on disabled).
- Test: repro `frontend/tests/unit/contextMenuDisabledItems.test.ts` (skipped). Restore title `FR-GIT-003 AC-2: …`.
- Dependency: **must land before #273** (messenger menu uses "dim + reason" for state-blocked items).

### #273 — messenger right-click menu (frontend only, first release)
- Owner: `frontend/src/components/Messenger/` (`RoomList`, `RoomView`/`MessageItem`, `MembersPanel`, `ContactsDialog`). Reuse the shared `components/ContextMenu` (same as Grid/Sidebar/Terminal); no new menu component.
- Mockup decision (adopted): first release has no server change; hide items without permission, dim + reason only for state-blocked items; date dividers / empty log space keep the browser menu; message keyboard navigation in first release; "remove session" gets the same confirm in panel and menu.
- No duplication: menu actions (kick, leave, transfer host, add contact, copy invite code) must call the same functions the panel buttons call — move them to one shared module (e.g. a `messengerActions` helper next to `useMessenger.ts`) and have both panel and menu call it.
- i18n: new keys `messenger.menu.*` in both catalogs; reuse existing keys (`messenger.settings.leave`, `messenger.members.remove`, `messenger.invite.code`, `messenger.settings.transfer`, `messenger.settings.continue`, `messenger.copied`). No Korean literals in `src`; no particle right after `{name}`.
- Dependencies: #275 (dimmed items). Room-list menu items for "public room not joined" rows come from #265; implement #273 against current rows and let #265 add its row menu, or sequence #265 first.

### #268 — received messages sometimes not pasted (bug, server)
- Owner: `roomService.ts` paste pipeline (:1540-1640) on the session-owner server; `delivery.ts` for backlog. Cause C1: a transient refusal (input gateway busy while a viewer replays, `SessionInputGateway.ts:131-134`; `AGENT_NOT_READY` when DECSET 2004 is off) is final — the message is marked handled and never retried; the room shows only `PASTE_FAILED` without a reason (`:2102-2107`).
- Extend, do not duplicate: add a bounded retry inside the existing per-session paste queue (the batch queue that already coalesces messages, FR-MSG-004 AC-3), with timer from the injected clock; surface the specific reason through the existing receipt path (`ROOM_PEER.receipt` -> `hostReceipt` -> `skippedReasons`) instead of a new channel.
- Invariants: still never paste into the sender's session or non-agent shells (FR-MSG-004 AC-1); ordering per session preserved; no blocking locks — keep the promise-chain/queue style (`serial`, per-session queue). FR-MSG-016 AC-1 (never held) unchanged.
- SRS: FR-MSG-004 gets a new AC (retry policy + visible reason); FR-MSG-002 AC-4 receipt text may need the reason list.
- Independent of other issues.

### #265 — public/hidden rooms, room-list broadcast
- Owner: `roomService.ts` (host side) + `types.ts` `RoomSettings` (add `visibility: 'public' | 'hidden'`; legacy rooms read as hidden per mockup) + `roomStore.ts` persistence; frontend `RoomList.tsx`, `RoomFormDialog.tsx`.
- Mechanism to extend: new `ROOM_PEER` tools (e.g. `buildergate.room.peer.directory` push and/or pull) in `roomService.ts` + `roomPeerTools.ts`, sent with the existing `transport.call` (`peerLinkManager.call`, scope `mcp:room`). Reconnect exchange hooks `roomService.onLinkConnected(name)` (already wired at `index.ts:1840`). Joining a listed public room reuses `ROOM_PEER.join`; "approve before letting in" reuses the FR-MSG-009 AC-3 approval card (`ROOM_PEER.approval`).
- Invariants:
  - Only the host announces its own public rooms, only to **its contacts** (contact-kind keys/links). Room-key (ticket) links must not receive directory entries of other rooms (FR-MSG-009 AC-2 / `guardMessengerPeerCall` restricts room-key callers to their rooms — a directory tool must be callable only by contact-scope actors). "Exchange known room lists on reconnect" must not relay third-party rooms (mockup PO question 1; recommendation: host's contacts only).
  - Hidden -> public toggle by creator only; public -> hidden must send a removal.
  - Directory entries carry name, host, people count — not member names (mockup).
  - Unread badge not incremented by newly announced rooms (FR-MSG-013 AC-1 unchanged).
- Dependencies: #277 (two servers that are contacts must actually be connected for broadcast to work in mutual-code cases); #272 (exchange on connect); #273 row menu.

### #271 — add-contacts dialog on join
- Owner: frontend `JoinDialog.tsx`/new dialog in `Messenger/`, server `contacts.ts` (code creation/redeem) + `roomService.ts` (host relays).
- Mechanism to extend: existing connection code (FR-MSG-008 AC-4: `connectionCode()` / `redeemCode()`), relayed by the host through a new `ROOM_PEER` tool (host forwards opaque payload, does not open it — same pattern as `ROOM_PEER.forwardInvite`). Existing-member acceptance card = mockup option (가)-B; failure leaves the joiner in the room with the room key (option (나)-A). Code made right before connecting, never pre-made.
- Invariants: contact scope unchanged (PRD-16); dialog text describes the real scope (session list/search, paste, room messages), not "MCP tools". Room-key permission (FR-MSG-009 AC-2) unchanged until acceptance. `LAN_OFF` is returned instead of a code when the accepting PC does not receive.
- Dependencies: **#277** — the host and a room-key participant both turning into contacts is exactly the H2 mutual-link case; without #277 the new contact link and the existing room link refuse each other. Also benefits from #272 (receiving on by default; otherwise most codes fail with `LAN_OFF`).

### #272 — one code = contact + room list; MCP port vs messenger port
- Owner: `lanListener.ts` (default `receiving: true` for new installs — keep saved settings), `index.ts:1793-1830` + `peerAuth.ts` (stop accepting messenger keys on the MCP listener `/mcp/peer`), `contacts.ts` (stored contacts with MCP-port URLs: migrate or keep accepting until checked), frontend `ContactsDialog.tsx` + MCP settings tab (one line each: port and purpose).
- Mechanism to extend: `peerAuth.createPeerHelloAuthenticator` already branches on `via === 'lan'`; the change is to make the non-LAN branch refuse messenger keys (fixed key only). Room-list exchange after redeem reuses #265's `onLinkConnected` path — no second exchange path.
- Invariants: LAN allow-list default internal ranges (FR-MSG-014 AC-4); MCP fixed key never accepted through LAN listener (contract §7); FR-MSG-014 AC-6 (no address in codes while the listener is not open). Connection-failure reasons (firewall / receiving off / `LAN_ADDRESS_DENIED` / offline) distinguished in the UI.
- Risk: removing messenger keys from the MCP port breaks contacts saved with a 3333 URL — needs a migration rule (rewrite to the LAN port when the remote advertises one, or a grace period) decided in SRS.
- Dependencies: #265 (list exchange), #277 (one link per pair), #271 consumes the default-on listener.

### #277 — mutual links deadlock
See section 2.

## 2. #277 design: one link per server pair without trusting inbound connections

### Facts
- Mutual codes: A has outbound `B` (key = B's pairing token), B has outbound `A`. Each refuses the other's hello with `PEER_NAME_IN_USE` (:511-513); both dialers then wait the longest backoff (:574) forever.
- `handleHello` authenticates **before** the name check, so the first refused hello still consumes the pairing token and binds a contact key to that node (`keys.ts` `authenticate`). After one round, each side holds a contact key bound to the other's node name.
- The two FR-MCP-016 AC-6 impostor tests (`peerLinkManager.test.ts:628-655`) model an attacker holding a valid key who sends a hello under the name of a link the server dials, while that link is either connected to the real server or failing to connect (socket closes). In neither case does the server's own dial receive `bye PEER_NAME_IN_USE`.
- Three earlier designs let an inbound hello take an outbound link's place and were hijackable (name pre-bound with an open ticket / unused code; proof secret = shared or copy-pasted key). PRD-15 excludes that whole family.

### Design (two parts, both keep `handleHello` unchanged)

**Part 1 — prevention (messenger layer, `contacts.ts` + one `ROOM_PEER`-style tool).** When the user adds as a contact a node that is already connected to this server over an authenticated link (typically an inbound room link, case H2), do not create a second link. Issue a contact key for that node (`keys.issueContactKey(node)`) and send it over the existing authenticated connection with a new peer tool (e.g. `buildergate.room.peer.contact-upgrade`, contact-or-room-scope callable, host -> participant). The receiver replaces the accessKey of its own outbound link to this server and sets `kind:'contact'` (the reverse of FR-MSG-008 AC-8's same-server merge, which `c83aafe1` already does on the dialing side). Trust comes from the link the receiver itself dialed (its URL, pinned fingerprint under HTTPS), not from an inbound hello.

**Part 2 — tie-break for simultaneous mutual links (local decision, messenger layer).** A side gives up **its own outbound link** — it removes the link from its settings and keeps the contact as an "inbound contact" (a node that holds a contact key here, `keys` "contacts that dial this server") — only when all of these hold:
1. its own dial to the link's configured URL (TLS fingerprint pinned under HTTPS) was answered `bye PEER_NAME_IN_USE` — evidence produced by the server it chose to dial, which only says that server has an outbound link under our node name;
2. it holds a contact key bound to that remote node (the remote demonstrably has a way in);
3. a deterministic local rule says it is the one to yield: compare own `nodeName` with the remote's node name case-insensitively (e.g. the greater name yields). The remote name is the contact's stored real name (renamed on connect, FR-MSG-008 AC-8) or is carried in the `bye` frame as `node` (one optional field; `bye` before auth is already allowed by FR-MCP-016 AC-4).
4. the link is a messenger link (`kind` `contact`/`room`); kind-less MCP links (FR-MCP-019/020, shared fixed key) never yield.

After removal, this server is in the ordinary one-directional contact state that already exists today (only the other side dials). The other side's next retry is accepted by the normal hello path. Peer manager change is at most: expose the refusal code on the status/a hook (`onRefused(name, code, remoteNode?)`) and, optionally, shorten the wait after a yield; `handleHello` is not touched.

### Why the impostor tests stay green
- Test 1 (corp connected to real azure): corp's dial is welcomed, never refused -> condition 1 false -> corp never yields -> the impostor's hello is still refused `PEER_NAME_IN_USE`; the impostor's own status records `PEER_NAME_IN_USE`, exactly as asserted.
- Test 2 (azure offline): corp's dial ends with a socket close, not `bye PEER_NAME_IN_USE` -> no yield -> queued message waits, impostor refused.
- An attacker cannot manufacture condition 1: only the server at the configured URL can answer our dial, and it answers `PEER_NAME_IN_USE` only if it itself holds an outbound link under our name. If that server is misconfigured (its link points elsewhere), yielding costs connectivity only; no traffic is redirected, because after yielding we accept a hello under the remote's name only through the normal key check, and with condition 2 the remote's node is already bound to its contact key.
- Nothing ever lets an inbound connection replace a live or wanted outbound link, so the PRD-15 exclusion holds. The yield is a configuration change made by the yielding server from its own evidence, not a trust decision about an incoming socket.

### Test placement
The skipped repro in `peerLinkManager.test.ts` drives two bare managers with no messenger layer, so a design that keeps `handleHello` unchanged cannot satisfy it unchanged. Recommended: keep the case in `peerLinkManager.test.ts` only if the minimal `onRefused` hook is added and the test wires a yield callback that calls `applySettings` without the link; otherwise move the repro to the messenger integration level (`contacts.test.ts` / `peerLinkIntegration.test.ts`) with two contact services. Add negative tests: no yield on socket close, on `PEER_AUTH_FAILED`, for kind-less MCP links, and when no contact key is bound to the remote.

### Open points for SRS
- Which side yields (name order) must be written as an AC so both sides agree across versions; renames are already blocked while contacts exist (FR-MSG-008 AC-2), so the order is stable.
- UI: the yielding side's contact must still show "connected" (status of the inbound peer under the same name).

## 3. Cross-cutting invariants (apply to every wave)
- Security: never let an inbound connection take an outbound link's place (PRD-15); FR-MCP-016 AC-6 impostor tests stay green; MCP fixed key never via LAN listener; room-key callers reach only their rooms' tools (`guardMessengerPeerCall`, FR-MSG-009 AC-2).
- Contact scope unchanged (PRD-16).
- i18n: UI strings only in `frontend/public/locales/messages.{en,ko}.json`; no Korean literals in `frontend/src`; FR-MSG-013 AC-5.
- Concurrency: no blocking locks; keep the promise-chain (`serially`, `serial(roomId, …)`) and per-session queue patterns; maps keyed per room/node.
- One mechanism per concept: server-to-server messenger calls are `ROOM_PEER.*` over `peerLinkManager.call`; codes are bgc1 connection codes; menus are the shared `ContextMenu`.

## 4. Dependencies and suggested order

```
#275 ──> #273
#277 ──> #271
#277 ──> #265 ──> #272 (list exchange on connect)
#272 (listener default on) ──> #271 (fewer LAN_OFF failures)
#268 independent
```
Suggested waves: W1 {#275, #268, #277}; W2 {#273, #265}; W3 {#272, #271}. #265 and #272 both touch `roomService.onLinkConnected` and `contacts.ts`; #271 and #277 both touch `contacts.ts` — serialize those pairs or assign them to one worker.

## 5. SRS scopes
- `MSG` (`docs/spec/50.messenger.srs.md`): #265, #268, #271, #272, #273, #277.
- `MCP` (`docs/spec/40.mcp-session-orchestration.srs.md`): #272 (MCP listener stops taking messenger keys — FR-MCP-016/019/024/027 context), #277 (FR-MCP-016 AC-6 guard; optional `bye.node` field).
- `GIT` (`docs/spec/47.git-viewer.srs.md`): #275 (FR-GIT-003 AC-2).
- `ARCH` (`docs/spec/10.product-architecture.srs.md`): #275 (FR-ARCH-001 AC-2/AC-3 normalization rules), #273 (shared context menu).
- `I18N` (`docs/spec/45.i18n.srs.md`): #273, #265, #271 (new catalog keys; FR-I18N-003 externalization).
