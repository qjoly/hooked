# PR approval gate extension

Before `gh pr create`, the session calls `request_pr_approval`: the request shows up as a card in the
session and in the desktop app's PR window, where you check the repo, the branch and the changes,
edit the title and the description, then open, draft or deny the PR. The first answer wins.

- **What the extension adds**: the `request_pr_approval` tool (`tools.cjs`) and instructions
  appended to the hooked MCP server's (lifecycle `instructions()`, contract "Instructions"). Both are
  part of the prompt prefix of the sessions launched afterwards: the tool's description, its place
  (`after`, right after `show_panel` or `show_query`) and the text are byte-identical to the core's
  before the move. Claude, ACP and pi sessions alike (the pi package reads the same instructions and
  tools).
- **When.** The extension on and the setting `prGate` on (default, in `settings.json`; `toolsWhen`
  for the tool, `instructions(settings)` for the text). Applies from the next launch or resume.
- **The wait stays in the core** (`server/prApprovals.js`, `/api/pr-approval`, the `PrApproval` card
  in the session and the Deck, the desktop app's `prwin.rs`): it takes the session's pending-ask
  slot in the agent registry, like a permission or a question, which the extension contract does
  not reach. `/api/pr-approval` answers 404 `extension_off` while the extension is off (cf.
  `docs/extensions.md`, "Compatibility forwards").
- **Settings keys** (`prGate`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
