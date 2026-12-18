# Universal Artifacts Extension

Shows, in a session lens, the artifacts the session created, updated, opened or read on a
universal artifacts server ([hooked.artifacts](https://github.com/comeChaslerie/hooked.artifacts))
through its `artifacts_create`, `artifacts_update`, `artifacts_open` and `artifacts_get` MCP tools.

## What it does

- Detects `artifacts_create`, `artifacts_update`, `artifacts_open` and `artifacts_get` tool calls in
  session transcripts (Claude Code and pi), MCP-prefixed or not (`mcp__artifacts__artifacts_create`).
  `artifacts_list` names no artifact in particular: it lists none.
- Takes the artifact's slug from the tool result (else the input), its name and type from the
  create's input or the get's result. An artifact the transcript cannot name (only opened, or
  updated without its create) takes them from the server's `GET /api/artifacts`, asked once.
- Fetches the artifact from the artifacts server with the account's token, and serves it from
  hooked so that the lens's web view needs no token:
  - HTML, SVG, images: as they are, in a sandbox
  - Markdown: rendered to a minimal HTML page (stdlib only)
- Lets a person change the words of an HTML or Markdown artifact from the lens, without the agent
  and without its source: **Edit**, click a text, type, Enter saves (Esc cancels). **Undo** restores
  the version before the last save. Each save becomes a version on the artifacts server, and the
  agent cannot overwrite it before reading it. Needs an artifacts server with the edit routes
  (`PUT`/`PATCH /api/artifacts/<slug>`, `POST …/restore`).
- Lets a person change the type of a Markdown block, too: in **Edit**, click a text and the bar shows
  a menu with its type (paragraph, heading 1 to 6, quote, bullet, numbered or task list, code). Picking
  another one saves a new version, which Undo and History handle like any other. Needs an artifacts
  server that gives the `blocks` of a Markdown artifact; with an older one there is no menu.
- Lets a person move the blocks of an HTML artifact, in **Edit** too: drag a block (a card, a title,
  a table row, a list item), a blue line shows where it will land, drop it. The block taken is the one
  outlined under the pointer; ↑ while dragging takes the block around it (a card grabbed by its
  title), ↓ goes back, Esc cancels. The move is saved as a version, so Undo and History apply. Needs an
  artifacts server with moves (`?elementIds=1`); with an older one the bar says the blocks cannot
  be moved, and the rest works.
- Lists every version in a column beside the artifact: **History** shows who wrote each one (you or
  the agent), when, and the words it changed. **Restore** puts any of them back as a new version, so
  the one it replaces stays in the list and Undo can return to it. Needs an artifacts server with
  `GET /api/artifacts/<slug>/history`; with an older one the column says so, and the rest works.

## Requirements

- An artifacts server reachable from the machine hooked runs on (`artifacts serve --port 4789`)
- An account on it (`artifacts user add <name>` prints its token once)
- The agents' MCP client pointed at the same server and account, e.g. for Claude Code:
  `claude mcp add --scope user --transport http artifacts http://127.0.0.1:4789/mcp --header "Authorization: Bearer <token>"`

## Settings

Settings → Extensions → Universal Artifacts:

| Setting | Default | Description |
|---------|---------|-------------|
| `universalArtifacts.url` | `http://127.0.0.1:4789` | Base URL of the artifacts server (`endpoint` in its `server.json`) |
| `universalArtifacts.token` | empty | Token of the account whose artifacts the sessions create (`art_…`) |

The token sits in hooked's `settings.json` in clear, and the settings API hands it to its
clients, as any setting. `artifacts user token <name>` replaces it, after which the MCP client
needs the new one too.

## UI integration (like the `artifacts` extension)

- **`GET /api/universal-artifacts?id=<session>`** (`api.js` + `server/transcript.js`): the session's
  universal artifacts, oldest first — `{ artifacts: [{ slug, type, name, at, url }] }`. `url` is
  **hooked's own** `http://127.0.0.1:<hooked port>/api/universal-artifacts/view?slug=<slug>`,
  never a URL of the artifacts server: every route there needs `Authorization: Bearer`, which a
  native web view cannot send, and the `url` of `artifacts_create`'s result (`/app/artifacts/<slug>`)
  names a web app the server no longer has. The transcript is read incrementally (only the
  complete lines appended since the last call are parsed), like `artifacts/server/transcript.js`.
  An artifact whose type the transcript leaves `unknown` gets its name and type from the server's
  `GET /api/artifacts` (`lib/client.js`), kept in memory once known: the server cannot rename an
  artifact, and asking on every poll would spend the account's rate limit, shared with the content
  route. Without a token, or while the server cannot answer, the slug stays the name.
- **`GET /api/universal-artifacts/content?slug=<slug>`** (`api.js` + `lib/client.js`): the
  artifact's raw bytes from the server's `GET /api/artifacts/<slug>/raw`, with its content type
  (`charset=utf-8` added to text). Markdown is rendered to a minimal HTML page (`renderMarkdown` in
  `server/index.js`). 400 without slug; 404 for a slug the server does not generate (never sent),
  an unknown artifact or a refused token (the server does not tell them apart); 503 while no token
  is set; 502 when the server cannot be reached. With `&embed=1` (the editor's frame), an HTML or
  Markdown page comes from the server's JSON route instead, for the version it shows, and gets
  `editor/frame.js` before its `</body>`.
  An HTML page is asked with `?elementIds=1`, which puts a
  `data-artifact-element` id on each element that can be moved, and gets `editor/drag.js` too.
  A Markdown page is then rendered from the `blocks` of that answer (`lib/markdown-blocks.js`), each
  element carrying its block's id and type; from `renderMarkdown` when an older server gives none.
- **`GET /api/universal-artifacts/view?slug=<slug>`** (`api.js` + `server/editor.js`): the editor
  shell, the page `url` opens. The artifact fills it, in a frame on the content route with
  `embed=1`, and a bar floats over it (`editor/shell.js`): Edit, Undo, History, and Reload after a
  conflict. An SVG or an image has no Edit, but has its history.
  Its own CSP lets only its nonce'd script and style run, and frame hooked's pages only.
- **`POST /api/universal-artifacts/edit`** `{ slug, baseVersion, edits: [{ oldText, newText, occurrence? }] }`
  → `{ ok, version }`: changes the words of the artifact as it was at `baseVersion`. HTML and SVG
  go to the server's `PATCH`, which matches the visible text in the markup and escapes the new text.
  The server takes the words of Markdown only whole: `lib/markdown-edits.js` finds the text in the
  source, where the server's `blocks` say it is (paragraph lines read as joined by a space, link
  destinations never matched), and the new source goes to its `PUT`. `stale: true` is added when the
  typed words changed the blocks (a paragraph emptied, a `# ` typed): the shell reloads the page. 409 with the current `version` when the artifact
  changed since; 422 with `edit` and `matches` when a text is not found once; 400, 404, 503, 502 as
  above.
  With `move: { element, before | after }` in place of `edits`, moves a block of an HTML page: passed
  to the server's `PATCH` as it is. The server finds the elements in the source, checks the move and
  rewrites the page; 422 with the reason in `error` when the block cannot go there.
- **`POST /api/universal-artifacts/convert`** `{ slug, baseVersion, block, type }` → `{ ok, version }`:
  changes the type of a Markdown block, through the server's `PATCH` with `blocks`. `block` is the id
  the page carries, `type` one of the server's `blockTypes`. 409 as above; 422 when the block cannot
  take that type.
- **`POST /api/universal-artifacts/restore`** `{ slug, version, baseVersion }` → `{ ok, version }`:
  the server's `POST /api/artifacts/<slug>/restore`, for Undo and the History column. 409 as above.
- **`GET /api/universal-artifacts/history?slug=<slug>`** → `{ ok, version, history }`: the server's
  `GET /api/artifacts/<slug>/history`, newest first, the current `version` included. Each entry is
  `{ version, at, by, restoredFrom?, change }`, where `change` is `{ before, after }` or null.
  Asked only while the column is open: when it opens, and after each save, restore or reload.
- **A session lens** (`contributes.lens` in `extension.json`, key `universal-artifacts`, kbd `7` in
  the desktop app): the desktop polls the endpoint while the session moves, shows the tab once the
  session has at least one, opens a new one by itself, and lays the selected artifact's page in the
  native web view (web app: opens it in the browser). A menu picks among several artifacts.

## Traps

- **Results come as JSON text.** Claude Code records the result of an MCP tool that returns
  structured content (the artifacts server does) as a JSON string, in `toolUseResult` and in the
  `tool_result` block; other MCP servers leave `[{ type: 'text', text }]`, pi a JSON text block of
  its `toolResult` message. `resultObject` (`lib/artifacts.js`) reads all three.
- **The content route serves agent-written pages from hooked's origin.** It sends
  `Content-Security-Policy: sandbox allow-scripts allow-popups allow-forms`: the page's scripts
  run, but in an opaque origin, so they cannot call hooked's API as the user. An artifact that
  needs `localStorage` or cookies does not get them.
- **The artifact's page cannot save on its own.** Sandboxed, its origin is opaque: hooked's API
  refuses it (no CORS, SvelteKit's CSRF check, the auth guard). It posts each change to the shell,
  hooked's own page, which calls the API. Never give the frame `allow-same-origin` instead: the
  agent's scripts would get hooked's API.
- **The frame runs the agent's scripts too.** They can post the same messages as
  `editor/frame.js`, so the shell accepts from its frame only edits of this artifact, which the agent
  can make anyway, and which block is selected. The type menu, Undo, Restore and Reload stay on the
  shell's own controls.
- **The History column quotes the artifact's words on hooked's own page**, outside the sandbox. They
  go in with `textContent` or `append`, never as HTML: an agent's markup would run with hooked's API.
- **The editor finds a text by its place in the page.** `editor/frame.js` sends a text node's
  whole text, and counts the same text before it to tell which one it is (`occurrence`), the way
  the server counts in the source. A script that writes the same text earlier in the page shifts
  that count; a text the page's script wrote is not in the source at all, and comes back 422.
  Only words change: an edit that adds or removes an element, or types where there was no text,
  is put back.
- **Only the artifacts server splits Markdown into blocks.** hooked renders the blocks it is given and
  sends back an id. A Markdown rule added here (a block read from the source, a list of types in the
  shell) would end up naming one block and converting another. Only inline markup is read here.
- **A block's id is only good for the page it was read from.** The shell reloads the page after each
  conversion, and after a text edit that changed the blocks; it drops a conversion picked before that.
- **`editor/drag.js` never moves anything itself.** It sends two ids, and the shell loads the page again
  once the move is saved: the ids hold for one version only, so after a move they would name other
  elements. The shell keeps the scroll position; what the page's scripts had changed (an open tab) is not.
  A text edit keeps the ids, so it needs no reload.
- **Only what is in the source can be dragged.** An element a script created has no id, and one a script
  copied shares its id with the original (`hasOwnId`): pressing either takes the block around it. In a
  page whose markup the browser rearranges, the server gives no id at all.
- **`editor/drag.js` listens on the window, `editor/frame.js` on the document**, both in the capture phase:
  that is how the click that ends a drag never opens a text. Its marks are boxes over the page, not
  classes on the elements, whose HTML `frame.js` keeps to put it back.
- **The drop line is a guess, the server decides.** `SLOTS` only keeps the line away from places refused
  every time (a row outside a table). Put no other rule there: it belongs to the server.
- **One account.** The lens shows the artifacts of the token's account: a session whose MCP client
  uses another account lists its artifacts, but their content answers 404.

## Testing

`test/artifacts.test.mjs`: detection from transcript rows (including the shape Claude Code
records), the incremental transcript scan, and both routes, the content one against a stand-in
artifacts server that checks the Bearer token. `test/editor.test.mjs`: the shell, the editable page
and the edit, restore and history routes, against a stand-in server with versions and the write routes.
`test/markdown-edits.test.mjs`: Markdown text mapped back to its source.
`test/markdown-blocks.test.mjs`: the page rendered from blocks, and its text mapped back. The browser scripts
(`editor/`) have no unit test: no DOM in the suite. Check them in a browser on a real server. Run with `npm test` (the full hooked suite) or
`npx vitest run extensions/universal-artifacts`.
