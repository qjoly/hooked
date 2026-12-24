> [!IMPORTANT]
> hooked moved to **[hookedlabs/hooked](https://github.com/hookedlabs/hooked)**. This repository is
> archived and gets no more changes or releases.
>
> To move an existing install, clone the new repository and run `mise run setup` in it. The new
> repository has a shorter history, so `git pull` from this one cannot reach it.

# 🪝 hooked

> [!NOTE]
> hooked is an initiative of its five maintainers:
> [@briangtn](https://github.com/briangtn),
> [@NahisWayard](https://github.com/NahisWayard),
> [@comeChaslerie](https://github.com/comeChaslerie),
> [@GitBluub](https://github.com/GitBluub) and
> [@qjoly](https://github.com/qjoly).

**A local cockpit for your Claude Code sessions.** See which session needs you, answer it, review
what it changed, and launch the next one, all from the browser.

![The Deck: every session that needs a decision, and the whole fleet at a glance](docs/screenshots/deck.jpg)

- 🔒 **100% local.** Nothing leaves your machine.
- 🕹️ **Drives real sessions.** Launch, answer, approve and interrupt sessions from the browser.
- ⚡ **Real time.** State is pushed over SSE as soon as a hook fires.
- 👀 **Sees every session**, including the ones you opened in a terminal (read-only).

---

## Features

### 🃏 Deck: what needs you, right now

The home page sorts your sessions into decisions. Permission requests, questions and plans to
approve come first, each with its own card, so you can **answer without opening the session**.
Next to it, the fleet view groups every session by project with its state: action required,
waiting for you, working, background, paused, ended.

- Snooze a session (an hour, this evening, tomorrow, Monday) or all of them, archive the ones
  you're done with.
- A session sidebar sorted by status: Waiting, Working and Idle, with Snoozed and Archived
  folded at the bottom. Filter it by repo or tag, or group it by project instead.
- Browser notifications when a session starts waiting on you.
- Tags, session groups, a trash with restore, and an **incognito mode** for screen sharing that
  only shows the sessions you marked.

### 💬 Converse: drive the session from the browser

![A session: the conversation with inline diffs, and the dock with tasks and changed files](docs/screenshots/converse.jpg)

- The full conversation, rebuilt from the transcript: Markdown, Mermaid diagrams, inline diffs
  for every edit, images, subagent calls and background jobs.
- A composer that talks straight to the session: `@` to reference a project file, paste, drop or
  attach any file (uploaded to the server, so it works when hooked runs remotely), `/`
  commands, voice dictation, `!cmd` to run a shell command in the chat. Messages sent while Claude
  works are queued, like in the CLI.
- **Questions, plans and tool permissions** show up as cards: *Allow once* / *Allow always* /
  *Deny* from the browser, no terminal needed.
- Switch the **permission mode** (normal, auto, plan), the **model** and the **effort** live.
  hooked warns you before a model switch throws away a warm prompt cache.
- The dock on the right follows the session: todo list, changed files, subagents, workflows,
  pull requests and screenshots.
- A real terminal (PTY) in the project folder, one shortcut away (`⌘J`).

### 🔍 Review: read the diff like a pull request

![The Review lens: the session's changes file by file, with a review checklist](docs/screenshots/review.jpg)

- Three scopes: what **this session** changed, the **working tree**, or a whole **branch** against
  its base.
- Comment on any line, then send the whole review to Claude in one go. Claude answers in the
  thread, and threads follow the code when it moves (or get marked outdated).
- Mark files as reviewed (`V`), jump to a symbol's definition with `⌘`-click, see who wrote the
  line under the cursor.
- Fix a line yourself: in the working tree and worktree scopes, the pencil by a line (drag it over
  several) rewrites them right in the diff, and `⌘S` saves them to the file.
- A **MCP** lens next to it lists the project's MCP servers, their health, and lets you log in to
  the ones that need authentication.

### 🚀 Launch, resume, fork

![New session: describe the task, pick the model, effort, mode and project](docs/screenshots/new.jpg)

- Start a session from any project with its model, effort and permission mode. Favorite projects
  are pinned at the top.
- **Worktrees**: start a session in a fresh git worktree from the base branch of your choice. The
  branch is named from your prompt (`feat/…`, `fix/…`), and the folder where worktrees go is
  configurable. Open another session in the same worktree, and remove worktrees from the session
  menu or from Settings, which also shows which ones are merged or still hold work.
- **Resume** any past session in one click, **fork** it, or stop it.
- Sessions survive a hooked restart: they are relaunched from the last snapshot, and a session cut
  off mid-turn picks up where it stopped.
- The prompt cache countdown is shown on each session. Optional **auto-compact** compacts an idle
  session just before its cache expires, so coming back later doesn't re-read the whole thread.

### ⌘ Omnibar

![The omnibar: sessions, navigation and commands in one search box](docs/screenshots/palette.jpg)

`⌘P` searches sessions, commands **and the full text of every transcript**. Type `>` for commands
only. Every shortcut can be rebound in the settings.

### 📊 Stats, Digest, Memory, GitHub

![Stats: estimated cost per day, by model, by project, and the most used tools](docs/screenshots/stats.jpg)

| Page | What it shows |
|---|---|
| **Stats** | Estimated cost, sessions, prompts and tokens over today / 7 days / 30 days / all time, broken down by day, model, project and tool. Live 5 h / 7 d rate-limit gauges in the top bar. |
| **Digest** | An AI recap of the previous day: highlights, then one status line per session. |
| **Memory** | What Claude remembers about you and your projects (its auto-memory notes), searchable and filtered by type. |
| **GitHub** | The pull requests and issues your sessions opened or mentioned, with their review state. Sessions get tagged automatically when their PR is reviewed, and can be woken by news on their PR (opt-in). |

### 🧩 Extensions

GitHub, incident.io, Cron and Flows are extensions: each can be switched off as a whole in
Settings → Extensions (page, background work, settings and the tools sessions get). More can be
installed from git through the launcher, with no restart. See
[docs/extensions.md](docs/extensions.md).

| Extension | What it brings |
|---|---|
| **GitHub** | The page above, PR watches that wake a session, PR review tags. |
| **incident.io** | Incidents from the incident.io desktop app, and a button that starts a session on one. Shown where the app is installed. |
| **Cron** | Scheduled sessions: a prompt launched on a five-field cron schedule. |
| **Flows** | Pipelines of driven sessions (pilot, build, review, test, decide), walked like a CI pipeline. |

### 🤖 MCP server

hooked ships an MCP server (`mcp/server.cjs`), so a Claude session can drive the others:
`list_sessions`, `get_session`, `search_sessions`, `start_session`, `reply_to_session`,
`interrupt_session`, `stop_session`, `set_mode`, `set_model`, `get_stats`, `get_digest`,
`reply_review_comment`, plus `show_image` / `show_video` / `show_audio` to display media in the conversation.
A session started this way lands in its parent's group. The extensions add their own tools while they are on:
`watch_pull_request` / `unwatch_pull_request` (GitHub) let a session follow its PR, and hooked messages it when
checks fail or pass, a conflict appears or someone comments; Cron and Flows add tools to manage tasks and flows.

### 🎨 And also

Split view for several sessions side by side, focus mode, several themes (including a Datadog-like
one), and `claude --remote-control` daemons managed per project.

---

## Requirements

- **[mise](https://mise.jdx.dev)**: it installs the right Node version (≥ 24, needed for
  `node:sqlite`) and Rust, and runs every project task. The page you open in the browser is the
  desktop app compiled to WebAssembly: the first build fetches its toolchain (the wasm target, the
  `wasm-bindgen` CLI) and takes a few minutes.
- **Claude Code**, installed and logged in.

That's all: sessions are driven through `@anthropic-ai/claude-agent-sdk`, installed with the
project dependencies.

```bash
# macOS
brew install mise
# any OS
curl https://mise.run | sh

# then, once, in your shell (zsh shown, use `bash` for bash)
echo 'eval "$(mise activate zsh)"' >> ~/.zshrc && exec zsh
```

<details>
<summary><strong>🪟 Windows</strong></summary>

The tested path is **WSL2** (`wsl --install -d Ubuntu`). Do everything inside WSL: install Claude
Code and mise in Ubuntu, then follow the steps below. Claude Code must run inside WSL too, since its
hooks write to the Linux `~/.claude`. The dashboard is then reachable from your Windows browser at
http://localhost:4123.

</details>

## Installation

```bash
git clone git@github.com:qjoly/hooked.git
cd hooked

mise trust        # allow the project's mise.toml
mise run setup    # install Node + deps, build, wire hooked into the Claude Code hooks
mise run start    # start the dashboard
```

Open **http://localhost:4123**.

`setup` adds hooked to the hooks in `~/.claude/settings.json` and keeps a backup next to it
(`settings.json.hooked.bak`).

> [!IMPORTANT]
> **Restart your Claude Code sessions** after `setup` to activate the hooks. Sessions already open
> stay visible through their transcripts, but their live state only appears from their next event.

> [!TIP]
> `mise run service-install` installs hooked as a user service (launchd on macOS, `systemd --user`
> on Linux): it starts at login and restarts on failure. `service-status`, `service-logs`,
> `service-restart` and `service-uninstall` go with it.

<details>
<summary><strong>Without mise</strong></summary>

With Node.js ≥ 24 and Rust ([rustup](https://rustup.rs)) already installed:

```bash
npm install
npm run setup     # wire hooked into the Claude Code hooks (with a backup)
npm run build
PORT=4123 npm start
```

</details>

<details>
<summary><strong>On Kubernetes</strong></summary>

An image (`ghcr.io/qjoly/hooked`) and a Helm chart (`deploy/helm/hooked`) run hooked in a single
pod with a persistent home. See [docs/kubernetes.md](docs/kubernetes.md).

</details>

## Pre-releases

Every merge to `main` is built for every platform and published to the
[`edge` pre-release](https://github.com/qjoly/hooked/releases/tag/edge): the desktop app (macOS on
Apple silicon, Windows x64, Linux x64), the Android APK and an unsigned iOS IPA, which has to be signed
again on install (see [ios/README.md](ios/README.md)). The container image `ghcr.io/qjoly/hooked:latest`
follows `main` too.

The last 20 builds are also kept, each as its own `build-<N>` release, so an app can go back to one.

The apps ask the service whether a newer build exists and offer it, with a warning when the service
itself is older than the build offered. Details in [docs/updates.md](docs/updates.md).

On macOS, install the desktop app from a terminal: a download made in a browser is quarantined and
Gatekeeper refuses an app that is only signed ad hoc, while `curl` leaves no such mark (the app then
updates itself the same way).

```sh
curl -fsSL -o /tmp/hooked.zip https://github.com/qjoly/hooked/releases/download/edge/hooked-desktop-macos-arm64.zip
ditto -xk /tmp/hooked.zip /Applications
```

## Configuration

Most settings live in the dashboard (`⌘,`): default model, effort and mode, shortcuts, theme,
notifications, auto-compact, which models appear in the pickers…

| Environment variable | Effect |
|---|---|
| `PORT` | HTTP port (default `4123`) |
| `HOST` | Listen address (default `127.0.0.1`; `0.0.0.0` exposes hooked on your network) |
| `HOOKED_NO_RESUME=1` | Don't relaunch the driven sessions at startup |
| `HOOKED_NO_CONTINUE=1` | Relaunch them, but don't send "Continue" to the ones cut off mid-turn |
| `HOOKED_NO_UPDATE_CHECK=1` | Don't look for newer pre-release builds on GitHub (the apps then get no update offer) |

Costs are estimates computed from the token counts in the transcripts. Prices live in
`server/pricing.js`.

### Connection profiles

A session normally talks to the Claude account the CLI is signed in to. A **profile** sends it
somewhere else instead: another Anthropic account, or an Anthropic-compatible server such as
LM Studio. Profiles live in `profiles.json`, next to hooked's other data (`~/.claude/hooked/`):

```json
[
  {
    "id": "lmstudio-home",
    "label": "LM Studio (home)",
    "kind": "compatible",
    "env": {
      "ANTHROPIC_BASE_URL": "http://127.0.0.1:1234",
      "ANTHROPIC_AUTH_TOKEN": "lmstudio",
      "ANTHROPIC_API_KEY": ""
    },
    "models": ["qwen/qwen3-coder-30b"],
    "contextWindow": 65536
  },
  {
    "id": "work",
    "kind": "anthropic",
    "env": { "ANTHROPIC_API_KEY": { "fromEnv": "WORK_ANTHROPIC_KEY" } }
  },
  {
    "id": "perso",
    "label": "Personal account",
    "kind": "anthropic",
    "configDir": "~/.claude/hooked/accounts/perso"
  }
]
```

- `env` is what the session's `claude` process gets, on top of your login environment. A value is
  a string, or a reference that is resolved when the session starts, so a token never has to sit in
  the file: `{ "fromEnv": "NAME" }` (a variable of your login environment) or
  `{ "file": "~/path" }`. A reference that does not resolve fails the launch.
- A profile picks the destination entirely: `ANTHROPIC_*` and `CLAUDE_CODE_OAUTH_TOKEN` exported by
  your shell are not passed to a session that uses one. Set `ANTHROPIC_API_KEY` to `""` to be explicit.
- **Add server** (account menu, the avatar, top right) creates a `compatible` profile without editing
  the file: a name, the server's address (a trailing `/v1` is dropped), an optional token, and the
  context size its models are loaded at (`contextWindow`). **Test** asks the server for its models
  first, so a typo or a sleeping machine shows up there, and the models you keep ticked become the
  profile's `models`. A token is stored in `profiles.json`, which hooked creates readable by you only
  (`0600`), as it does for every file it writes.
- `kind: "compatible"` needs `ANTHROPIC_BASE_URL`. Its `models` are the ids of that server; when
  listed, a launch or a model switch is limited to them. An `anthropic` profile takes the usual
  family names (`opus`, `sonnet`…).
- The implicit `default` profile is today's behaviour, and the one used when none is asked for.
- Pick one in **New session**: the picker appears as soon as there is a profile besides the default.
  A `compatible` profile shows its server's models in place of Claude's, and no effort (it means
  nothing there). A session on a profile carries its name in its header. Over the API, it is the
  `profile` field of `POST /api/launch`; `GET /api/profiles` lists them (without their `env`) and
  reports the entries it had to skip. The file is read at every launch.
- `configDir` (`anthropic` only) gives the profile its own Claude account: the session runs with that
  `CLAUDE_CONFIG_DIR`, so it signs in separately and shows its own identity. hooked creates the
  directory (private) and links into it what is not about who is signed in: `projects/` (so every
  transcript lands where hooked reads), `settings.json` (so the hooks apply), `CLAUDE.md`, `skills/`,
  `commands/`, `agents/` and `plugins/`. `.claude.json` (identity, user-scope MCP servers) and the
  login stay the account's own. Anything already in the directory is left as it is.
  On macOS the login is stored in a Keychain item named after a hash of the directory's path, so
  that path must never change: it is kept absolute, without a trailing slash, and two profiles
  cannot share one.
  The account menu (the avatar, top right) is one list of accounts, the main one first (Claude
  Code's own login on this machine), each with its identity, plan and limits. The menu of a card
  has **Use for new sessions** (that account starts selected in New session, and the top bar shows
  its limits outside a session), **Sign in again**, **Sign in with Console (API billing)**,
  **Sign out** and, for a profile, **Remove**. A sign-in happens inside the card; open its link in
  a browser window signed in to the account you mean, since that is the one the CLI will get. Only
  the main account's sign-in replaces a login shared with the rest of the machine, and says so.
  Starting a sign-in for an account ends the one still open for it, and Cancel really stops it.
  **Add account** creates the profile (its directory goes under `~/.claude/hooked/accounts/<id>`)
  and starts its sign-in. **Remove** signs the account out and takes it out of `profiles.json`; it
  is refused while a session runs on it, and its directory is kept on disk, never deleted by hooked.
  The rate-limit gauges follow the account: on a session of a profile with an account of its own,
  the top bar shows that account's 5 h / 7 d limits (read with its own login), anywhere else the
  main account's, and a session on a server with no account (LM Studio…) shows none. The account
  menu lists each signed-in account's limits next to its identity.
- `contextWindow` (`compatible` only) is the context the server loads the model at. The CLI assumes
  200k for a model it does not know and would never compact before the server refuses the request;
  hooked hands it over as `CLAUDE_CODE_MAX_CONTEXT_TOKENS`, which also sizes the context gauge.
- What belongs to an Anthropic account is switched off for a session on a `compatible` profile: the
  prompt-cache countdown, the hold on a model switch while the cache is warm, auto-compact, the
  rate-limit query, and the cost (a model with a provider prefix, such as `qwen/…`, is free).
- A `compatible` profile that lists no `models` offers whatever its server's `/v1/models` returns
  (embedding models left out), read when the picker opens.
- A session keeps its profile when it is resumed, restarted, forked, or brought back after hooked
  restarts. If that profile has since been removed from the file, the resume fails with a message
  instead of falling back to the default one. A fork cut before the first answer of a `compatible`
  profile carries the original's model over.
- **Move to account…** (the session's menu, Claude sessions) stops the session and resumes it on
  another account or server, keeping its id, conversation, tags and group. A turn in progress is lost,
  like for Restart. Between two accounts nothing is asked: the session keeps its model. When either side
  is a server you pick a model, since a server's model ids mean nothing to Anthropic and the other way
  round, and the CLI would otherwise restore the old one and fail on its first request. Over the API:
  `POST /api/claude { "action": "move", "id", "profile", "model"? }`.

### MCP servers per account

Which MCP servers an account can use is not the same for every account: an organization's servers
are out of reach with a personal login, and the claude.ai connectors follow the login. So:

- **An account's own servers** are the ones it has in its own `.claude.json` (`claude mcp add
  --scope user …`, run with that account's `CLAUDE_CONFIG_DIR`), plus its claude.ai connectors. They
  stay with the account, and a server of an organization is simply not there for another account.
- **Common servers** go in `mcp-common.json`, next to `profiles.json`, in the shape of a project's
  `.mcp.json`. Every profile gets them, the default one included, unless it has
  `"commonMcp": false`.
- **A profile's own servers** go in its `mcpServers` (any kind of profile, LM Studio included), for
  its sessions only. They win over a common server of the same name.

```json
{ "mcpServers": {
    "context7": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] },
    "wiki": { "type": "http", "url": "https://wiki.example.com/mcp",
              "headers": { "Authorization": { "fromEnv": "WIKI_TOKEN" } } } } }
```

- A server is `stdio` (`command`, `args`, `env`) or `http` / `sse` (`url`, `headers`). Values of `env`
  and `headers` are literals or `{ "fromEnv" }` / `{ "file" }` references, resolved when the session
  starts. A reference that does not resolve refuses the launch, naming the server and the variable.
- Entries that do not parse are skipped and reported (in the lens, and in hooked's log), never fatal.
  `hooked` is reserved for hooked's own server.
- hooked hands these servers to the session when it starts, as it does its own: nothing is copied
  into any `.claude.json`, so an edit applies to the next session. A server that needs OAuth still
  signs in per account, from the MCP lens.
- The **MCP lens** shows what the session's own account sees (it runs the CLI with that account),
  then the servers hooked adds, marked *Common* or *Profile*. The CLI does not know those, so they
  are described rather than health-checked. A name the account already has is flagged: which of
  the two a session ends up with is not decided here.

## How it works

```mermaid
flowchart LR
  CC[Claude Code sessions] -- hooks --> H[hook.cjs] --> E[(events.jsonl)]
  CC -- transcripts --> T[(~/.claude/projects)]
  E --> S[hooked server]
  T --> S
  S -- Agent SDK --> D[Driven sessions]
  S -- SSE --> UI[Apps: browser, desktop, mobile]
```

1. **`hook.cjs`** is wired into every Claude Code hook and appends one line per event to
   `~/.claude/hooked/events.jsonl`. That gives the live state of *every* session, even one
   opened in a terminal.
2. The **server** also reads the transcripts in `~/.claude/projects` for the conversation, files,
   tokens and costs, and pushes updates to the apps over SSE. The page it serves is the desktop app
   (`desktop/`) compiled to WebAssembly.
3. Sessions launched from hooked run **inside the hooked process** through the Agent SDK. That is
   what makes replying, approving and switching modes possible from the browser.

## Development

```bash
mise run dev       # the server under Vite, reloaded on every back-end change (:5173)
mise run test      # Vitest suite
mise run build-web # rebuild the web app (wasm): a page reload picks it up, no restart
mise run deploy    # rebuild and restart the installed service
mise tasks         # every available task
```

See [`AGENTS.md`](AGENTS.md) for the architecture notes and the pitfalls worth knowing before
changing the back end.

## Uninstall

Remove the hooked lines from the `hooks` section of `~/.claude/settings.json` (the backup made by
`setup` is `settings.json.hooked.bak`), then `mise run service-uninstall` if you installed the
service.

## Privacy

Nothing leaves your machine. `events.jsonl` only stores metadata (event, session, folder, tool
name), never the content of your messages. The only outbound calls are the ones Claude Code itself
makes, plus `gh` for the GitHub page, Anthropic's usage endpoint for the rate-limit gauges and, once
an hour, a download of the pre-release manifest from github.com so the apps can offer updates
(`HOOKED_NO_UPDATE_CHECK=1` turns it off).
