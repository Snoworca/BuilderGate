---
name: decision-request
description: Ask the user for a decision through BuilderGate instead of typing a question in the terminal. Use when you need the user to choose between options, confirm scope, or supply short text before you continue. Covers when to ask, the request JSON, markdown and mermaid rules, and a full example.
---

# Decision request

A decision request shows the user a form in the BuilderGate decision window: your background, your options with their pros and cons, and your recommendation. The user picks, adds notes and presses Decide. You keep working while the request waits.

## When to use it (and when not to)

Use `buildergate.decision.request` when you cannot go on without the user:

- choosing between two or more approaches that change the result,
- confirming scope, such as which acceptance criteria go into this change,
- getting short text only the user can give, such as a message wording or a name.

Do not use it for:

- questions you can answer by reading the code, the docs or the requirements,
- progress reports, summaries or anything that needs no answer,
- a yes or no on something the user already asked you to do.

Ask once, with everything the user needs to decide. Put several related decisions in one request as separate items instead of sending several requests.

Before you ask a similar decision again, search the earlier requests with `buildergate.decision.search` and read what the user decided there.

## How the answer comes back (terminal input, not the tool result)

The tool returns at once with the request id (`DR-<n>`, like `DR-0042`), its address and `openClients`, the number of browser screens open right now. It does not wait for the user. Do not poll and do not wait in the terminal.

The answer arrives later as terminal input: BuilderGate types it into your session's terminal as one block that starts with `[BuilderGate` and the request id, like `[BuilderGate decision request DR-0042 answer]`. The block is written in the request's `lang` when that is `en` or `ko`, and in English otherwise. Each item shows the chosen option keys and labels, any text the user wrote and the user's notes. An item marked undecided is one the user chose to decide later; do not act on it. The last line names `buildergate.decision.get` as the way back to the original request.

`DR-<n>` is a decision id, not a requirement id: do not confuse it with ids like `FR-AUTH-012` from a requirements document.

## Request shape (title, background, references, items, replaces)

The request is one JSON object:

- `title` (required): a short name for the whole decision.
- `lang`: the language you write the request in, like `en` or `ko`. Write in the language the user speaks to you.
- `background`: markdown that explains the situation, what you found and why a decision is needed.
- `backgroundHtml`: the background as HTML, shown below `background` (see HTML background).
- `references`: terms the user may want to look up, each `{ key, title, body, source }`.
- `items` (required): 1 to 20 decisions, shown in order.
- `replaces`: the id of an earlier request this one replaces, when you need to change a request you already sent and a revise cannot make the change.

When you can, write the background as `backgroundHtml` and show the situation and options with tables and diagrams.

Any field the format does not have is refused, so do not add your own.

## Writing items (one decision per item; single / multiple / text)

Each item asks one thing. Give it a `title` (a short label) and a `question` (the full sentence). The terminal answer numbers items in order and shows their titles; a `key` lets you find the item again in what `buildergate.decision.get` returns.

- `single`: the user picks one option. Give 2 to 10 `options`.
- `multiple`: the user picks several options. Give 2 to 10 `options`, and `min` and `max` when the count matters.
- `text`: the user writes the answer. Use `placeholder` for an example answer and `maxLength` for a limit. A text item has no options.

`detail` is optional markdown that the window keeps folded under the question. Single and multiple items also offer a Write my own choice unless you set `allowOther` to false. The user can always leave an item to decide later.

## Writing options (key, label, pros, cons, recommended + reason, decline)

- `key` (required): a short mark such as `a` or `AC-5`; the answer names the chosen options by it. Keys must differ within an item.
- `label` (required): what the option is, in a few words.
- `description`: one or two sentences on what choosing it means.
- `pros` and `cons`: short lists. Keep them honest; a cons list that is empty for every option helps nobody.
- `recommended`: true on the option you would choose, with `recommendReason` saying why. Recommend at most one option in a single item. The window never picks it for the user.
- `kind`: set to `decline` on an option that means not doing it at all, so the user can say no.

## Markdown rules (GFM tables, raw HTML as text, size limits)

`background`, `detail` and each reference `body` are markdown. Every other field is plain text.

- GFM is supported: headings, lists, tables, code blocks and links.
- Raw HTML inside `background` and the other markdown fields still shows as text. Put a styled background in `backgroundHtml`.
- Links open only for http and https addresses. Images are not drawn; they appear as text.
- A markdown field holds at most 20,000 characters, and the whole request at most 256 KB. Keep it far below: the user reads all of it.
- Use a table to compare options side by side, not long paragraphs.

## Mermaid rules (allowed diagram types, keep it small, fallback to source)

A code block whose language is `mermaid` is drawn as a diagram:

```mermaid
flowchart LR
  A[Browser reload] --> B[Server checks cookie] --> C[Still logged in]
```

- Flowcharts and sequence diagrams work best. Keep a diagram to about 15 nodes.
- At most 10 mermaid blocks in a request, each at most 20 KB.
- A diagram that does not parse is shown as its source, and the user can still decide. Check the syntax anyway.

## HTML background (backgroundHtml)

`backgroundHtml` is the body of a small page, shown below the markdown background in a frame of its own. Use it to lay out the situation and the options with tables, inline SVG diagrams and your own styles.

- Nothing outside the page ever loads: no network, and no external images, fonts, styles or scripts.
- Scripts run only after the user allows them, so the page must read well without them.
- Take colours from the CSS variables `var(--bg)`, `var(--fg)`, `var(--muted)`, `var(--line)`, `var(--accent)` and `var(--raised)`, which follow the light and dark theme. The fonts are `var(--font-sans)` and `var(--font-mono)`.
- Draw pictures as inline SVG or as `data:` images.
- It holds at most 128 KiB (131,072 bytes of UTF-8).
- Mermaid is drawn only in the markdown `background`, never in `backgroundHtml`.

```html
<style>th,td{border:1px solid var(--line);padding:4px 8px}th{background:var(--raised)}</style>
<table>
  <tr><th>Option</th><th>Reload keeps the login</th><th>Risk</th></tr>
  <tr><td>Cookie</td><td>Yes</td><td>CSRF, limited by SameSite</td></tr>
  <tr><td>Local storage</td><td>Yes</td><td>Any script can read the token</td></tr>
</table>
```

## References (AC ids and other terms the user can expand)

When your text names something the user may not remember, such as `FR-AUTH-012 AC-2`, add a reference with that exact `key`. The window turns every exact, case-sensitive match of the key as a whole word, outside code and link text, into a chip the user can open to read the `title`, `body` and `source` in place. Write the key in the text the same way you wrote it in the reference.

## After you send it (do not wait on the tool; unapplied first after compaction; decision.get; ack; explain; revise; cancel; replaces)

- Go on with work that does not depend on the answer, or stop and tell the user a decision is waiting in BuilderGate.
- Keep the request id. After context compaction, or in another session, read the request and its answers again with `buildergate.decision.get` and that id. The original is kept only on the server; no file is written for you to read.
- After context compaction or a restart, first call `buildergate.decision.list` with `status` set to `unapplied`: it shows the decided requests of your session that you have not applied yet.
- Read each of them with `buildergate.decision.get` instead of trusting the delivered text: the server keeps the original request and every answer.
- When you have acted on a decision, call `buildergate.decision.ack` with its id after applying it, and add a one-line note on what you did. Until then it stays in the unapplied list.
- `buildergate.decision.list` lists pending requests by default, longest wait first. Pass `status` (`decided`, `cancelled`, `dismissed`, `superseded`, `unapplied` or `all`) to see the others.
- The user may ask you to explain an item before deciding. That question also arrives as terminal input and is not a decision yet. Answer it, then wait for the decision.
- When an explanation conversation changes direction, such as an option the user now wants or a markdown `background` that turned out wrong, revise the pending request with `buildergate.decision.revise` instead of sending a new one with `replaces`.
- When the question no longer applies, withdraw it with `buildergate.decision.cancel`. A decided request cannot be withdrawn.
- When a change does not fit a revise, such as changing the type of an item, rewriting `backgroundHtml` or a request that is no longer pending, send a new request with `replaces` set to the old id. Do not send the same request twice: a request with the same body as one still pending returns that one as `duplicateOf`.

## When the decider cannot open BuilderGate (export a file, import the result)

Sometimes the person who has to decide is not at this BuilderGate: a reviewer on another network, or someone without an account. Then call `buildergate.decision.export` with the request id.

- It writes one HTML file into `.buildergate/mcp-docs/` of your session folder and returns its `path`. That file is a copy for sending: tell the user where it is and let the user send it. Do not send it yourself.
- The file carries the whole request, so name it only for a request whose content that person may read.
- Mermaid blocks are in the file as source text. When the diagrams matter, ask the user to save the file from the decision window instead, which draws them.
- The request in BuilderGate does not change when you export it, and it can be exported in any status.

The decider fills the file in and copies a result text out of it. When that text reaches you, call `buildergate.decision.import` with the request id and the text.

- Import only stages the result. The user sees it in the decision window, fills the form from it and presses Decide; until then nothing is decided.
- Do not act on a staged result. The decision still arrives as terminal input, as every decision does.
- A result written for another request, or for an older body of this request, is refused. Export the current request again in that case.

## Errors and how to fix them (DECISION_INVALID path, TOO_LARGE, REQUESTER_REQUIRED)

- `DECISION_INVALID`: the request does not match the format. `path` shows where, like `items[0].options`, and `reason` says what is wrong. Fix that field and send again.
- `DECISION_TOO_LARGE`: a limit was passed. `field` and `limit` say which. Shorten the text or split it into fewer, smaller items.
- `DECISION_REQUESTER_REQUIRED`: your MCP connection is not tied to a BuilderGate terminal session, so there is nowhere to type the answer. Call the tool from an agent that runs in a BuilderGate terminal.
- `DECISION_NOT_FOUND`: `replaces` or `id` names a request that does not exist.
- `MCP_DECISION_STORE_UNAVAILABLE`: decision requests are off on this server. Ask in the terminal instead.

## Good example (full JSON)

```json
{
  "title": "Keep users logged in after reload",
  "lang": "en",
  "background": "Issue #212: users are logged out when they reload the page. The token lives only in memory, so a reload drops it.\n\n| Store | Survives reload | Files to change |\n|---|---|---|\n| httpOnly cookie | yes | 3 server, 1 frontend |\n| localStorage | yes | 1 frontend |\n\n```mermaid\nflowchart LR\n  A[Browser reload] -->|cookie sent| B[Server checks cookie] -->|session valid| C[Still logged in]\n```",
  "references": [
    {
      "key": "FR-AUTH-012 AC-2",
      "title": "Login survives a reload",
      "body": "WHEN the user reloads the page THE SYSTEM SHALL NOT ask for the password again.",
      "source": "docs/spec/12.auth.srs.md"
    }
  ],
  "items": [
    {
      "key": "token-store",
      "type": "single",
      "title": "Token store",
      "question": "Where should the browser keep the login token?",
      "options": [
        {
          "key": "a",
          "label": "httpOnly cookie",
          "description": "The server sets it with Set-Cookie; scripts cannot read it.",
          "pros": ["Scripts cannot steal the token", "Closes FR-AUTH-012 AC-2"],
          "cons": ["Needs CSRF protection in 3 server files"],
          "recommended": true,
          "recommendReason": "The token cannot be read by injected scripts, and the change also closes FR-AUTH-012 AC-2."
        },
        { "key": "b", "label": "localStorage", "pros": ["One file to change"], "cons": ["Readable by any script on the page"] },
        { "key": "c", "label": "Leave it as it is", "kind": "decline" }
      ]
    },
    {
      "key": "scope",
      "type": "multiple",
      "min": 1,
      "title": "Scope",
      "question": "Which acceptance criteria go into this change?",
      "options": [
        { "key": "AC-2", "label": "Login survives a reload", "recommended": true },
        { "key": "AC-5", "label": "Log out other devices", "cons": ["Needs a sessions table, about 2 days"] }
      ]
    },
    {
      "key": "expiry-text",
      "type": "text",
      "title": "Expiry message",
      "question": "What should the login page say when a 7-day session expires?",
      "placeholder": "You were logged out after 7 days without use.",
      "maxLength": 80
    }
  ]
}
```

## Common mistakes

Bad example: one question squeezed into a single option, so the user has nothing to choose.

```json
{
  "title": "Next step",
  "items": [
    { "type": "single", "question": "Should I go on with the refactor?", "options": [{ "key": "yes", "label": "Yes, go on" }] }
  ]
}
```

It is refused with `DECISION_INVALID` at `items[0].options`: a single or multiple item needs at least two options. Give real alternatives, including a `decline` option for not doing it.

Other mistakes to avoid:

- Asking in the terminal and also sending a request. Send the request only.
- Waiting for the tool result to carry the answer. It never does; the answer comes as terminal input.
- Several decisions in one item. Split them into items.
- Recommending every option, or giving a recommendation without a reason.
- Pasting whole files into `background` or `backgroundHtml`. Summarise and link instead.
- Using a reference key in the text that differs from the reference, such as `AC 2` for `FR-AUTH-012 AC-2`.
- Sending a new request to change an old one without `replaces`, which leaves the old one pending.
- Replacing a pending request with `replaces` when `buildergate.decision.revise` can make the change.
