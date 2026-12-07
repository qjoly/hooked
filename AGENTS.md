# AGENTS.md for hooked

hooked is a local dashboard for Claude Code sessions. The front end is SvelteKit / Svelte 5. The back end is plain Node stdlib (`server/*` + `hook.cjs`), with a single runtime dependency for driving sessions: Anthropic's Agent SDK (`@anthropic-ai/claude-agent-sdk`). The MCP server (`mcp/server.cjs`) is a thin client that proxies the local HTTP API.

## Contributing

- **Never push to `main`.** All code lands through a pull request, so the history stays a real changelog.
- Write all code in English: identifiers, comments, commit messages.
- A PR body is a plain list of the features added, nothing else. One line per user-visible
  change. Leave out implementation details (helper names, files touched, state shapes, test
  counts): reviews go feature by feature, and the diff already shows how.

## Dev workflow (a recurring source of confusion)

- **Restarting hooked means `mise run deploy`, never a manual kill.** Driven sessions live inside
  the hooked process, so any restart also kills the Claude session that runs the command. That is
  unavoidable and expected. `mise run deploy` is the only clean path: it rebuilds, restarts the
  service (`launchctl kickstart -k` / systemd `restart`), and on boot `resumeDrivenSessions()`
  brings back the sessions from the last snapshot. A session that was mid-turn gets an automatic
  "Continue" and picks up where the restart cut it off. Killing the process any other way
  (`pkill node`, killing port 4123, `launchctl unload`...) kills the session with no rebuild, no
  restart and no resume. Claude ends up killing itself for nothing.

- **`mise run desktop` can restart hooked too.** It runs `mise run deploy-if-stale`, which
  deploys when `build/` lags behind the checkout (a build input differs between the build stamp's
  commit and HEAD, or changed on disk since the build), and otherwise does nothing. If the restart cuts the session short,
  rerun the task: the back end is current by then, so it only builds and installs the app.
- `npm run live` (Vite, `:4123`, `--strictPort`) is the live workflow to prefer. It gives front-end HMR and server reloads. The SvelteKit dev server runs the `/api/*` endpoints (`+server.js`) in-process, and Vite re-executes changed `server/*` / `#lib/server/*` modules on the next request, so a back-end change takes effect with no rebuild or restart. It uses the same port as prod (4123); `strictPort` fails loudly if `node build` still holds the port, instead of drifting to 4124.
- `npm run dev` (Vite, `:5173`) is the same as `live`, on Vite's default port.
- `npm start` (`node build`, prod, usually `:4123` through `PORT`) does not reload. After any change, run `mise run deploy` (build plus service restart, see the first bullet). **Never run `npm run build` on its own, not even "just to check it compiles":** it rewrites `build/` under the running service and kills hooked. To check without deploying, run `npm test`. The restart is needed because:
  - the server bundle is loaded into memory at startup;
  - the served HTML points to asset hashes fixed at build time;
  - `static/` is served from a list adapter-node records at build time. A file added later (a font, say) returns 404 until the next build.
- hooked is a SPA. Moving between sessions is client-side routing, so the tab keeps the old JS. Loading new code takes a full browser reload (Cmd+Shift+R), not an in-app click.
- Before concluding that something doesn't work, make sure you are testing the latest build (restarted `node build` process plus a hard reload), especially in Gecko/Firefox.

## Driving sessions (`server/agent.js`)

Claude Code sessions run inside the hooked process, through the Agent SDK's `query()` in streaming input/output mode. `server/agent.js` keeps a `session_id → live entry` registry and exposes all the controls: launch, reply, interrupt, mode, model/effort, kill/restart, and answers to questions, plans and permissions.

- **The registry is pinned on `globalThis`** (`Symbol.for('hooked.agent.registry')`). Otherwise
  Vite re-executing the module after a back-end change in `npm run live` would start from an empty
  registry and lose the running sessions. They live in this process, not in a detached tmux.
- **A running turn does not survive a hooked restart, but the session does.** The process dies
  with hooked (the accepted cost of hooked owning the process). A snapshot of the driven set is
  kept up to date in `driven-sessions.json` and replayed at startup: `resumeDrivenSessions()`
  relaunches each entry with `--resume`, one after the other. A session that was waiting comes
  back with no prompt, so it uses no turn. A session killed mid-turn (`busy` in the last snapshot)
  gets an automatic "Continue", because the restart stole its turn (`HOOKED_NO_CONTINUE=1` turns
  off that prompt but keeps the resume). Safeguards: at most 6 sessions per boot, and nothing wakes
  up if the snapshot is more than 12 h old. A hooked that has been off for a week should not spawn
  six CLIs at login. `HOOKED_NO_RESUME=1` turns the mechanism off. The snapshot is written by
  polling (every 10 s), not on each mutation of `live`: six places mutate the registry, and missing
  one would leave a wrong file. The Resume button covers everything else.
- **"Ended" is not "archived".** A restart kills the subprocesses, which fires `SessionEnd` and
  marks them `ended`. `isSessionArchived()` used to treat that as archived, so the session left
  the active list and had to be fished out of the Archived tab. An ended session now counts as
  archived only once it is cold (24 h without activity, see `isFinishedAndCold` in `format.js`).
  Explicit archiving still moves it right away.
- **Global hooks keep running.** `settingSources` stays at its default (all sources), so
  `~/.claude/settings.json`, and through it `hook.cjs` and `events.jsonl`, runs for SDK sessions the
  same way as for a session opened by hand. **Do not pass `settingSources: []`:** it would cut off
  pending questions and plans, todos, background jobs and the statusline in one go. Checked end to
  end: a session launched through the SDK does write `SessionStart` / `UserPromptSubmit` / `Stop`
  to `events.jsonl`.
- **A driven session gets the terminal's tools back through its environment.** Launched by an SDK,
  the CLI keeps Artifact (claude.ai artifacts, slides and designs) and the task tools (`TaskCreate`…,
  read by `server/todos.js`) off. `withTerminalTools()` sets `CLAUDE_CODE_ARTIFACT=1` and
  `CLAUDE_CODE_ENABLE_TODO_TOOLS=1`, unless the profile sets them. The other built-in tools a
  session lacks (WebFetch, Projects, ClaudeDesign, SendUserFile…) are off by account or
  organisation policy, which hooked cannot lift. Changing this list costs every session launched or
  resumed afterwards one re-cache.
- **Two layers deliberately overlap for state.** The registry is authoritative for a driven
  session: the `canUseTool` promise is the wait itself, so the two cannot drift apart. Hook events
  remain the fallback, and the only source for a session opened outside hooked. That session stays
  visible and up to date; it just can't be driven.
- **`canUseTool` blocks Claude** until the promise resolves. There are three cases, and only one
  can be pending at a time:
  - `AskUserQuestion` returns `{behavior:'allow', updatedInput:{…, answers}}` (`answers` maps
    question text to label, comma-separated for multi-select);
  - `ExitPlanMode` returns `allow` (plus `setPermissionMode` to `acceptEdits`/`auto`) to approve,
    or `deny` with the feedback as the message to reject;
  - any other tool is a permission request. The UI shows it as a 3-option AskUserQuestion
    (`Allow once` / `Allow always` / `Deny`), so the existing `Question` component renders it with
    no extra front-end code, and tools can be approved from the web (this used to need the
    Terminal tab, so tmux). **The option order is a contract** with the dispatch in
    `answerPendingSelection` (index 0/1/2).
- **Always release a pending wait before killing or interrupting.** A `canUseTool` promise left
  pending blocks the subprocess on exit. `readLoop` (in its `finally`), `interruptSession` and
  `killSession` all resolve it.
- **The user's profile environment has to be injected by hand.** The old driver started `claude`
  through `$SHELL -l -i -c …`, so `~/.zprofile` / `~/.zshrc` were sourced. The SDK spawns the CLI
  with hooked's environment, which under launchd is a PATH frozen when the service was installed.
  Measured: 26 PATH entries lost (`~/.krew/bin`, `~/.nix-profile/bin`, `~/go/bin`, `~/.local/bin`,
  `/sbin`, `/usr/sbin`...) along with real variables (`GITHUB_TOKEN`, `NIX_SSL_CERT_FILE`,
  `K9S_CONFIG_DIR`...). The result was `kubectl` without its OIDC auth plugin and `gh` without a
  token. `loginEnv()` therefore resolves the login shell's environment once (about 1.8 s, async,
  cached on `globalThis`, warmed up at import) and passes it to the SDK as `env`. The merge order
  is `{...process.env, ...profile}`, so the profile wins, as before. Variables that belong to the
  resolving shell (`PWD`, `SHLVL`, `TMUX*`, `__MISE_*`) are filtered out, since injecting them
  would be wrong.
  > Keep in mind: if a profile exported `ANTHROPIC_API_KEY`, every session would switch to API
  > billing instead of the subscription. That was already true with tmux, and it is still a trap.
- **`bypassPermissions` skips `canUseTool` for ordinary tools**, but not for `AskUserQuestion` /
  `ExitPlanMode`. Checked live in both `auto` and `bypassPermissions`: both deliver the question
  to the callback. In bypass mode you lose the permission card, which is the point of the mode,
  but you keep questions and plans. The SDK prints a warning on every launch in this mode. It is
  noise, not a bug.
- **No statusline runs for a driven session**, because the statusline is rendered by the TUI. The
  `statusline-tap.sh` tap has nothing to drop for these sessions, so everything that only exists
  there (context fill, freshly rendered 5 h / 7 d rate limits) stayed frozen on the last terminal
  opened by hand. `server/agent-status.js` queries the `Query` instead (`getContextUsage()` plus
  `usage_EXPERIMENTAL_…()`, the latter looked up by prefix because its name will change once it is
  stable) and writes to `STATUS_DIR` in the statusline format. One format, two producers, with
  `status.js` / `stats.js` / the UI unchanged. It refreshes at the end of each turn, throttled to
  every 15 s during a turn, best effort. On the reading side, between a snapshot and the
  `/api/oauth/usage` poll, the fresher one wins: a three-day-old file must not freeze the gauges.

- The first prompt is sent right away. The SDK buffers input until the CLI is ready, so there is nothing to wait for or detect.

- **Loop guard** (`src/lib/loopGuard.js`): 4 failing tool calls in a row with the same tool and input
  interrupt the turn and set `st.stuck` (shown as a banner) until the user replies. Claude is
  tracked in `readLoop` (`trackClaudeTools`), pi through `st.onToolResult` from its
  `tool_execution_*` events, ACP from `tool_call(_update)`. Seen live: codestral resent one broken `codemode` script 20 times.

- **The prompt cache lives on the server, not in the process.** It is keyed on the exact bytes of
  the prefix (tools, then system, then messages) and lives for 1 h after the start of the last
  request (the CLI's automatic TTL on a subscription within plan limits; 5 min in overage or with
  an API key). Each read refreshes it for free. A CLI that is alive but idle keeps nothing warm,
  and a `--resume` finds the cache again if the rebuilt prefix is identical. Measured over 45 days
  of transcripts: 93% hits for pauses up to 55 min, 2% past 1 h, and a third of the misses could
  have been avoided. One cause was hooked passing the snapshot's `model` on every resume, which
  overwrote the choice made during the session (opus ↔ fable on every deploy, 300k+ tokens
  re-cached each time). Hence:
  - on resume, never pass `model` (the CLI restores the transcript's model; `--model` overrides
    it), and pass the same `effort` explicitly (the CLI does not restore it, see
    claude-code#66005). This is `resumeLaunchArgs()`, pure and tested; the snapshot stores the
    effective effort;
  - the cache model lives in `src/lib/promptCache.js` (pure, shared by server and UI). The
    registry timestamps each request (`isRequestStart`) and keeps `lastUsage` from the `result`
    (equal to the CLI's `context_tokens`, checked live). On resume, the clock is seeded from the
    transcript;
  - **Auto-compact** (hooked setting `autoCompact`, off by default, threshold `minContextK` =
    100k) sends `/compact` about 5 min before expiry (at 55 min with the 1 h TTL) to every driven
    session that is waiting for a reply. Compacting while the cache is warm reads the conversation
    at the cache-read price and leaves a summary, so coming back 2 h or a day later re-caches the
    summary instead of the whole thread. Checked live: a `/compact` pushed into the SDK input is a
    separate turn, closed by a `result` (`turns: 0`) with no assistant message, and it does read
    the cached prefix. It never runs on a cold cache, never during a question (`canUseTool` blocks
    the turn), and never below the threshold (a cold re-cache is cheap there, and compacting would
    lose the thread for nothing). It doesn't repeat: `compact_boundary` resets the clock and size
    to unknown, so the session only becomes eligible again after a real turn. Compaction loses
    information, which is why it is opt-in. In the conversation, a compaction shows as a single
    system line, and neither the summary (`isCompactSummary`) nor the echo of a bare `/compact` is
    shown as a "You" bubble;
  - **switching models mid-session throws the cache away** (caches are per model). The SDK hook
    `PreModelSwitch` refuses a `setModel` that hooked requested while `prompt_cache_warm` is true,
    and `/api/model` answers `{ held, cacheImpact }` with the CLI's numbers; the UI asks for
    confirmation and resends with `force`. Checked live: the hook decides before `setModel()`
    resolves.

## Providers and engines (`server/providers.js`, `docs/providers.md`)

A **provider** is configuration (`settings.json` → `providers`, Settings → Providers). An
**engine** is code: `claude` (the Agent SDK path above), `pi` (`server/piAgent.js`, RPC), `acp`
(`server/engines/acp.js`, any Agent Client Protocol agent), or an external module in
`~/.claude/hooked/providers/` (`HOOKED_PROVIDERS_DIR`). Full reference in `docs/providers.md`; how to
add a provider or a bridge, step by step, in `docs/adding-a-provider.md`.

- **Never test a provider id.** Ask the registry: `engineForSession(s)` for the session store
  (conversation, trace, todos…), `driverFor(st)` for the live driver, capabilities for what the UI
  may show (`can(id, cap)` in `src/lib/providers.js`). A custom provider such as `mistral` runs on
  the `pi` engine: `s.provider === 'pi'` misses it.
- **Files and storage go through engine hooks**: trash (`setArchived`, `listTrashed`, `restore`, once
  per store like the scan), Review (`fileOps`), served files and screenshots (`toolPaths`,
  `screenshots`), background output (`backgroundJobs`). A missing hook degrades to an empty answer.
- **So do the UI's per-engine features**: the MCP lens (`mcp` hook, its `descriptor` in the provider
  list), the Skills page (`skillRoots`), the resume command (`resumeCommand`, sent in the session
  detail), the pickers (`options` for every provider, hide list `hiddenModelsSetting` +
  `hiddenModels`). A request that names no provider means Claude Code (`legacy` in the list); a new
  session without one goes to `isDefault`. Wire values from before providers stay (`/api/pi-options`,
  `/api/mcp` `provider: "pi"`, `hiddenPiModels`, `usage.pi`, review `author: "claude"` =
  `AGENT_AUTHOR`): the desktop, iOS and Android apps read them.
- **Claude is a regular engine.** Its driver's code stays in `agent.js` (`claude*` functions, next
  to readLoop's state) and `server/engines/claude.js` exposes it; its fork is
  `server/engines/claudeFork.js`. Every control goes through `driverFor(st)`, and a Claude card's
  answer is turned into the SDK's result in one place (`sdkPermissionResult`).
  `test/claudeDriver.test.mjs` pins what reaches the SDK.
- **Built-ins keep the historical settings shape.** `providers.claude` / `providers.pi` stay bare
  mode strings (`'auto' | 'on' | 'off'`) until customised, and `/api/sessions` still sends
  `providers: { id: enabled }` (the desktop app reads `.claude` / `.pi`). New fields are additive.
- **Session attribution is by model.** Providers on the same engine and store (pi providers on the
  same agent dir) are scanned once; a session goes to the first provider whose `models` globs match
  its `provider/id`, else the catch-all. So a pi session's provider can change with its model.
- **pi models are qualified** (`mistral/devstral-medium-latest`, from `pi --list-models`, parsed in
  `server/piCatalog.js`). Nothing is Mistral-specific any more: the title model and context windows
  come from the provider config or pi's catalogue. Cost comes from the agent (pi's `usage.cost`, an
  ACP agent's), else the provider's `prices`; `server/pricing.js` only knows Claude's families, and
  anything else stays unpriced rather than billed as Opus.
- **ACP sessions are journaled by hooked** (`server/engines/journal.js`,
  `~/.claude/hooked/agent-sessions/<provider>/<id>.jsonl`): agents keep history in their own
  format, so the journal is what the list, conversation, Trace, search, trash, screenshots and the
  Review lens (the diffs the agent reports) read. During
  `session/load` the replay is not journaled again, except for a session hooked never saw (listed
  by `session/list`): its replay becomes its journal. hooked's MCP server is injected into every ACP
  session through `session/new`'s `mcpServers`.
- **ACP capabilities, models and efforts come from the agent** (`initialize`, a throwaway session
  when nothing is cached: `.options.json` next to the journals). Never test an agent's name: Vibe's
  `_meta` and `_session/*` readings live in `server/engines/acpVibe.js` and return nothing for
  other agents.
- **pi sessions run hooked's pi package** (`pi-package/`, `server/piHooked.js`,
  `docs/pi-package.md`): hooked's tools as native `hooked_*` tools, `AskUserQuestion` /
  `ExitPlanMode` / `TodoWrite` (the dock reads the last call, `latestPiTodos`), `Agent` (a child
  `pi -p` whose tools are bounded by the parent's mode, since it cannot ask), `Workflow` (Claude
  Code's script API over those subagents, no resume), `WebFetch`, `WebSearch`
  (a traceless `claude -p` on Haiku whose only tool is WebSearch),
  `BashBackground` / `BashOutput` / `KillShell` (the end wakes the agent; jobs die with the pi
  process and the dock reads them back, `piBackgroundJobs`), a permission gate
  following the mode and auto-approve. The follow-up suggestion (`st.followup`) of a pi (or ACP) session comes
  from a utility call on a small model after each turn (`server/followup.js`), since neither pi nor
  pi-claude-bridge has Claude Code's `prompt_suggestion`. Its dialogs reach hooked as
  RPC `extension_ui_request` records titled `[hooked:<kind>] <json>` and become the same
  `pendingAsk` cards as the Claude path. It never changes the system prompt between turns (a cache
  miss on every provider). `"hookedPackage": false` on a provider turns it off.
- **Claude through pi-claude-bridge** is a pi provider (`args: ["-e", "npm:pi-claude-bridge@…"]`).
  The Claude Code sessions the bridge runs as the model of a pi session are hidden from the Claude
  list (`server/bridgeShadows.js`), and their hooks are dropped (`hook.cjs` exits on pi's
  `PI_CODING_AGENT` mark, which hooked strips from the sessions it drives). The bridge also
  excludes Claude Code's context files, so `mise run pi-migrate` (`scripts/pi-migrate.mjs`) brings
  the global `CLAUDE.md` (managed block in `~/.pi/agent/AGENTS.md`), `~/.claude/skills` and the
  enabled plugins' skills (pi's `skills` setting), Claude's user-scope MCP servers and the
  claude.ai connectors pi can reach (`~/.pi/agent/mcp.json`; a connector qualifies by its OAuth
  metadata, not by its tool list) to pi; `~/.pi/agent/pi-migrate.json` records what it added.
- **Utility calls go through `oneShot`** (`server/oneShot.js`, `ctx.oneShot`): digest, auto-tags,
  follow-ups and branch names send one traceless prompt to `utilityProvider`, else the first provider
  whose engine has the `oneShot` hook (Claude Code, then pi). Never spawn `claude -p` / `pi -p` for
  that in a feature. WebSearch in the pi package stays a `claude -p`: it needs Claude's search tool.
- **Sign-in is an engine hook** (`accounts`, capability `accounts`): Accounts shows one section per
  enabled provider that has it (`ProviderAccounts.svelte`, `/api/provider-accounts`), and shutdown
  calls each engine's `accounts.shutdown()`. pi's is `server/piAccounts.js`, ACP's
  `server/acpAccounts.js`. Claude keeps its own account section (profiles); only its shutdown goes
  through the hook.
- **External engines load at boot, before resume** (`hooks.server.js`), and can be reloaded from
  Settings. A module cannot take a built-in engine id. `test/fixtures/providers/echo-engine.mjs` is
  a complete minimal engine, driven end to end through `agent.js` in `test/providerRegistry.test.mjs`.

## Session groups (`server/sessionMeta.js`, `GroupTabs.svelte`)

Every session belongs to exactly one group. A session on its own is an implicit one-member group
(nothing stored, rendered exactly as before). The panels (sidebar, Deck fleet) list groups, through
`groupUnits()` in `state.svelte.js`.

- **A group is identified by its parent session.** Storage is in `session-meta.json`: each child
  carries `groupOf: <parent>` (plus `groupAt`, which orders the children), and the parent carries
  the optional `groupName`. `groupOf` always names the top parent (chains are flattened and cycles
  dropped on read), so a client that only reads `groupOf` (Android, desktop, MCP) sees a flat
  group. Nesting has no depth limit and lives in `groupParent`, the direct parent when it is
  another member (absent = child of the top parent). Moving or detaching a session takes its
  sub-sessions with it; only the sidebar indents the tree.
- **Automatic MCP link.** The CLI exposes no session id to its MCP servers, so hooked injects
  `HOOKED_LAUNCH_KEY` (the registry entry's `launchKey`) into the env of the `mcp/server.cjs`
  proxy. `start_session` sends it back as `parentKey`, and `launchSession` nests the new session
  under the caller. This only works when the caller is driven by hooked; a session opened by
  hand has no key. `start_session` with `group: false` skips the join (the key is still sent, so
  incognito is inherited either way).
- **MCP tools** `group_sessions`, `ungroup_session`, `set_group_mother`, `rename_group` wrap the
  `POST /api/session-meta` ops and answer with the affected group only, not the whole meta map.
  `list_sessions` / `get_session` carry `group` (`{ mother, name, members }`, null for a lone
  session), computed by `groupInfo()`.
- **Archiving the parent archives the whole group.** A child is archived on its own and stays in
  its group.

## Extensions (`extensions/`, `server/extensions.js`, `docs/extensions.md`)

Every optional feature is an extension: one folder each (`extensions/<id>/` with an
`extension.json`), switched as a whole in Settings → Extensions (`settings.extensions`). Pages:
Stats, Digest, Memory, Skills, Prompts, Cron, GitHub, incident.io, Flows, Learning (off by default: a
`featureFlags.learning` left on carries over to its switch, `learningFromFlag` in
`server/settings.js`). Session lens: Trace, and Artifacts (desktop app only). Review filter: Hide
tests. Window: Grafana views. Agent tools only: Show your work, Panels, Side quests (off by default). Tool and instructions: PR approval gate (its wait, `/api/pr-approval`, stays in the core and answers `extension_off` while it is off).
Settings and background work: the 5-hour window (`warmup`), Remote control, Auto-pull, Worktree
cleanup, Auto-tags. The full list, the contract and what stays in the core and why are in
`docs/extensions.md`. Each extension's README holds its own rules and traps; read it before
touching the extension.

- **One kind.** Every extension follows the contract: loaded at runtime from a hashed copy of its
  folder, server code through `ctx` only, its UI (page, settings section, lens, window) compiled at
  runtime. Installing, updating or removing one (launcher, or `POST /api/extensions/reload`) needs
  no rebuild and no restart. Nothing of an extension is compiled into the build; a manifest that
  still says `legacy` is rejected. The core imports no extension.
- **Nothing outside the folder names an extension**, except compatibility paths, each listed in
  `docs/extensions.md`: the native desktop and Android pages, lenses, windows and settings sections
  (mapped to their extension, hidden by `extension_on` / `moduleOn` when it is off), and the core
  forwards (`callExtensionRoute`) of `/api/worktrees` (cleanup, pull), `/api/query-result`,
  `/api/session/trace`, `/api/panel`, `/api/pr-watch`.
- **An extension's settings keys are declared in its own `settings.json`** (default + validation,
  `server/settingsSchema.js`); `server/settings.js` names none. The core builds defaults and
  validation from the extensions switched on, so an extension off has its keys absent from
  `GET /api/settings`, ignored on write, and **kept on disk untouched** (also while not loaded yet,
  or uninstalled). Never make `writeSettings` drop a key it does not own.
- **Settings keys never moved.** A converted feature keeps its keys at the same place in
  `settings.json` (`warmup`, `digest`, `remoteControlProjects`, `autoPullProjects`,
  `worktrees.cleanup`, `promptLibrary`, `showWork`, `prGate`, `autoTags`, `autoPrWatch`,
  `autoPrReviewTag`, `featureFlags.showPanels`), now declared by the extension, read through
  `ctx.hookedSettings()` and edited by its settings section: the desktop and Android apps edit them
  natively, so no migration. The extension switch brings the feature; the old key still arms it.
  `test/extensionSettings.test.mjs` replays the old `sanitize` output for them (fixture captured
  before the move, never recaptured).
- **A tool that left the core keeps its place** (`after` in `tools.cjs`): `get_stats`,
  `get_digest`, `show_image/video/audio`, `show_query`, `show_panel` are served at their historical
  position inside the core list, by both engines, and only while their extension is on (and their
  setting, `toolsWhen`). The PR gate's text comes from the extension's `instructions(settings)`.
- **Off means off everywhere**: API 404 `extension_off`, page gone from the web, desktop and
  Android navigation, background loops stopped (`stop()`), tools no longer offered to new sessions
  (`HOOKED_EXTENSION_TOOLS`, read by the MCP server and by hooked's pi package). Running sessions
  keep their tools until they restart.
- **Tool order is per engine and pinned**: MCP by id, pi in navigation order, each engine's
  historical order, anchored tools at their place. `test/extensionTools.test.mjs` (fixtures) and
  `test/extensionToolsHistory.test.mjs` (the core source before the move, every setting on) compare
  both, byte for byte; a change there costs every session its prompt cache. Never recapture them.
- **Loops that launch sessions or processes only run in the service** (`ctx.service` /
  `start({ service })`): the Cron scheduler, the Flows engine (adopting runs in `afterResume`), the
  Digest scheduler, auto-pull, worktree cleanup, auto-tags, the remote-control reconcile at start.
  PR watches and the 5-hour window's tick run everywhere, as they always did.
- **Never mutate `process.env` in the service.** The page compiler runs `vite.build()` in a child
  process for that reason: Vite sets `NODE_ENV`, and resumed sessions inherited it.
- `settings.modules` and `GET /api/modules` survive only as a mirror and an alias for Android.

## Scheduled tasks in a session (`server/sessionSchedules.js`, setting `sessionSchedules`, on by default)

A prompt sent into an existing session, with its context: once (`in 30m`, `at 15:00`), every N, or on
a cron schedule. The Cron extension starts a new session per run; this does not. After Hermes' `/loop`.

- **Three ways in**: `/later …` in the composer (intercepted in `pushReply` through
  `agentExtensions.onCommand`, never sent to the model), the dock card (shown only once the session
  has a task: opt-in), and the MCP tools
  `schedule_in_session` / `list_session_schedules` / `cancel_session_schedule` (own session by
  launch key, so not for pi). `/loop` and `/schedule` stay Claude Code's.
- **A run is an ordinary user message**, sent only while the session is idle (no turn, no pending
  question); missed runs collapse into one, and the next run is anchored on the fire. A session that
  is not live is resumed with the run as its prompt; an archived one pauses the task.
- **Stops**: `LOOP_COMPLETE` on its own line in the reply, `--times`, 100 runs (pauses). Interrupting
  a run pauses it. Firing is service-only (it resumes sessions), like the Cron scheduler.
- The core's cron parser is `src/lib/cron.js`. The Cron extension cannot import the core, so it
  keeps an identical copy in `extensions/cron/lib/cron.js` and tests that one;
  `test/cronParserCopy.test.mjs` keeps the two byte for byte equal.

## Incognito mode (`ui.incognito`, `incognito` flag in `session-meta.json`)

This is for screen sharing. While the mode is on, the dashboard shows only the sessions marked
incognito. The mode itself is local to the browser (localStorage), since it is a display state.
The flag lives on the server (`session-meta.json`), so the set of sessions survives a reload and
follows you from one browser to another.

- **The server sets the flag at launch**; the front end never guesses it. `launchSession` marks the
  new session if the dashboard asked for `incognito`, or if its parent is incognito (MCP
  `start_session` / `groupWith`), and `forkSession` copies it from the original session. Without
  that inheritance, a sub-session created in the middle of a demo would vanish from the screen the
  moment it was born.
- **There is one filtering point: `data.sessions`** (`state.svelte.js`). The raw server list lives
  in `raw`, and `data.sessions` is the filtered view. Every panel (sidebar, Deck, splits, group
  picker, palette) reads it, so none of them has its own filter. `loadSessions`, on the other hand,
  compares freshness on `raw`: in incognito the view is empty until `ui.meta` comes back, and
  relying on it would stop the resync from ever firing.
- **Filtering the lists is not enough.** A session pane renders its conversation by id. The
  `hidden()` guard in `session/[id]/+page.svelte` hides the pane instead of redirecting; being
  declarative, there is nothing to undo, and it fixes itself once `ui.meta` arrives. Two other
  leaks get the same treatment. Notifications: `checkNotifications` receives the visible list,
  because a system popup with the title of a hidden session is exactly what the mode prevents.
  Full-text search: it runs on the server and ignores the mode, so `CommandPalette` drops hits from
  hidden sessions.
- **Tags are filtered separately.** `allTags()` / `tagUsage()` read `ui.tags`, not
  `data.sessions`. Without a guard, the filter bar, the modal's suggestions and the settings tag
  manager would name hidden sessions. Toggling the mode also clears `ui.tagFilters` (transient
  state): an active filter on a tag that just disappeared from the bar would empty the sidebar with
  nothing to explain why.
- **Out of scope:** Stats and Digest, which aggregate every session without going through
  `data.sessions`.

## GitHub calls (`server/ghClient.js`)

Every GitHub read and write goes through `ghRest` / `ghGraphql`, never through a spawned `gh`
subcommand. `gh` only hands over the token (`gh auth token`, cached 5 min, dropped on a 401);
`GH_TOKEN` / `GITHUB_TOKEN` from the login env win over it, as they did for `gh` itself. The design
follows T3 Code's (MIT, pingdotgg/t3code).

- **One request policy for the whole process**, pinned on `globalThis`: at most 8 requests in
  flight (bursts trip GitHub's secondary rate limit), quotas read from `x-ratelimit-*`, and a host-wide
  pause on a 429 / limit-naming 403 / GraphQL `RATE_LIMITED` (which arrives as HTTP 200), until
  `Retry-After` or the reset, else backoff from 30 s to 15 min.
- **Pass `background: true` for anything nobody is waiting on** (pollers). Background reads yield to
  the pause and stop at 10% of the quota, so a click in the UI still goes through.
- **`etag: true` on REST reads that get polled** (notifications, runs, diffs): a 304 costs no quota.
- A cross-origin redirect (job logs on blob storage) is followed without the token.
- `ghMeta.ghViewMany` batches link summaries into one aliased GraphQL query, and its cache TTL
  follows activity: 1 min for a PR updated in the last 30 min, 5 min when quiet, 30 min after a
  day, never again once merged/closed. The GitHub extension's PR review tags tick every minute on top of it.
- **PR watch** and **PR review tags** belong to the GitHub extension: see `extensions/github/README.md`.

## Worktrees (`server/worktrees.js`)

hooked creates the worktree itself (`git worktree add --no-track -b <branch> <dir> <base>`), then
launches the session in it with a plain `cwd`. It no longer passes `claude --worktree`: with that
flag the CLI picked the path, hooked only learned it from `system/init`, and so it could not reuse,
list or clean up the worktree.

- **`--no-track` is deliberate.** A branch started from `origin/main` would otherwise track `main`,
  and with `push.default=upstream` a bare `git push` would land on `main`.
- **Branch naming happens after the launch.** The session starts at once on a temporary
  `hooked/<8 hex>` branch, in a folder named after the hex. A utility call on a small model (`server/oneShot.js`, as
  the Auto-tags extension) then suggests `<type>/<slug>`, and `git branch -m` renames the branch under the
  running agent. The directory keeps its first name, since the session's cwd (and transcript
  folder) is bound to it.
- `worktrees.json` records what hooked created (`base`, `branch`, sessions). Listing also finds
  worktrees hooked did not create, through the repositories of known sessions. Removal is refused
  while a driven session runs inside, and needs `force` with local changes. The branch is deleted
  only when the base already has all of its commits (`base..HEAD` empty, or its PR was
  squash-merged while the worktree still sits on the PR's last commit).
- **Removing a managed worktree leaves a record** (`removedAt` + last `head` in `worktrees.json`,
  pruned after 180 days). Resuming a session whose cwd is gone calls `restoreWorktree()`, which
  checks the branch (or that commit) out again at the same path, since the transcript is bound to
  it. `uniqueDir` never hands a recorded path to a new worktree.
- **Automatic cleanup** (the `worktree-cleanup` extension, `worktrees.cleanup` setting, off by default)
  removes managed worktrees once every session in them is archived, or after N idle days. It runs
  hourly (first pass 5 min after boot, so resumed sessions count as live), 20 s after any archive
  (its `session:archived` listener; `onSessionArchived` covers every archive path), and from
  "Clean up now".
  Dirty or live worktrees are kept; ignored files are not protected. Started with the other
  service-only loops, so a bare `npm run live` never removes anything on its own.
- **Auto-pull** (the `auto-pull` extension, `autoPullProjects` setting, off by default) fast-forwards
  the main checkout behind each session of the last 30 days, every 10 min. Only on the default
  branch (local name and upstream both match `<remote>/HEAD`), with no changed or untracked file,
  no local commit and no live session in that checkout. Not to be confused with `autoGitSync`,
  which only updates hooked's own checkout.
- Sessions carry `worktreeOf` (the main checkout, read from `.git` files with no subprocess). It
  drives "Collapse worktrees" in the project picker, the worktree actions of the session menu,
  and the Review lens's **Worktree** scope (the default there): `merge-base(base, HEAD)` → disk,
  commits and uncommitted edits as one diff per file (`buildVcsBaseChanges`). The base is the one
  recorded at creation, else `origin/HEAD`, so a stale local `main` never leaks upstream commits in.
- **Any session can review other worktrees in that scope.** The scope's picker attaches linked
  worktrees to the session (`worktrees` in `session-meta.json`, ops `attach-worktree` /
  `detach-worktree`; the route stores the worktree holding the path, never an arbitrary
  directory), so a session that runs in the main checkout, or created a worktree itself, sees the
  same diff. `vcs-base-diff?root=` only accepts an attached worktree, and `reviewCheckoutFor`
  lets blame, definitions and Claude's review threads read files from it. Comments made there go
  to the open session, with absolute paths. Their keys are `wta:<root>:<base>:<j>`; the session's
  own worktree keeps `wtb:<base>:<j>`, which the desktop and Android apps mint too.

## What the move away from tmux removed

These were removed because they were tmux-specific and have no equivalent: the Terminal tab (an xterm mirror of a pane), the MCP tool `show_in_pane`, `Copy attach` / `tmux attach`, the tmux sidebar (`tmux/`), and driving a session started outside hooked (that relied on `send-keys`). The remote-control daemons are kept. They are now detached processes supervised through a PID file (`rc-daemons.json`) and recognized in the dashboard through `HOOKED_RC=1`, which `hook.cjs` copies into an `rc` flag.

These no longer need to exist and must not come back: parsing the spinner, the mode footer or the ghost text; comparing screen captures to guess "still writing vs done"; ink anti-coalescing delays between keystrokes; accepting the trust dialog; clearing the re-injected prompt after an Escape; confirming the "the conversation will be re-read" dialog after `/model`; and all the concurrent capture warm-up (`warmPaneCaptures`), which only existed because `capture-pane` was synchronous and blocked the event loop.

## MCP lens (`server/mcp.js`, `Mcp.svelte`)

`/mcp` used to be a CLI TUI screen. Now that sessions live in the hooked process through the Agent
SDK, there is no interactive terminal to open it in, so a server that fell back to *Needs
authentication* could not be fixed from hooked. The workspace's MCP lens (key `4`, next to
Converse / Review) replaces it. It is built on the non-interactive subcommands
`claude mcp list|get|login|logout`.
It is the `mcp` hook of the Claude engine; pi's (`server/piMcp.js`) edits its mcp.json files, and
an engine without the hook has no lens (`mcp` capability).

- **It is a session lens, not a nav page.** MCP scopes are per directory, so the lens uses the open
  session's `project`. The project picker (and the `Browse…` button) of the old `/mcp` page no
  longer has a reason to exist. `SessionDetail` swaps the `id` prop without remounting, so
  `Mcp.svelte` refetches from an `$effect` that tracks `project`.
- **We parse the text output of `claude mcp list`** rather than reading config files. It is the
  only source that health-checks every server and also sees claude.ai connectors (they live on the
  account, not on disk). There is no JSON mode, so the format is the contract, pinned by
  `test/mcp.test.mjs` on verbatim captures (`test/fixtures/mcp/`). The scope is inferred from disk
  (`~/.claude.json` + `.mcp.json`): that is free, whereas `claude mcp get` would cost one
  health-checked spawn per server.
- **`claude mcp list` waits for its slowest server**, so one unreachable host costs the 30 s
  connect timeout. The lens paints the last result for that directory at once (`?cached=1`), then
  swaps in the live check; concurrent checks of one directory share a single spawn.
- **`claude mcp login` runs under a real PTY** (node-pty), not `spawn`. It prints the URL as OSC-8
  hyperlinks and, for a regular OAuth server, waits on stdin for the redirect URL to be pasted
  back. The PTY keeps that process alive between the two HTTP calls, so logins live in a registry
  pinned on `globalThis` (same reason as sessions and terminals).
- **`--no-browser` is always passed.** The browser has to open on the machine that is viewing the
  dashboard, not the one running it. The URL is shown as a link; when both machines are the same,
  the OAuth callback lands on localhost and the CLI finishes on its own.
- **A claude.ai connector leaves the flow right after printing the URL.** Approval then happens on
  the website, so "the process exited" does not mean "you are authenticated" there. That is what
  the `outOfBand` flag in the snapshot is for, along with the separate message on the page.
- `stripCliAnsi` is not `agent.js`'s `stripAnsi` (which only removes CSI sequences). Without
  removing OSC-8 too, the URL shows up twice on the line. The names must stay distinct:
  `server/index.js` re-exports with `export *`, and an ambiguous name silently disappears from the
  barrel.

## Grafana views

The Grafana views extension (`extensions/grafana`): `show_query`, View on a Grafana tool call or on
a ```promql / ```logql block, a live chart in a floating window. Its rules (hooked as its own OAuth
client of mcp-gateway, sliding refresh, results read from the transcript) are in its README.

## Workflows (`Workflow` tool): two sources, never both at once

The dock's "Workflows" card (see `server/workflows.js`) rebuilds what the CLI's `/workflows` shows.
The trap that shapes everything:

- **`<proj>/<session>/workflows/<runId>.json` is only written at the end** of the run (or when it
  is killed), in one go, never during. It holds `workflowProgress[]`, the TUI's exact model
  (labels, `phaseTitle`, states, tokens, tool calls, previews). When it exists, it is
  authoritative.
- **During the run**, the only files are `<session>/subagents/workflows/<runId>/journal.jsonl`
  (`{type:"started"|"result", key, agentId}`) and one `agent-<id>.jsonl` per started agent.
  Neither the `label`s nor the agent-to-phase mapping exist on disk while the run is going (the CLI
  keeps them in memory), so don't guess them. We show the phases declared in the script's `meta`,
  and tell agents apart by the first prompt line that is unique to them (the shared preamble is
  stripped).
- The TUI's token counter is the peak context of a single request
  (`input + cache_read + cache_creation`), not cumulative usage. Summing usages overestimates it by
  a factor of about 30.
- A run's paths are derived from the session transcript, never from the absolute paths recorded in
  `toolUseResult`. A data source is not a trust source, and a relocated tree stays readable.
- The launch (`toolUseResult.status === "async_launched"`) and the completion
  (`<task-notification>`, with the same three redundant carriers as `server/background.js`) both
  live in the main transcript.

## Hand edits in the Review lens (`server/fileEdit.js`, `src/lib/lineEdit.js`)

`POST /api/session/file-edit` is the only route of hooked that writes into a project: lines a
reviewer rewrote in a diff (web: the pencil in `DiffView`; desktop: Edit in the file header).

- **Only where the new side is the disk**: the Working tree and Worktree scopes. The Session scope
  replays the transcript and the Branch scope shows a commit; neither is editable.
- **Never write blind.** The request carries the lines it replaces (`expected`); `replaceLines`
  writes only while they are still there, follows them if the code above moved (as `reanchor`
  does for threads), and answers 409 otherwise. That check is also what keeps a truncated diff
  (`FILE_MAX`) from cutting the file's tail.
- The file must already exist inside one of the session's detected repos, resolved by realpath
  (`repoOf`), so a symlink cannot lead out. Keep it that way: hooked may listen on the LAN.

## Theme tokens (`src/app.css`, `docs/theming.md`)

- **No literal radius or spacing in a component.** Use `var(--radius-N)` / `var(--space-N)` (named
  after their px value), so `--roundness`, `--radius-max` and `--density` reach every element.
  `test/themeTokens.test.mjs` fails on a literal; a new value needs its token in app.css's shape
  and spacing block.
- The user's `theme.css` is linked after `<body>`'s content in `app.html`, so it also follows Vite's
  dev `<style>` tags, and reloads live through the `userTheme` SSE event.

## Pre-releases and updates (`.github/workflows/`, `server/updates.js`, `docs/updates.md`)

`ci.yml` tests every pull request (server on Node 24 and 26; desktop and Android tests and the
platform builds when their folders change). `prerelease.yml` builds every merge to `main` for every
platform and moves the `edge` pre-release onto it. Full contract in `docs/updates.md`.

- **The asset names and the manifest are a contract.** The service, the three apps and the install
  one-liner in the README read `manifest.json` and the file names. Renaming one breaks every installed
  app's updater, not just a download link.
- **Every build is also kept as an immutable `build-<N>` release** (the last 20), and `index.json` on
  `edge` lists them: that is what an app picks a build from (`releases` in `GET /api/updates`).
  Order matters in the publish job: the build release is created and filled first, then `index.json`
  names it, and the deletion of the builds past 20 runs last, so the index never points at a download
  that is not there. Never edit a `build-<N>` release by hand. Android cannot go back to a lower
  `versionCode` over an installed build (it takes an uninstall), which the app says; the service is
  never switched from an app (it would restart and cut every driven session).
- **The build number is the commit count** (`git rev-list --count HEAD`): Android `versionCode`, iOS
  `CFBundleVersion`, the manifest's `build`. It has to grow along `main`, which is why those two never
  get a hand-written number. A development build (Android `versionCode` below 100, iOS build `1`) is
  never offered an update.
- **Apps ask their service, never GitHub's API.** `GET /api/updates` relays the manifest (1 h cache,
  5 min back-off after a failure, forced refresh at most every 30 s) and compares it with the build
  the service itself runs, which is how an app warns that the service is behind. The service drops
  any asset that is not a download of its own repository's release, and the apps check the URL again.
  A service whose build it cannot tell (an image made without `HOOKED_BUILD_COMMIT`) answers
  `serverBehind: null`, which is no warning.
- **The service's own build is the stamp when it runs `node build`**, which can lag behind HEAD (a
  pull without a rebuild), and HEAD under Vite. Do not "simplify" this to `git rev-parse HEAD`.
- **The Android pre-release key is a repository secret** (`ANDROID_KEYSTORE_BASE64`,
  `ANDROID_KEYSTORE_PASSWORD`, alias `hooked`). Never commit it: Android only installs an update
  signed with the installed app's key, so a lost or changed key costs an uninstall on every device.
  Without the secrets the APK is signed with a throwaway key and the workflow warns.
- **macOS builds are signed ad hoc** (no paid Apple account): a browser download is quarantined and
  blocked, so the first install is the `curl` line of the README and updates come from the app, whose
  download carries no quarantine. A notarised build would need a Developer ID.
- `edge` is a pre-release, so it never takes `latest` from a future stable release; the tag is moved
  and the assets replaced in place, so the links never 404 during a publish. Publishing only runs on
  `main`.
- **The macOS builds can run on a maintainer's Mac** (`scripts/mac-runner`, `docs/self-hosted-runner.md`),
  in a Tart VM behind Softnet, and only from `prerelease.yml` (repository variable
  `HOOKED_MACOS_RUNNER`). **Never pass a self-hosted runner from `ci.yml`**: the repository is public,
  and a pull request's code would run on a maintainer's LAN. Registering a runner takes the admin role, or
  a registration token an admin hands over (`mac-runner register --token`).
- `actionlint` is the check for these workflows (`mise x actionlint@latest -- actionlint
  .github/workflows/*.yml`); a workflow cannot be run locally, and `workflow_dispatch` only exists
  once the file is on `main`.

## Svelte 5

- Reactivity trap: `if (term && x) …` short-circuits when `term` is null (it is created asynchronously), so the prop `x` is never read and therefore never tracked as a dependency. A change to `x` then does not re-run the effect. Read tracked dependencies before the guards.

## Tests

- `npm test` (Vitest) runs characterization tests on fixtures (`test/fixtures/…`, overridden through `HOOKED_DATA_DIR` / `HOOKED_PROJECTS_DIR`). It is the back end's regression safety net.
- Deriving state from the SDK stream is pure and tested without launching a session: `applyMessage(st, msg)` (`test/agentState.test.mjs`) and `refineWithAgent(state, alive, sdkState)` (`test/refineState.test.mjs`).
- For a real end-to-end driving test, call `launchSession` / `deliverReply` / `killSession` from `server/agent.js` with `HOOKED_DATA_DIR` pointing at a tmpdir and a throwaway project. It uses a real turn, so keep it out of `npm test`.
