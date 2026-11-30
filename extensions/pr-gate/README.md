# PR approval gate extension

Before `gh pr create`, the session opens the `pr-gate` window: you check the repo and branch, edit
the title and description, then open, draft or deny the PR. One window queues the requests of every
session.

- **What the extension adds is text**: instructions appended to the hooked MCP server's
  (lifecycle `instructions()`, contract "Instructions"). They are part of the prompt prefix of the
  sessions launched afterwards: the text is byte-identical to the one the core used to append.
- **When.** The extension on, the setting `prGate` on (default, in `settings.json`), and the
  binary built (`mise run pr-gate`, macOS) at `HOOKED_DIR/bin/pr-gate`. Applies from the next launch
  or resume.
- Only the MCP server (Claude, ACP) carries these instructions; hooked's pi package reads the core
  instructions only, as before.
