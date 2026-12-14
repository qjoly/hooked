# Universal Artifacts Extension

This extension enables inline preview of artifacts created through the universal artifacts system
(https://github.com/your-org/artifacts) within hooked's conversation view.

## What it does

- Detects `artifacts_create` and `artifacts_update` tool calls in session transcripts
- Extracts the artifact slug from the tool call
- Fetches the artifact content from the local artifacts server (port 4789 by default)
- Renders the artifact inline in the conversation:
  - HTML: sandboxed iframe
  - SVG/Image: `<img>` tag
  - Markdown: rendered as HTML (simple subset using server-side rendering with stdlib only)

## Requirements

- The artifacts server must be running locally (`artifacts serve`)
- The server must be accessible at `http://127.0.0.1:<port>/api/`
- Authentication token is read from `~/.artifacts/server.json` or `$ARTIFACTS_HOME/server.json`

## Settings

| Setting | Type | Default | Description |
|---------|------|---------|-------------|
| `enabled` | bool | true | Enable/disable artifact preview |
| `port` | integer | 4789 | Artifacts server port |
| `autoPreview` | bool | true | Auto-load previews when available |

## Implementation notes

### Detection
The extension scans tool calls in transcripts for names starting with `artifacts_`. It extracts:
- `slug`: from the tool result (create/update operations return `{ slug, ... }`)
- `type`: from the tool input (html, markdown, svg, image)
- `name`: from the tool input

### Rendering
- **HTML**: sandboxed iframe with `sandbox="allow-scripts"`
- **SVG/Image**: `<img src="data:...">` or `<img src="http://...">`
- **Markdown**: simple server-side rendering using Node stdlib only (no external dependencies)
  - Supports: headers, bold, italic, links, code blocks, lists
  - Block-level elements rendered as proper HTML
  - Inline elements wrapped appropriately

### Error handling
- Server not running: artifact shows as placeholder with "Artifact unavailable" message
- Artifact deleted: shows "Artifact deleted" placeholder
- Network error: shows error message, auto-retry on next render
- Unsupported type: shows raw content or "Unsupported type" message

## Limitations

1. Only works with the universal artifacts server (not claude.ai artifacts)
2. Markdown rendering is basic (stdlib only, no syntax highlighting)
3. HTML artifacts are sandboxed (no external resources, limited capabilities)
4. Artifacts must be accessible from the hooked service (local network only)
5. Large artifacts may be truncated or slow to load

## UI integration (like the `artifacts` extension)

- **`GET /api/universal-artifacts?id=<session>`** (`api.js` + `server/transcript.js`): the session's
  universal artifacts, oldest first — `{ artifacts: [{ slug, type, name, at, url }] }`. `url` points
  at **hooked's own** `http://127.0.0.1:<hooked port>/api/universal-artifacts/content?slug=<slug>`,
  not at the artifacts server: that server is API-only now and guards every route with
  `X-Artifacts-Token`, which a native web view cannot send. Loopback URLs found in tool results
  (e.g. `http://127.0.0.1:4790/artifact/<slug>`) are rewritten to the proxy; external URLs are kept.
  The transcript is read incrementally (only the complete lines appended since the last call are
  parsed), like `artifacts/server/transcript.js`.
- **`GET /api/universal-artifacts/content?slug=<slug>`** (`api.js` + `server/store.js`): the
  artifact's raw bytes read from the local store (`$ARTIFACTS_HOME` or `~/.artifacts`,
  `index.json` + `<slug><ext>`), served with the right content type so the web view needs no
  token; Markdown is rendered to a minimal HTML page (`renderMarkdown` in `server/index.js`).
  The slug is validated and the resolved path must stay inside the store (no traversal).
- **A session lens** (`contributes.lens` in `extension.json`, key `universal-artifacts`, kbd `7` in
  the desktop app): the desktop polls the endpoint while the session moves, shows the tab once the
  session has at least one, opens a new one by itself, and lays the selected artifact's page in the
  native web view (web app: opens it in the browser). A menu picks among several artifacts.

## Testing

The extension includes characterization tests that verify:
- Tool call detection from transcript rows
- Slug extraction
- Type detection
- Content fetching and rendering
- The incremental transcript scan and the `/api/universal-artifacts` route

Run with: `npm test` (as part of the full hooked test suite)
