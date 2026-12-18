# PDF extension

A PDF lens in sessions (key `8`): the PDFs a session worked on, rendered in place, and comments on
a passage or a zone of a page sent to the agent, who answers in the margin. It is a **web lens**
(docs/extensions.md): the desktop app draws the tab, the menu and the web view from `items` alone,
with no code of this extension's.

Off by default: its two tools join the tool list of every session launched or resumed after it is
switched on, which costs each of them one re-cache.

## What it does

- **Which PDFs** (`lib/pdfs.js`): every PDF a tool call of the transcript names, whatever the
  tool and the engine: `Read` / `Write` (`file_path`), pi's tools and `show_pdf` (`path`),
  `SendUserFile` (`files`). A relative path resolves against the row's `cwd`. A PDF a Bash command
  wrote is seen once a tool names it: ask the agent to `show_pdf` it. Ordered by last mention, so
  showing a PDF again brings it to the end of the list.
- **`show_pdf`** (`tools.cjs`): the agent opens a PDF in the lens. The call itself only checks the
  file; the lens finds it in the transcript like any other.
- **The viewer** (`viewer/`, `server/viewer.js`): PDF.js draws the pages near the screen and lays
  their text over them, so selecting text works. Select a passage and press Comment, or press
  Zone (`Z`) and drag over a page. Comments wait as drafts in the side column (edit, delete) until
  Send hands them to the agent in one message. Then each one is a thread: the agent answers with
  `reply_pdf_comment`, your reply goes to it at once, and only you archive a thread.
- **What the agent gets**: the PDF's path, then per comment its thread id, page and quote (or the
  path of the zone's picture, cropped from the rendered page into the extension's data dir), and how
  to answer: the reply tool under the engine's name (`mcp__hooked__reply_pdf_comment` for Claude
  Code, which finds a deferred tool only by its full name), the literal session id, and a curl
  fallback for a session without hooked's MCP server.

## Routes (`api.js`)

| Route | |
|---|---|
| `GET items?id=` | `{ items: [{ id, name, detail, url }] }`, the web lens's list: the PDFs still on disk |
| `GET view?id=&path=` | the viewer page |
| `GET file?id=&path=` | the PDF |
| `GET assets/<name>` | `viewer.js`, `viewer.css`, PDF.js's `pdf.min.mjs` and `pdf.worker.min.mjs`, nothing else |
| `GET comments?id=&path=` | `{ threads, alive }` |
| `POST comments` | `{ id, action, … }`: `add` (`path`, `page`, `quote` + `rects` or `zone` + `image`, `text`), `edit`, `delete` (drafts only), `send` (`path`), `reply` (`threadId`, `text`, `author`), `archive` (`threadId`, `archived`) |

Threads are kept in `extension-data/pdf/comments/<session>.json`, zone pictures in
`extension-data/pdf/zones/<session>/`. Rectangles are `[x, y, width, height]` in fractions of the
page, so they hold at any zoom.

## Traps

- **A PDF is served only if the session's transcript names it**, compared by realpath. hooked may
  listen on the LAN: a request never picks an arbitrary file, and `..` or a symlink leads nowhere
  else. Every route that takes a `path` checks it (`sessionPdf` in `api.js`).
- **The viewer runs on hooked's origin**, with its API, and renders a file an agent may have
  written. Its CSP runs only its own two files, by nonce (PDF.js comes in as a module they import,
  which inherits the nonce), and no eval: PDF.js gets `isEvalSupported: false`, which is what kept
  CVE-2024-4367's font trick from running code. PDF scripting and XFA stay off. Text from the PDF
  and from the threads goes in with `textContent`, never as HTML. Never loosen that CSP to make a
  feature work.
- **The PDF route answers `Content-Security-Policy: sandbox`**: opened on its own, the file is a
  document of no origin, never one of hooked's pages.
- **A comment is sent only while the session runs in hooked and waits for no answer**: free text
  would answer a pending question instead (the core's `/api/reply` does that). The route says so
  with a 409, and the viewer greys Send out while the session is not running.
- **A PDF rewritten after a comment**: the comment keeps its page and rectangles. When its quote is
  no longer in that page's text, the viewer dims its mark and says the PDF changed; it does not
  look for the passage elsewhere.
- **Canvases are let go** past three screens from the view: a Retina page is tens of megabytes.

## PDF.js

`vendor/pdfjs/` holds `pdf.min.mjs`, `pdf.worker.min.mjs` and `LICENSE` (Apache-2.0) of
`pdfjs-dist` **6.5.438**, as published on npm. hooked has one runtime dependency and an extension may
import nothing outside its folder, so the build is copied here. Left out: the wasm decoders (JPX and
JBIG2 images do not draw), the CMaps (CJK text of fonts that are not embedded) and the standard
fonts (the browser's stand in). To update: `npm pack pdfjs-dist@<version>`, copy the three files,
check that `TextLayer`, `getDocument` and the text layer CSS in `viewer/viewer.css` (from the
package's `web/pdf_viewer.css`) still match, and change the version above.

## Testing

`test/pdf.test.mjs`: PDFs read from transcript rows (Claude Code and pi) and from a growing file,
every route against a stand-in `ctx`, what the agent receives, and the tools. The viewer has no unit
test (no DOM in the suite): check it in a browser, on a session that read a PDF.
