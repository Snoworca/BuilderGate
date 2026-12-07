# Messenger attachments, notice opt-out and send speed — architecture

Run 2026-12-06.BuilderGate.messenger-attachments. Issues #361, #362, #363.
Evidence for every statement about existing code is in `code_context.json`.
Nothing here was measured; delay figures come from constants in the code.

## 1. #363 — sending is slow

### 1.1 What happens today

The user's guess was that targets are served one by one. The code says otherwise:
delivery to other servers (`pushDeliver`) and to different sessions is already concurrent.
The wait comes from three other places.

1. On the keeping PC, `roomService.send` does not answer until every paste into local
   agent sessions for that message has finished. One paste is: write text, sleep
   1000 ms + 50 ms per KB (cap 10 s), press Enter. So each send costs at least one second
   whenever a local agent session receives it, and more when that session is busy.
2. The browser shows nothing until the answer arrives and a second request (room reload)
   finishes. The text stays in the box and the send button stays disabled.
3. On a member PC, `send` waits for the keeping PC to number the message. With a
   half-dead link this is up to 30 s.

Smaller costs: each receipt saves the whole receipts file with fsync inside the room
chain; every change rewrites the whole state file; the 5 s `tick()` handles rooms one
after another and has no guard against overlapping runs.

### 1.2 Recommended design

Server
- `send` answers as soon as the message is durable: after number + log append on the
  keeping PC, after the outbox write on a member PC. Pastes are detached (`track`).
  Their results already travel as receipts and reach the browser through
  `messenger:changed`, so no new channel is needed.
- The answer keeps its shape: `{messageId, seq, status, held, delivery}`, where
  `delivery` now means "planned" — `{pasted: 0, waiting: n}`. Agents read the final
  state from `room.history` receipts. This changes FR-MSG-007 AC-2 and the tests listed
  in `code_context.json`; they must be rewritten to read receipts.
- A paste that is refused at once (FR-MSG-004 AC-9) is still reported as a receipt.
- Member PC: the `post` call to the keeping PC is raced against a short wait (default
  1 s, injected `sleep`). If the wait wins, answer `waiting-host` and let the call
  finish in the background; the outbox and the existing sync already cover a lost call.
- The REST body takes an optional `clientMsgId` made by the browser
  (`^cm_[A-Za-z0-9]{8,40}$`). A repeat with the same id returns the stored message
  instead of a second one. This makes a retry safe.
- Fan-out stays `Promise.allSettled`-style: one detached call per target, each with its
  own timeout (the peer link's 30 s), no shared wait. `flushReceipts` and the per-room
  body of `tick()` become `Promise.allSettled` over rooms, with a per-room "already
  running" flag (a Set of room ids, checked before starting) so a dead host cannot hold
  other rooms and runs cannot overlap.
- Order is not affected: the keeping PC assigns numbers inside `serial(roomId)`, and a
  member applies strictly seq + 1. Receipts are merged per seq in the ledger.
- No lock is added. Everything is a per-key promise chain or a concurrent map.
- Optional, same wave if cheap: coalesce `persist()` (one save per burst) and move
  `saveReceipts` out of the room chain into its own per-file chain.

Browser
- On send: clear the box at once, add a pending row with the client-made id, show a
  small spinner on that row (`is-sending` exists; add the spinner from the UI kit).
- Sends from one room go through a per-room promise chain so their order is kept.
- When the server row with the same `clientMsgId` arrives, `mergeRoomMessages`
  replaces the pending row. No reload is awaited.
- On failure the row turns into a failed state with "retry" and "remove"; retry reuses
  the same id.

### 1.3 Alternatives

| Option | Gain | Cost |
|---|---|---|
| Only the browser pending row | hides the wait, no contract change | agents calling `room.send` still wait a second or more |
| Shorter Enter delay | faster pastes | the delay exists because agents lose the Enter key otherwise (FR-MCP-002); wrong place to save time |
| Recommended: detach pastes + pending row | real and perceived speed | `delivery` in the answer becomes "planned"; tests and three ACs change |

### 1.4 Tests without network, disk or clock

`testHarness.ts` (FakeNetwork, FakeServer with `pasteMs`, injected clock and sleeps)
covers all of it: a send with a 5 s paste must answer before the paste ends; two rooms,
one with a dead host, must both be synced in one tick; a repeated `clientMsgId` gives
one message. Browser model tests cover the pending row merge, order and failure state.

## 2. #362 — "do not show again" for the move suggestion

PRD-33 is decided: one click hides the notice in every room of this PC, and it can be
turned on again in settings.

- `MessengerSettings` gets `hideMoveSuggestion?: boolean` in
  `data/messenger/settings.json`.
- The banner in `RoomView.tsx` gets a "do not show again" button. It calls
  `PATCH /api/messenger/settings {hideMoveSuggestion: true}`.
- `state()` returns the flag; `moveSuggestion()` returns null when it is set.
- The messenger settings show a switch to turn the notice back on.
- Two existing spots must change first, or a later webhook save erases the flag:
  `roomService.setWebhook` replaces the whole settings object, and the store's
  `load()` keeps only `webhookUrl`. Both become "merge known keys".

Alternative: a per-room flag in `RoomMeta` (as for the join notice). Rejected: the user
would click once per room. Alternative: browser `localStorage`. Rejected: the notice
would return on every other browser and phone.

## 3. #361 — files and photos in rooms

### 3.1 Transport (the main decision)

A message carries only a description of each file:
`attachments: [{id, name, size, mime, kind, width?, height?, thumb?}]`.
`id` is the lowercase hex SHA-256 of the bytes. `thumb` is an optional JPEG preview
(320 px, at most 30 KB) made by the uploading browser. No address and no token is
stored in the log, so a log never leaks access.

Bytes travel on three paths.

1. Browser to its own server — main HTTPS origin, existing login.
   `PUT /api/messenger/rooms/:id/files?name=…` with the raw bytes as body (one request
   per file, `storeUploadBody` into a staging file, hash while streaming, rename into
   the store). Download: the browser asks for a one-use, 60 s link and opens it
   (`attachment`, `nosniff`). A phone uses the same origin, so it needs nothing new.
2. Server to server over HTTP — the "HTTP address" of the user decision.
   The PC that has the file serves `GET /mcp/room-file` on its LAN listener (the same
   place and allow-list as contact requests, TLS certificate pinned by fingerprint).
   The asking PC first gets a grant over the peer link (`room.peer.fileGrant`):
   address list, fingerprint, and a token that is HMAC-signed, expires in 10 minutes
   and names the room, the file and the asking node. The token is sent in the
   `Authorization` header, never in the URL, so it cannot land in a log or a history.
   `Range` is honoured for resume.
3. Server to server over the peer link — fallback.
   When HTTP is not reachable (LAN receiving off, one-way reachability, different
   networks) the asking PC reads the file in 512 KiB pieces with
   `room.peer.fileChunk {roomId, id, offset}` and checks the hash at the end.
   The peer link already works wherever the room works, so a file is reachable
   wherever a message is.

Who serves: members ask the keeping PC. The keeping PC pulls each new file from the
uploader right after it numbers the message (background, PRD-21) and also on demand.
If the keeping PC does not have it yet it answers "ask the uploader" and the member
tries the uploader (PRD-22). When the holder is off, the answer is an immediate
`FILE_UNAVAILABLE`; nothing waits.

Access rule on the serving side: the asking node is a joined member of the room and the
id appears in that room's log or outbox. An in-memory index (room → ids) is built from
the logs at start and updated on append.

Alternatives

| Option | Why not |
|---|---|
| Bytes inside the message | 1 MiB frame limit, logs grow without bound |
| Push the file to every member at send time | wastes disk and time for files nobody opens; conflicts with on-demand (PRD-22) |
| Login session of the other server instead of a token | servers have no login on each other; a signed room-scoped token is the smallest grant |
| Long-lived public share link | PRD-39 excludes identity checks; a permanent link would be an open door. Not in v1 |
| HTTP only, no peer fallback | files would fail in exactly the setups where messages work |
| Peer chunks only, no HTTP | works everywhere but is slow for large files and ignores the user decision |

### 3.2 Store

- Path: `<files dir>/<first 4 characters of id>/<id>` (user decision). One store for
  all rooms; equal files are stored once.
- The name on disk is only the hash. The display name is data in the message.
- Upload goes to `<files dir>/.staging/`; after hashing it is renamed into place
  (or dropped when the file already exists).
- Staged or stored files that no message refers to are removed after 1 hour and at
  start (PRD-23).
- An in-memory index `id → {size, storedAt}` is rebuilt from the directory at start.

### 3.3 Limits and automatic removal

- Per-file limit (default 25 MB, setting). Checked from `Content-Length` before any
  byte and again while streaming. The same limit applies to agents and to fetches from
  other servers.
- Storage limit (default 1 GB, setting). After each stored file, when the total is over
  the limit, the oldest stored files are removed until it fits. An upload is never
  refused for space (PRD-10). Logs are not counted and are never removed.
- What a message shows afterwards: the card and its preview stay. On a member PC the
  file is simply fetched again on demand. On the keeping PC removal is final for the
  room unless the uploader still has it, so the keeping PC appends a system event
  (`files-removed` with the ids) and every screen shows "removed file" on that card.
- A file being read is not removed (open handles are counted in the index).

### 3.4 Photos

Originals by default. When the setting "resize large photos" is on and the long side is
over 2560 px, the browser redraws the photo on a canvas and encodes JPEG. Location data
is dropped only as a side effect of that re-encode; an original is never altered
(PRD-27). The preview is always made in the browser. The server has no image library
(PRD-38); it only reads the first bytes to confirm PNG, JPEG, GIF or WebP. Orientation:
`createImageBitmap` with `imageOrientation: 'from-image'` so a resized photo is
upright.

### 3.5 Moving the storage directories

Two settings: files directory and conversation directory. Only the blob store and
`rooms/` (logs, outboxes, receipts) move. `rooms.json`, `invites.json`, keys,
contacts, `lan.json` and `settings.json` stay in `data/messenger`: they hold tickets
and keys, and `settings.json` must be findable before the new place is known.

Procedure, on the running server, no restart:
1. Check the target: absolute, writable, not inside the old directory, enough space.
2. Copy everything while the server keeps working (each file: temp name, then rename).
3. Close the gate: put a barrier at the end of the store's promise chains so no
   append is in flight.
4. Copy again what changed since step 2 (size or mtime differs).
5. Publish `settings.json` atomically. This is the commit point.
6. Switch the store root and open the gate.

A failure before step 5 leaves the old place in use and reports the error; partial
copies in the new place are harmless. A crash between 5 and 6 starts on the new place,
which is complete. The old files are left where they are (PRD-37); the UI says so.
One move at a time; a second request is refused with `MOVE_IN_PROGRESS`.

### 3.6 Settings

Stored in `data/messenger/settings.json`, served by `GET/PATCH /api/messenger/settings`,
shown as a "Messenger" card in the Settings page that saves by itself (the passkey card
is the precedent). Keys: `filesDir`, `logsDir`, `storageLimitBytes`, `maxFileBytes`,
`photoResize` (on/off, 2560 px), `agentDownloadDir`, `hideMoveSuggestion`,
`webhookUrl`. All apply at once.

Alternative: the global `config.json5` flow. Rejected for this run: its save is
synchronous while a move takes minutes, and its inventory is pinned by release tests.

### 3.7 Agents

- `buildergate.room.send` takes `files: string[]` (at most 10). Each path is resolved
  against the session's working directory with the existing file service checks, then
  hashed and stored like an upload. No confirmation (PRD-30).
- `buildergate.room.history` returns `attachments` (without the preview bytes).
- New `buildergate.room.file.save {room, seq, file, dir?}`: fetches the file if needed
  and writes it into the download directory. Default `downloads` under the session's
  working directory; `agentDownloadDir` overrides; `dir` must stay inside the session
  directory. The name is cleaned, an existing file is never overwritten
  (`name (2).ext`). Answer: saved path and size, or `FILE_UNAVAILABLE` at once.
- The pasted text of a message with files ends with one line:
  `(첨부 2개: a.zip 8.4 MB, b.png 1.2 MB — buildergate.room.file.save 로 받으세요)`.
- Local-only tools; scopes as for the existing room tools.

### 3.8 Room transfer and decision HTML

- Transfer (FR-MSG-012): the new keeping PC pulls every file of the room it lacks,
  using the same fetch path, after it adopts the room. The old keeping PC keeps serving
  until then. The preview bytes are stripped from the adopt frame (it is one 1 MiB
  frame today) and filled in by the normal sync.
- Decision HTML (PRD-28, PRD-29): a `.html` file made by the decision export is shown
  as a card with "decide". It opens in the existing isolated view (opaque origin,
  sandbox, CSP) fed from the blob. "Send result to this room" posts the result file as
  a normal attachment.

### 3.9 Security

- Path traversal: ids must match `^[0-9a-f]{64}$`; names never become paths; agent
  paths go through the file service; the download directory is confined.
- Content sniffing: every answer has `nosniff`. Type comes from the first bytes, not
  from the sender. Only PNG, JPEG, GIF and WebP are shown inline. Everything else is
  `application/octet-stream` with `Content-Disposition: attachment`.
- HTML and SVG are never shown in the app origin. HTML only in the isolated view.
- Preview: at most 30 KB, must start with the JPEG header, shown through `data:` in an
  `img` only.
- Tokens: header only, 10 minutes, bound to room + file + node, signed with a key in
  `keys.json`; never written to a log, a message or the webhook.
- Peer input: `fromPeer` validates the attachment list (count, id shape, name length,
  size against the limit, preview size) and drops what fails.
- Webhook text says "파일 N개" and no names.

### 3.10 Tests by injection

| Part | Port |
|---|---|
| Blob store, removal, staging cleanup | file-system port (in-memory double) + clock |
| Token signer | secret + clock |
| Fetch (HTTP then peer chunks, hash check) | FakeNetwork + an injected HTTP getter |
| Directory move | file-system port with a failure injected at each step |
| Upload client, photo resize decision | `XhrLike`; pure function "resize or not" separate from the canvas |
| Upload/download routes | existing route test pattern on a temp directory (as FR-FEX-023) |

## 4. Order of work

See `intent.json`. Seven waves: send speed; notice + settings base; store + storage
settings; attachments on one server; server-to-server; agent tools; decision HTML.
