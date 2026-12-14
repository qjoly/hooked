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
  **hooked's own** `http://127.0.0.1:<hooked port>/api/universal-artifacts/content?slug=<slug>`,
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
  is set; 502 when the server cannot be reached.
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
- **One account.** The lens shows the artifacts of the token's account: a session whose MCP client
  uses another account lists its artifacts, but their content answers 404.

## Testing

`test/artifacts.test.mjs`: detection from transcript rows (including the shape Claude Code
records), the incremental transcript scan, and both routes, the content one against a stand-in
artifacts server that checks the Bearer token. Run with `npm test` (the full hooked suite) or
`npx vitest run extensions/universal-artifacts`.
