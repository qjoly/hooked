# Artifacts extension

The Artifacts lens of a session in the desktop app (key `6`): the claude.ai artifacts, slides and
designs the session produced, open in place, and a zone of the page sent back to Claude as a
screenshot with a comment. The web dashboard and Android have no lens yet; the extension serves
them the same list when they do.

- **What counts as produced** (`lib/artifacts.js`): what the `Artifact` tool wrote (its structured
  result carries `url` and `title`, or `written.url` for an asset), and the claude.ai artifact or
  design links of Claude's replies (a doc of the Docs connector, a design…; a Markdown label names
  it when the tool gave no title). A link the user pasted and an artifact the session only read
  are left out: an `Artifact` read result names no artifact at its top, and it often quotes the
  URL of the artifact's type, which must not open. A session hooked drives has the `Artifact` tool
  (`withTerminalTools` in `server/agent.js`); the CLI leaves it off for SDK launches otherwise.
- **`/api/artifacts?id=`** answers `{ artifacts: [{ url, title, at }] }`, oldest first. The app asks
  again every time the session moves, so a transcript is read incrementally
  (`server/transcript.js`): only the complete lines appended since the last call. Only a session
  whose provider has the `artifacts` capability (Claude Code's transcripts) has these rows; another
  has an empty list.
- **The desktop lens** (`desktop/src/artifacts.rs`, `desktop/src/view/artifacts.rs`) shows the tab
  once the list is not empty. An artifact that appears while the session is open opens the tab
  and becomes the shown one; opening a session that already has some does not switch the lens.
  Several artifacts: a menu picks one, newest first.
- **The page is a real WKWebView** (`desktop/src/webview.rs`) laid over the lens's body, since Rune
  has no web view. WebKit's default store keeps the cookies, so claude.ai is signed in to once. A
  native view covers whatever Rune draws at the same place: it hides while a menu, the palette, a
  picker or a floating window is open. Off macOS the lens offers the browser instead.
- **Signing in.** "Continue with Google" is refused by Google inside an embedded web view; sign in
  with the e-mail code instead, once.
- **Comment a zone** freezes the page into a picture (WebKit's snapshot), a drag picks the zone on
  it, and Send crops it (in the picture's own pixels, Retina included), uploads it like a pasted
  image and sends it to the session with the comment and the artifact's link.
