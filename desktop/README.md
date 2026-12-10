# hooked desktop

The dashboard as a native app, built with [Rune](https://github.com/anomalyco/rune), a GPU-rendered
Rust UI framework, with no webview behind it. It ships its own UI and talks to the hooked service
on `localhost:4123` through the same HTTP API and event streams the iOS app and the Android app use.
Compiled to wasm, it is also the web dashboard (see *In the browser*). Settings → This app → Server
changes the address and holds a device token (`hkd_…`, from that hooked's Settings → Access) for a
hooked with access control on; every request and event stream then carries
`Authorization: Bearer <token>`, and a 401 marked `X-Hooked-Auth` reads "this hooked requires a
token". A pairing link (`hooked://connect?host=…&port=…&https=1&token=…`) typed there, or "Paste
link" from the clipboard, sets both. A link can carry a one-time pairing code instead of the token
(`hooked://connect?host=…&port=…&code=ABCD-EFGH`, from that hooked's Settings → Access, single use,
15 minutes): the app trades it at `POST /api/auth/pair` for a device token named after this machine
and stores that token as if it had been typed. An unknown, expired or used code, too many attempts
(429) or a hooked too old to know codes (404: update it, or paste a token) each say so, and the
server setting is left as it was. `HOOKED_URL` overrides the address. The token is kept in the
app's prefs file, chmod 0600 on unix, not in the keychain yet (`src/server.rs`).

```sh
mise run desktop-dev   # run from source with live editing
mise run desktop-run   # run from source once, no live editing
mise run desktop       # build, install /Applications/hooked.app and relaunch it
mise run desktop-windows   # cross-compile a Windows .exe, from macOS or Linux
```

`mise run desktop` also redeploys the hooked service (`mise run deploy-if-stale`) when its build
lags behind the checkout, so the new app never starts against a back end that lacks its endpoints.
That restart cuts the turn of every driven session, the one running the task included.

## In the browser

`scripts/web` (`mise run build-web` from the repository root) compiles the app to wasm into
`target/web`, and the hooked service serves that folder at `/`, on the API's own origin
(`server/webApp.js`). `mise run build`, and so `mise run deploy`, builds it too. The service reads
it from disk, so a rebuild shows on the next page load, with no restart. The script installs the
wasm target and the `wasm-bindgen` CLI of `Cargo.lock`'s version when they are missing. The
terminal, the tray, extra windows and remote instances are native only (panels run on the web too).

The launcher (`launcher/`) runs the same recipe (`scripts/install-app`) after it switches the
service to a branch: it rebuilds and reinstalls the app from that branch, and reopens it only if it
was running.

When a session asks to open a pull request (the `request_pr_approval` tool, with the `prGate`
setting on), the app opens the pull request approval window (`src/prwin.rs`). The window stays on
top and queues the requests of every session. It shows the changes of the branch and lets you edit
the title and the description. Every app connected to the service gets the same request, and the
first answer wins.

Ghostty's terminal core (`libghostty-vt`) is built from source with Zig; the mise tasks pull Zig
0.17.1 along with Rust.

`desktop-windows` targets `x86_64-pc-windows-gnu` through `cargo-zigbuild`, Zig standing in for the
MinGW toolchain. The `.exe` is all there is to copy: no installer. On Windows the hooked service runs
in WSL2 (see the main README), and the app reaches it on `localhost:4123` as the browser does. Settings → This app → Build shows the commit a binary was built from (`+`: uncommitted edits).

`desktop-dev` goes through Rune's live-editing tool (`scripts/rune-dev` in the pinned rune
checkout, driving `dx serve --hot-patch`): saving a file whose edits stay inside function bodies
patches the running app in place, state and window included; any other edit (a struct, a
signature, `Cargo.toml`) rebuilds and relaunches it. It needs the Dioxus CLI once:
`cargo install dioxus-cli --version 0.7.10 --locked`. The first run builds everything again under
the `rune-hot` profile, in its own target directory.

The bundle id stays `dev.qjoly.hooked-rune`: changing it would change the Application Support
folder and cost the app its preferences and its local-network permission.

## What is there

The look is a set of colour schemes as rune-kit themes (`ui/src/theme.rs`): Coffee (the default), Indigo, Legacy, Datadog, Gruvbox and Claude, each in light
and dark, with rounded or square corners, picked in Settings or the palette.

The theme, the icons, the knobs and the pieces of the window both native apps draw (top bar,
connection dot, list rows, step marks) live in the `hooked-ui` crate (`ui/`), which the launcher
(`launcher/`) shares: it reads the look picked here, so the two always match.

- **Top bar**: Deck, Sessions, Stats, Digest, Memory, Cron, GitHub and Incidents (when the
  incident.io desktop app is installed), the palette (⌘K / ⌘P;
  ⌘⇧P or a leading `>` for commands only) with sessions, about 35 commands and full-text search
  over transcripts, 5H / 7D / Fable gauges, trash (restore deleted sessions), notifications,
  theme, settings (⌘,), `+ Session`, and a connection dot.
- **Shortcuts**: ⌥1 Deck, ⌥2 Sessions, ⌥4–8 Stats / Digest / Memory / GitHub / Incidents, ⌘J terminal,
  ⌘⇧J new terminal, ⌘⇧D context panel, ⌘⇧F focus mode, ⌘⇧T theme, ⌘⇧S split, ⌘B sidebar. On
  New session, ⌘O opens the project picker and ⌘1–⌘9 pick the n-th project (pinned first).
- **Sidebar**: sessions by status (Waiting, Working, Idle; Snoozed and Archived at the bottom,
  opening upward), by project (collapsible sections with a `+` each) or flat; last-24h filter, a
  repo and tag filter, cache countdown or age per row (wake time when snoozed), hover actions
  (group, tags, pin, incognito, snooze, split, archive), resizable, folds to a rail (⌘B).
- **Session**: title, repo · branch, state, context gauge, prompt-cache badge, Resume, Archive,
  split, context panel, and a ⋯ menu (model, effort, permission mode, auto-approve, cost, open in
  editor or web, copy resume command, expand tool calls, restart, trash).
  - **Converse (1)**: a full-width chat, your messages in accent bubbles on the right and
    Claude's on the left, with markdown, Mermaid diagrams and collapsible tool calls,
    Edit / Write calls as inline diffs, pasted images, files sent with SendUserFile and
    `show_image` cards, `show_video` / `show_audio` clips played in place (play, seek, sound,
    before and after side by side, the system player as a fallback), `!!command` as a live terminal you can type into, the full text of long
    messages on demand, live streaming text, working
    indicator, question / permission / plan cards, composer (Enter sends, Shift+Enter new line,
    Esc interrupts, paste or drop images, `@` file and `/` command completion, a draft kept per
    session) with the follow-up suggestion.
  - **Review (3)**: Claude's edits, the worktree since it forked from its base, the working tree or
    a branch as a diff, unified or split (unified in a narrow pane), compact or with its context,
    reloaded on demand, the extensions' review filters (Hide tests takes the test files out), j/k
    between hunks and [ / ] between files; + on a line opens a comment
    thread, the pending ones go to Claude in one message and a reply in a thread goes to it at
    once. Threads are shared with the other apps, follow their code when it moves and say when it is
    gone. Each session comes back to the scope, prompts, branch pair and commits it was left on.
  - **MCP (4)**: the project's servers with their health, details, re-authenticate, log out.
  - **Trace (5)**: each turn's tool calls as a timed waterfall, input and output on click.
  - **Artifacts (6)**, once the session has produced one: the claude.ai artifact, slides or design
    in a native web view, a pick among them, and "Comment a zone" to send Claude a screenshot of
    a dragged zone with a comment (macOS; elsewhere the page opens in the browser).
  - **Terminal (2)**: the session's shells over hooked's PTYs, one tab each, sized to the panel,
    emulated by Ghostty's VT core: its colours and styles, cursor shapes, window title, query
    replies, key encoding (application cursor keys, the kitty keyboard protocol with repeats and releases), bracketed paste,
    scrollback on the wheel, every underline style, overline and strikethrough, OSC 8 and plain
    links (⌘-click), a blinking cursor, emoji and CJK kept to their two cells, kitty
    graphics images (PNG and raw pixels, cropped, above or below the text), a light palette in the light theme, ⌘+ / ⌘- / ⌘0 zoom, font family and size in Settings,
    focus reports, mouse clicks, drags and wheel for programs that track the mouse,
    drag to select (past an edge it scrolls the scrollback; Shift selects inside programs that
    track the mouse) and ⌘C to copy, middle-click pastes the selection, programs can set the
    clipboard (OSC 52) and hear the middle and right buttons and bare pointer motion, and input-method composition (dead keys, CJK, emoji picker).
  - **Terminal beside the conversation**: the panel's button (or the palette) moves the
    terminal from below the conversation to a resizable column beside it, and back.
  - **Split (⌘⇧S)**: the most recent other session beside the current one, with its own reply box.
- **Context panel**: tasks, changes, agents, sub-sessions, linked PRs and issues; Details opens
  the full panel (summary, checks with Fix in this thread, comments, timeline, per-file diff),
  which the GitHub page also opens beside its list (⌘-click opens GitHub instead).
- **Pages**: Deck (awaiting you, answered, snoozed or followed up in place; the fleet by repo
  as cards or a table, with its wheel (hover names a session, click opens it), a state filter
  from the legend, search, and archived groups folded at the bottom),
  New session, Stats, Digest (generate and
  regenerate), Memory, Cron (create, edit, pause, run, delete), GitHub, Skills, Settings (theme,
  color scheme, corners, notifications, default page, new-session defaults, digest, auto-compact,
  worktrees (folder, branch naming, cleanup, auto-pull of main checkouts), tags, git sync, with a
  table of contents in place of the session list).
- **Incidents** (⌥8): incident.io through the desktop app's own binary, which is why the tab
  only exists where that app is installed and signed in (Settings → *incident.io* says which,
  and can turn the tab off; it is also hidden in incognito mode). Open, Mine, Post-incident,
  Closed and Merged lists with their counts, a text filter, severity chips and a chip per
  team you belong to (it narrows every list but Mine to that team and its sub-teams, and is
  remembered); the tab's badge counts the open incidents you take part in. A click previews an incident beside the list
  (summary, roles, participants, alerts, latest updates, AI investigation, fields), ⌘-click
  opens it in incident.io. From the preview: join the channel or the call, pin it as "my
  incident" for the desktop app, take a role, hand it to a new Claude session with a read-only
  brief. Tick several incidents to merge them into the one to keep (the one already being
  worked by default, or any reference you type), with what responders will see spelled out
  before the call and an Undo after it; open incidents whose names look alike are offered as a
  merge to review; merged incidents can be unmerged, one or several at a time. Each action
  needs its tool on the server and a connection that may write, else it is not shown.
- **Organizing**: drag a session (sidebar row or fleet card) onto another to group them, or onto
  a fleet repo header or the sidebar's detach zone to take it out of its group; tags on rows and
  in the header, groups under their lead session (move, leave and rename from the session menu),
  incognito mode for screen sharing, Fork from any message with model, effort, mode and a first
  message, cost breakdown, copy as Markdown, focus mode, and up to four split panes.
- **Review**: selecting text in the diff paints its other occurrences in the accent; go to
  definition (⌘-double-click a name, or select it then F12, or ⌘-click a line number to pick one
  of its names): the declaration opens in a card under the line, with candidates when it is
  ambiguous, more lines on demand and Esc to close, and a ⌘-double-click on a name inside the card
  follows it, with a button back; a resizable files rail with reviewed ticks (v) that fold the file,
  binary files and who changed a file (a command, a subagent), a prompt filter, a branch picker
  (repo, branch and base with a filter, commits), Review with Claude, a resizable
  comments panel (edit, archive, restore, and a jump that brings back the scope a comment was
  written on), blame for the clicked line in every scope, rendered Markdown with added and removed blocks tinted (a
  resizable column: a click on a block selects its lines in the diff, a click on a line number
  scrolls to its block),
  the full diff of a truncated change, and hand edits in the working tree and worktree scopes:
  Edit in the file header puts a caret in the diff, a click moves it to any new line, and what
  is typed is written to the file a moment later (refused when the lines changed on disk
  meanwhile). Done or Esc stops editing.
- **Outside the window**: a menu bar item with the waiting count and sessions; closing the window
  keeps the app running; ⌘⇧H (Ctrl+Shift+H on Windows; `HOOKED_QUICK_SHORTCUT` overrides it) opens a quick-reply panel on
  the sessions waiting on you; system notifications when one starts waiting (bundled app only).
- **Connection profiles**: the accounts and servers of the service's `profiles.json`. A session
  that is not on the main account wears a badge; the gauges, the Account window and the MCP lens
  follow the open session's account (a server has no limits). New session picks the account or
  server, starting from "Use for new sessions", and a server brings its own models and no effort
  levels. The Account window (avatar, top right) lists them with their limits, signs each in and
  out, adds and removes accounts and servers; a session's menu moves it to another one.
- **Back to the latest message**: an arrow at the bottom right of the conversation, there only
  while it is scrolled away from its end.
- **Remote instances** (Settings → Feature flags, off by default, `src/remote.rs`): the sessions
  of other hooked services listed next to the local ones. A feature of this app alone: the
  switch and the instance list (name + URL, four at most) live in its prefs, and the hooked
  service knows nothing about it. A remote session carries a blue rail, a wash and a badge with
  its instance's name in the sidebar, the Deck, the fleet and its own header, is filed under
  `repo @ instance`, and says so in its notification. The app talks to each instance directly: a
  request that names a remote session (`id`, `session`, `sessionId`, `resumeId`) goes to the
  instance that owns it, so the conversation, the live stream, replies, questions, plans, tags,
  archive and Review work as they do locally. What belongs to a machine stays local and is not
  offered for a remote session: a new session, the shell panel, the MCP lens, open in editor. A
  group cannot span two instances. An instance can be given a device token (optional, masked);
  without one, only add an instance reached over a trusted network. Full-text search, Stats and
  Digest stay local.
- **Hub** (`src/hub.rs`): when the configured hooked is a multi-machine hub (`GET /api/hub/nodes`
  answers 200), the sessions it lists with `node` / `nodeLabel` get the remote badge, wash and
  `repo @ machine` label, and lose the machine-bound actions, as remote instances' do; they are
  sent to the hub like local ones (it routes them), never through `src/remote.rs`. A remote
  instance that is also one of the hub's machines (one of its session ids is in the hub's list)
  is skipped, and Settings says so. The New session view gets a machine picker (Local + the online
  machines): a machine's favorites come from `/n/<node>/api/settings`, its recent folders from its
  sessions, and the launch (and a pasted image) goes to `/n/<node>/api/…`. A reply the hub refuses
  as "read-only until multiMachineDrive" is shown over the composer, the text put back in it.

## Not done yet

- Dictation (not planned), the companion (decorative).
- Review: blame shows for the clicked line, not on hover, and go to definition takes a
  ⌘-double-click rather than a ⌘-click on the word, with no underline under the pointer
  (rune-kit's diff view reports neither the hovered line nor the clicked word, so the name comes
  from the text selection). Occurrences of the selection change colour rather than getting a
  background: the view takes no background for part of a line, so they go through the syntax
  highlighter.
- Windows: the build has been through a manual test pass on Windows 11 (see the PR's test plan). A second launch brings the running app up and exits (`HOOKED_MULTI_INSTANCE=1` allows two). In a terminal, control keys follow the letter on the keycap (AZERTY safe) and Ctrl+Backspace deletes a word. Chords are spelled with Ctrl, Shift
  and Alt there (`mod` is Ctrl; the quick-reply panel is Ctrl+Shift+H), and in a terminal only
  Ctrl+Shift chords belong to the app (Ctrl+Shift+F searches, Ctrl+Shift+C and Ctrl+Shift+V copy
  and paste; Ctrl+C copies a selection and otherwise stays the shell's ^C, Ctrl+V pastes). The tray
  has no title there, so a red dot on its icon stands for the waiting count and a faded icon for an
  unreachable service. When `localhost:4123` is not where the service answers (WSL2 without localhost forwarding, or another machine), Settings → This app → Server takes its address (`HOOKED_URL` overrides it); the service must listen there, `HOST=0.0.0.0`. The session paths the service reports are WSL's (open in editor), and the
  incident.io binary is looked up at its macOS paths only.

## Updating the app (macOS, Windows, Linux)

Every merge to `main` is built and published to a rolling GitHub pre-release, `edge` (see
`docs/updates.md`). The app asks its own service, not GitHub, what the latest build is
(`GET /api/updates`, which relays the pre-release's `manifest.json`) and reads the asset for its
platform: `macos-arm64`, `windows-x64` or `linux-x64`. A platform with no build (macOS on Intel) has no
Updates line and no button.

The app asks 8 s after it starts and every 6 h (Settings → This app → Updates has "Check now", which also
makes the service look at GitHub again). It offers a build whose commit differs and was made later than
its own (`HOOKED_BUILD_TIME`), through a button in the top bar and the Updates line. "Update and restart"
downloads the asset from GitHub only (a URL that is not `https://github.com/…/releases/download/…` is
refused, and nothing goes through the service), checks its SHA-256 against the one the pre-release lists
(a build with no checksum is refused), puts it in place of the running app and starts it:

- Windows: the bare exe is downloaded to `hooked-rune.exe.new` beside the running exe, which is renamed to
  `.old`; the new one takes its place. The new app waits for the old one to exit before it takes the
  single-instance name (`HOOKED_UPDATE_FROM`) and removes the leftovers.
- macOS: the zip (`hooked.app`, signed ad hoc) is downloaded beside the running `.app`, unpacked with
  `ditto -xk`, and swapped in with two renames (the old app is put back if the second fails), as
  `scripts/install-app` does. The old bundle is removed on the next start. The app is opened again with
  `open` once this one has quit. No `codesign` step, and no quarantine attribute, since this app did the
  download. It has to run from an `.app` bundle: a `cargo run` build says so and refuses. The folder
  holding the app must be writable (and macOS App Management must allow the change).
- Linux: the `.tar.gz` holding `hooked-rune` is downloaded and unpacked (with `tar`) in a hidden folder
  beside the running binary, which is replaced by a rename (mode 755) before the app starts again. The
  binary's folder must be writable.

When the service is older than the build on offer (`serverBehind` in the answer), the update is still
offered, with a warning next to it in Settings and in the top-bar button's tooltip: "Your hooked service is
behind this build (it runs …, this build is …). The app may rely on features the service does not have yet:
update the service first."

### Choosing a build

Next to the offer, Settings → This app → Updates lists the builds the pre-release keeps (`releases` in the
`/api/updates` answer: the last 20, each its own never-modified `build-<N>` release), newest first, as
`build 1234 · 2026-11-30 · 76aa759`, with a mark on the one this app is and on the newest. Pick one and
"Install this build" puts it in place of the running app, through the same path as an update (GitHub
download only, SHA-256 required, replace, restart). The automatic "newer only" rule does not apply to a
pick, and a pick leaves the offer above alone (its errors are told under the list).

- Only a build with an asset for this platform (a GitHub release download with a checksum) can be picked;
  the others are listed greyed out, and so is the build this app is (same commit).
- A build is older than this app when it was made no later than `HOOKED_BUILD_TIME` (this app has no build
  counter). Going back asks first: the button turns into "Confirm: go back to build N" next to a Cancel,
  and picking another build cancels it. A newer build installs on the first click.
- A build made after the service's own (`server.builtAt` of the answer, another commit than
  `server.commit`) shows the update warning next to the button; a service whose build is unknown shows none.

The checksum guards against a corrupt or truncated download. The manifest comes from the repository the
service reads (`HOOKED_UPDATES_REPO`), through the service, so only point the app at a service you trust.

`mise run desktop-windows-publish` and the service's `/api/desktop/latest` and `/api/desktop/download`
(a build the service itself holds, `server/desktopUpdates.js`) are still served for apps that predate
this; this app no longer uses them.

## Terminal: what is still missing

- Rendering: sixel images (Ghostty's VT core has no sixel decoder).
- A terminal in its own window: rune gives each window its own app state, so it would need a
  second copy of the terminal's input handling; the side layout covers the use.

## Performance diagnostics

Off by default. Settings → *Performance diagnostics*, or `HOOKED_PERF=1` (`=0` forces it off),
records each frame's update and encode time, the bytes the UI thread allocated, input-to-encode
latency and the process footprint with [`rune-perf`](https://github.com/anomalyco/rune/tree/main/crates/rune-perf):
a bounded, local folder (`~/Library/Application Support/dev.qjoly.hooked-rune/perf`, `perf-headless`
for scripted runs, or `HOOKED_PERF_DIR`). `perf.json` is a snapshot of the last 60 s rewritten
every 2 s; `perf.log` and `perf-incident-NN.json` keep long and stalled frames.
`HOOKED_PERF_PORT=N` also serves procwatch's snapshot (per-thread CPU, live heap) on
`127.0.0.1:N`.

```sh
cargo build --release --features frame-profile   # adds per-phase CPU (view, commit, layout, paint)
HOOKED_PERF_SELF=<your session id> scripts/perf/run --runs 3   # idle-deck conv-scroll review-scroll terminal-busy sidebar-many
```

`scripts/perf/run` replays each scenario headless and prints frame time, thread CPU (with
`frame-profile`), view rebuilds, allocations and memory. Wall times follow machine load; compare
the CPU columns.

## Tuning layout and motion (⌘⇧K)

`desktop-dev` and `desktop-run` build with the `knobs` feature, which adds
[rune-knobs](https://github.com/anomalyco/rune/tree/main/crates/rune-knobs)' side panel: ⌘⇧K
(or *Open the knobs panel* in the palette) opens it, and it tunes sidebar rows, the conversation's spacing and bubbles, the theme's radii,
font sizes and springs, and the terminal's padding while the app runs. `cargo build --release`
(so `mise run desktop`) leaves it out, and every knob reads its default.

Each component declares its knobs beside the code that reads them, with `knobs!` (`ui/src/knobs.rs`),
which registers the group through `rune-register`. A knob is named after its constant, so a
group's Copy gives lines like `BUBBLE_PAD = 10` that replace the matching `BUBBLE_PAD = 12.0`
line as is: paste them over the declaration to make them the new defaults.

`--knobs` opens the panel at launch, `--knobs <group>` on one group (for `--snap`):

```sh
cargo run --features knobs -- --snap /tmp/knobs.png --size 1440x900 -- --session <id> --knobs Bubble
```

## Checking it headless

Rune renders any app without a window, which is how the layout was checked:

```sh
cargo run -- --snap /tmp/deck.png --size 1440x900
cargo run -- --snap /tmp/session.png --size 1440x900 -- --session <id>
cargo run -- --snap /tmp/new.png --size 1440x900 -- --new
cargo run -- --snap /tmp/review.png --size 1440x900 -- --session <id> --lens review   # mcp, trace
cargo run -- --snap /tmp/stats.png --size 1440x900 -- --page stats   # digest, memory, cron, github, settings
cargo run -- --snap /tmp/split.png --size 1600x900 -- --session <id> --split
cargo run -- --snap /tmp/panel.png --size 1440x900 -- --panel panels/progress   # a show_panel JavaScript script, with its state.json (add --panel-minimized for the pill)
cargo run -- --window quick --snap /tmp/quick.png --size 760x500
cargo run -- --snap /tmp/sidebar.png --size 1440x900 -- --session <id> --open-section archived   # any section
cargo run -- --snap /tmp/menus.png --size 1440x900 -- --session <id> --snooze-menu   # --sort-menu, --filter-menu, --more-menu, --model-menu, --effort-menu
cargo run -- --snap /tmp/filter.png --size 1440x900 -- --session <id> --picker filter-repo   # filter-tag
HOOKED_INCIDENT_BIN=scripts/fake-incident cargo run -- --snap /tmp/inc.png --size 1440x900 -- --page incidents --incident INC-409   # --scope merged, --team, --merge
```

`scripts/fake-incident` stands in for the incident.io binary (`HOOKED_INCIDENT_BIN`; empty turns
the page off): the same MCP tools over made-up incidents kept in memory, so a merge and its undo
can be exercised without touching a real incident. `cargo test` runs them against it.

With these flags the app loads the data synchronously before the first frame, so the PNG shows it.
