# Messenger send latency — measured (#363)

Date 2026-12-06, HEAD `46f11909`. Raw data: `send-latency-measured.json` (same folder).
This note checks the five causes in `architecture.md` §1 with measurements.

## Method

- **Server level.** The real `RoomService` and the real file `RoomStore` (with fsync) in a temp
  directory on the same ext4 disk as the repo. The paste target is the production paster without
  the PTY: `buildRoomPaste` + `submitWithSeparateEnter` with the real
  `DEFAULT_SUBMIT_ENTER_DELAY` (1000 ms + 50 ms/KB). Five sends per case. Member cases use
  `testHarness` `FakeNetwork` with file stores and an added link latency.
- **End to end.** This checkout, rebuilt, on 2222 (`node dist/index.js`, PID 545749, MCP 23333).
  A room with two bash sessions; no AI agent was started. Times taken in the page with
  `performance.now`. The production daemon (PID 74584 on 2001/2002/3333/3334) was the same
  before and after.
- Limits: bash sessions never get a paste (`NO_AGENT`), so the paste wait in the browser was
  simulated by holding the POST answer for 1050 ms. The test browser could not open `wss` with
  the self-signed certificate, so the WS-driven reload was measured with a node WS client.

## Results

### Keeping PC, `postFromUi` (server only)

| Case | Send total (median) | Numbering + appendLog | Paste wait |
|---|---|---|---|
| 0 sessions, 100 B / 5 KB | 1.1 ms / 1.1 ms | 0.9 ms | 0.2 ms |
| 2 bash sessions (no agent), 100 B | 1.0 ms | 0.7 ms | 0.2 ms |
| 1 agent, 100 B | 1052 ms | 1.0 ms | 1051 ms |
| 1 agent, 5 KB | 1153 ms | 1.2 ms | 1152 ms |
| 3 agents, 100 B | 1052 ms | 1.1 ms | 1051 ms |
| 3 agents, 5 KB | 1156 ms | 1.1 ms | 1155 ms |
| 3 agents, Enter off, 100 B | 1.2 ms | 1.0 ms | 0.2 ms |
| 3 sends at once, 1 agent | 1053 / 2105 / 2105 ms | | queued |
| 2nd send 200 ms after the 1st, 1 agent | 1903 ms | | queued |
| 1st send right after creating the room, 1 agent | 2102 ms | | queued behind the entrance notice |

### Member PC (server only)

| Case | Send total |
|---|---|
| Healthy link, 0 ms latency | 10.7 ms (8-25) |
| Healthy link, 25 ms one way | 57.9 ms (56-63) |
| Keeping PC is pasting at the same time | 44-74 ms |
| Keeping PC away (falls back to local paste) | 1064 ms |

### Writes off the send path

| Write | Size | Median |
|---|---|---|
| appendLog (no fsync) | 1 message | 0.4 ms |
| writeReceipts | 10 / 1000 entries (1.2 KB / 126 KB) | 6.3 / 7.0 ms |
| saveState | 215 B / 133 KB / 1.3 MB | 11.8 / 20.7 / 29.8 ms |

### Browser on 2222 (two bash sessions)

| Case | Composer cleared | Message shown | POST answered |
|---|---|---|---|
| 100 B, 8 sends | 38.7 ms (33-50) | same frame | 21 ms |
| 5 KB, 5 sends | 41 ms (30-43) | same frame | 17 ms |
| POST alone from the page, 10 times | | | 7.7 ms (6.5-9.4); room GET 6.6 ms |
| 1050 ms server wait simulated, 4 sends | 1079 ms (1069-1086) | same frame | +1050 ms |

The `messenger:changed` (reason `message`) broadcast leaves the server 4.2-5.6 ms after the POST
starts. The frontend waits 150 ms (debounce) and then reloads the room (~7 ms). In a browser
with a working WS, the message should therefore appear at about 165 ms while the composer stays
full until about 1080 ms. This figure is a sum of measured parts; no single browser run showed it.

## The five causes

| # | Cause | Verdict | Share |
|---|---|---|---|
| 1 | Keeping PC waits for the paste into local agent sessions | **Real, dominant** | ~99.8% of the server send whenever a local agent session is a target: +1050 ms (100 B), +1150 ms (5 KB), +1900-2100 ms when sends queue |
| 2 | Browser waits for POST + room reload before clearing | Real mechanism, small alone | 30-50 ms; it shows all of cause 1 to the user (text stays, send button off) |
| 3 | Member PC waits for the keeping PC post | Real, small on a healthy link | RTT + ~10 ms. It does not wait for the keeping PC paste. The 30 s worst case is `PEER_CALL_TIMEOUT_MS` (code constant, not measured) |
| 4 | Receipts fsync the whole file | **Not a send delay** | 0 ms on the send path; 6-7 ms in the background |
| 5 | Whole-state persist, sequential tick() | **Not a send delay** | 0 ms on the send path; persist 12-30 ms in the background; tick() not on the path |

## What the code reading missed

- Pastes into **one** session queue up. A second message sent while the first is pasting waits
  for both Enter delays (1.9-2.1 s). The entrance notice after creating a room does the same to
  the first message (2.1 s).
- Pastes into **different** sessions run in parallel: 3 agent sessions cost the same as 1.
- Room text is cut to 2000 characters before the paste, so 5 KB waits 1150 ms, not 1250 ms.
- With Enter off there is no wait at all (1.2 ms).
- The sender's own message is shown only through the WS broadcast and its 150 ms debounce, or
  after the POST answers. There is no optimistic display.
- `appendLog`, the only write before the answer, has no fsync and costs under 1 ms.

## Changes that remove the delay (largest gain first)

1. **Answer `send` right after `hostAppend`.** Do not await the local paste outcomes; the
   existing `receipt` broadcast already reports delivery. Gain: 1050-1150 ms per send with an
   agent target, 1900-2100 ms when sends queue. The server send becomes ~1-2 ms and the UI
   clears in ~30-50 ms.
2. **Clear the composer and show the message as pending at once.** Keep the text only when the
   send fails. Gain: the remaining 30-50 ms, and no dependence on the 150 ms debounce.
3. **Member PC: write the outbox and answer at once, post in the background.** The outbox and
   sync already retry. Gain: RTT + ~10 ms normally, up to 30 s on a half-dead link.
4. Receipts and whole-state persist: no change needed for send speed.

## Side effects of this run

- A bug in my helper script (`process.argv.slice(1)`) overwrote the untracked, gitignored file
  `server/config.json5`. It was restored from `server/data/verify-config.json5.bak`
  (2026-12-05 01:46) with a new random password (only in
  `server/data/config-password-restored.txt`, mode 600) and a new `jwtSecret`. The original
  password and `jwtSecret`, and any change after 2026-12-05 01:46, are lost.
- One tool error printed the token of the temporary 2222 server. That server is stopped and its
  config is deleted, so the token is no longer valid.
- The workspace `send-latency` (two bash tabs) remains in this checkout's
  `server/data/workspaces.json`. `server/data/messenger` (created by this run only) was removed.
