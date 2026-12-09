# Providers

hooked drives agents through **providers**. A provider is configuration: what the dashboard shows
and launches. Each provider names an **engine**, which is code: what spawns the agent, talks to it,
and reads its sessions back.

To add one (a model, an agent or a bridge), start with the guide:
[adding-a-provider.md](adding-a-provider.md). This page is the reference.

```mermaid
flowchart LR
  subgraph config["settings.json → providers"]
    C[claude]
    P[pi]
    M["mistral (custom)"]
    G["gemini (custom)"]
    X["my-agent (custom)"]
  end
  subgraph engines["engines (code)"]
    EC["claude — Agent SDK<br/>driver code in agent.js"]
    EP["pi — pi --mode rpc"]
    EA["acp — any Agent Client Protocol agent"]
    EX["external module<br/>~/.claude/hooked/providers/*.mjs"]
  end
  C --> EC
  P --> EP
  M --> EP
  G --> EA
  X --> EX
```

| Layer | Where | What it decides |
|---|---|---|
| Provider | `settings.json` → `providers` (Settings → Providers) | label, badge, colour, enabled mode, command, args, env, model filters, defaults, capability overrides, engine options |
| Engine | `server/engines/*.js`, or an external module | how to launch / prompt / interrupt / switch model, how to list sessions and rebuild a conversation, what it can do (capabilities) |
| Registry | `server/providers.js` | resolves providers, detects agents, attributes sessions, loads external engines, answers the UI |

The rest of hooked never tests a provider id: it asks the registry for the session's engine
(`engineForSession(s)`), the live driver (`driverFor(st)`) or a capability (`capabilitiesOf(id)`,
`can(id, cap)` on the client).

## Built-in providers and engines

| Provider | Engine | Notes |
|---|---|---|
| `claude` | `claude` | Claude Code through the Agent SDK. The reference implementation: every capability. |
| `pi` | `pi` | The pi coding agent in RPC mode, every model pi is signed in to (`pi --list-models`). hooked's pi package ([pi-package.md](pi-package.md)) brings permission, question and plan cards, modes and hooked's tools. |

| Engine | Sessions are read from | Live driver |
|---|---|---|
| `claude` | `~/.claude/projects/**.jsonl` | `server/agent.js` (Agent SDK, `claude*` functions exposed by `server/engines/claude.js`) |
| `pi` | `~/.pi/agent/sessions/` (or `<agentDir>/sessions`) | `server/piAgent.js` (RPC over stdio) |
| `acp` | a journal hooked keeps (`~/.claude/hooked/agent-sessions/<provider>/`) | `server/engines/acp.js` (JSON-RPC over stdio) |

## Configuring providers

Settings → Providers edits the same map as `settings.json`:

```json
{
  "defaultProvider": "claude",
  "providers": {
    "claude": "auto",
    "pi": { "enabled": "on", "label": "Pi (all models)" },
    "mistral": {
      "engine": "pi",
      "label": "Mistral",
      "short": "mi",
      "color": "#fa520f",
      "models": ["mistral/*"],
      "defaultModel": "mistral/devstral-medium-latest"
    },
    "gemini": {
      "engine": "acp",
      "label": "Gemini",
      "command": "gemini",
      "args": ["--experimental-acp"]
    }
  }
}
```

A bare string is the enabled mode, the historical shape: `"auto"` detects the agent on this
machine, `"on"` forces it active (for example when launchd froze a PATH that misses the binary),
and `"off"` hides it and refuses launches. Sessions of a provider switched off stay listed: the
setting hides it from the launch pickers, not from the history.

### Fields

| Field | Applies to | Meaning |
|---|---|---|
| `enabled` | all | `auto` / `on` / `off` (shown as **Hidden** in the settings). `off` takes the provider out of the launch pickers; its existing sessions stay listed and still resume (after a restart, Resume, fork) |
| `engine` | custom | engine id: `pi`, `acp`, or an external engine. Built-ins cannot change engine |
| `label`, `short`, `color`, `description` | all | how the provider shows: name, badge (≤ 4 chars), `#hex` colour, picker tooltip |
| `command`, `args` | pi, acp, external | binary and extra arguments (pi: defaults to the resolved `pi`; acp: required) |
| `env` | pi, acp, external | variables for the agent's process. `""` removes one, for example `"ANTHROPIC_API_KEY": ""` |
| `models` | pi, acp | glob patterns (`mistral/*`, `*devstral*`). Filter the model picker, scope pi's `--models`, and attribute sessions (below) |
| `hiddenModels` | all | ids hidden from this provider's pickers, on top of its engine's shared list (`hiddenModels` for Claude, `hiddenPiModels` for pi) |
| `defaultModel`, `defaultEffort` | pi, acp | used when a launch names none |
| `modelProvider` | pi | qualifies a bare model id (`devstral` → `mistral/devstral`) |
| `hookedPackage` | pi | `false` to launch pi without hooked's package ([pi-package.md](pi-package.md)): no cards, tools auto-approved, `auto` mode only |
| `titleModel` | pi | model that names new sessions (`""` turns naming off; default: a small model of the catalogue) |
| `agentDir` | pi | a separate pi profile (`PI_CODING_AGENT_DIR`): its own auth, models and sessions |
| `prices` | acp | USD per million tokens by model glob (`{"mistral-*": {"in": 1.5, "out": 7.5}}`), for an agent that reports no cost. Without it, such tokens stay unpriced. The Mistral Vibe template carries hooked's former Mistral estimate |
| `modes` | acp | hooked permission mode → agent mode id (`{"plan": "architect"}`). Without it, modes are matched by name |
| `injectHookedMcp` | acp | `false` to not hand hooked's MCP server to the agent (default `true`) |
| `skillDirs` | acp | skill folders the agent reads (`~/…` or absolute: user; relative: in each project), listed by the Skills page |
| `capabilities` | all | overrides of the engine's capabilities (`{"plan": false}`), see below |
| `options` | external | free-form JSON passed to the engine (≤ 16 KB) |

The server sanitises every field. A custom entry without a valid engine is dropped.

### Utility calls

The digest, auto-tags, follow-up suggestions and worktree branch names each send one prompt and
read one answer, leaving no session behind (`server/oneShot.js`, `ctx.oneShot` for extensions). They
run on the caller's `provider` when it names one (the digest's `digest.provider`), else on
`utilityProvider` (Settings → Providers → Utility model) when set, else on the first provider
not switched off whose engine has a `oneShot` hook, in settings order: Claude Code (a traceless
`claude -p`, Haiku for `'small'`) when installed, else pi (`pi -p --no-session`, the provider's
`titleModel` for `'small'`, else the model asked for when the catalogue has it, else the provider's
`defaultModel`). ACP agents have none: a call would open and bill a whole agent session.

### Several providers on one engine

pi is multi-provider by nature, so several hooked providers can share the `pi` engine, each
narrowed by `models`. A pi session is **attributed** to the first provider whose patterns match its
model (`provider/id`, as pi records it). A provider without patterns is the catch-all. In the example
above, sessions on `mistral/*` models show under **Mistral** and every other pi session under **Pi**.
Attribution follows the session's latest model.

`agentDir` gives a provider its own pi profile, so its sessions live in a separate folder and need no
attribution.

## Capabilities

Each engine declares what it supports, and a provider can override any key. The UI shows a
control only when the capability is on.

| Key | Meaning |
|---|---|
| `permissions`, `questions`, `plan` | tool permission cards, agent questions, plan approval |
| `modes`, `autoApprove` | permission mode chips, the per-session auto-approve switch |
| `models`, `effort` | model and effort pickers, live switch |
| `resume`, `fork`, `forkAtMessage` | resume a finished session, fork it, fork from a message |
| `worktree`, `ephemeral`, `images` | launch in a new worktree, self-archiving sessions, pasted images |
| `todos`, `subagents`, `backgroundJobs`, `workflows`, `screenshots`, `subSessions` | dock cards |
| `trace`, `search`, `trash` | Trace lens, full-text search, trash |
| `rateLimits`, `promptCache` | account gauges, the prompt-cache clock |
| `commands`, `skills`, `mcp`, `mcpLogin` | « / » palette, Skills page, MCP lens, OAuth login from it |
| `memory`, `plugins`, `remoteControl`, `account` | Claude-only spaces |
| `accounts` | a sign-in section in Accounts, through the engine's `accounts` hook (pi, ACP) |
| `profiles` | connection profiles: launch on, and move to, another account or server (Claude) |
| `artifacts` | the transcript records claude.ai artifacts as Claude Code does (the Artifacts extension reads it) |

## ACP agents

The `acp` engine drives any agent that speaks the
[Agent Client Protocol](https://agentclientprotocol.com) over stdio. Adding one is configuration
only:

| Agent | `command` / `args` (check your installed version) |
|---|---|
| Gemini CLI | `gemini` / `["--experimental-acp"]` |
| Codex | `npx` / `["-y", "@zed-industries/codex-acp"]` |
| OpenCode | `opencode` / `["acp"]` |
| Goose | `goose` / `["acp"]` |
| Mistral Vibe | `vibe-acp` (in the container image; sign in from Accounts) |

What hooked uses from the protocol:

- `initialize` (the client advertises no `fs` / `terminal` capability: agents use their own tools;
  it does advertise form `elicitation`, without which Vibe disables its ask-the-user tool);
- `session/new` and `session/load` (resume, when the agent advertises `loadSession`);
- `session/prompt` and the `session/cancel` notification. Composer attachments become content
  blocks: pasted images (hooked's images folder) are `image` blocks when the agent advertises
  `promptCapabilities.image`, uploaded files `resource_link` blocks (`file://` URI, name, type,
  size). Only files from those two folders are read; the journal keeps the message as typed;
- `session/set_mode`, `session/set_model` and `session/set_config_option` (model, thought level,
  mode). A model or effort is matched against the values the agent advertises (by value, then by
  name, case-insensitive); one it does not offer is an error, at launch a line in the conversation.
  Mistral Vibe saves a model switch as its own default (`active_model` in `~/.vibe/config.toml`);
- `session/fork` (`sessionCapabilities.fork`), on the source's live process or on one that loads
  it; the fork is closed there and resumed in its own process, its journal starting as a copy;
- `session/list` (`sessionCapabilities.list`), refreshed in the background every 10 min: sessions
  hooked has no journal for are listed as stubs, and the first resume journals the agent's replay;
- `session/delete` (or Vibe's `_session/delete`, else `session/close`) for the throwaway session
  that learns the launch options. hooked's trash never deletes in the agent: a restored session
  must stay resumable;
- `session/update` notifications: message and thought chunks, tool calls and their updates (diffs
  become inline diffs), `plan` (becomes the Tasks card), available commands (the « / » palette),
  session title, usage (`usage_update` and the prompt result's `usage` are session totals: the
  journal keeps them as `usage_total` snapshots, never adds them up);
- `session/request_permission`, which becomes the same 3-option card as Claude's
  (Allow once / Allow always / Deny map to `allow_once` / `allow_always` / `reject_once`);
- `elicitation/create`, which becomes a question card (every field gets an answer: agents reject
  an empty one);
- sign-in, from Accounts (`server/acpAccounts.js`), each action on its own agent process:
  `authenticate` with the agent's `authMethods` (Vibe's `browser-auth-delegated`, offered when
  `initialize` sets it in `clientCapabilities._meta`, hands back a link; its `complete` is retried
  while Mistral rate-limits Vibe's polling), `logout` when advertised, and Vibe's `_auth/status` /
  `_auth/signOut` extensions. A `session/new` refused with -32000 (authentication required) asks
  the user to sign in from Accounts;
- extension notifications (`_…`) that carry a sentence (`message` / `detail` / `text`), such as
  Vibe's `_session/retrying`, show as the session's activity until the next update;
- a turn that fails on a temporary model API error (5xx, 429, a dropped connection) is sent again
  by hooked after 5 s, 20 s, then 60 s, at most 3 times in a row (`server/engines/turnErrors.js`).
  The retry prompt asks the agent to continue and gets no "You" bubble. A message from the user
  or an interrupt cancels a pending retry. `HOOKED_ACP_RETRY=0` turns it off. The error itself
  shows as one plain line: an HTML body (a CDN error page) is cut down to its `<title>`.

Capabilities follow what `initialize` last advertised (cached with the options): `resume` ←
`loadSession`, `images` ← `promptCapabilities.image`, `fork` ← `sessionCapabilities.fork`
(`forkAtMessage` stays off: ACP's fork has no message to cut at). A provider's `capabilities` win.

Tool calls are journaled under the agent's own tool name (`_meta.tool_name`), else their ACP kind,
with `_meta` and a small structured `rawOutput`. The user records keep the agent's `messageId`.
Sub-agents and background processes come from Mistral Vibe's tool-call `_meta` (`effect_kind`
`subagent` / `process`), read in `server/engines/acpVibe.js`; other agents report none.
Auto-compact sends `/compact` only to an agent that advertised that command. Without a `modes`
mapping, hooked's `auto` prefers a "smart" mode over plain auto-approval.

ACP agents keep their history in their own format, so hooked **journals** what it sees on the wire
(`server/engines/journal.js`). That journal gives the provider its session list, conversation view,
Trace lens, todos, search, trash, screenshots and the Review lens (from the diffs the agent reports
on its tool calls). The MCP servers hooked adds to a session — the common ones of `mcp-common.json`
and the profile's own, resolved at launch — are handed to every ACP session too, in `mcpServers`
of `session/new` / `session/load`, so an ACP agent (Vibe…) gets the same tools as a Claude or pi
session. hooked's own MCP server is added on top (`HOOKED_LAUNCH_KEY`), so `start_session`,
`show_panel`, `archive_this_session`… work from these agents too.

The model, effort and mode pickers of an ACP provider are learnt from the agent (cached next to its
journals, effort levels per model as the agent reports them after a switch). With nothing cached
yet, hooked opens a throwaway session in a temporary folder in the background, reads them, and
removes it; until then only `defaultModel` shows.

## External engines

An engine module is a JS file (or a folder with an `index.js` / `index.mjs`) in
`~/.claude/hooked/providers/`, or in `HOOKED_PROVIDERS_DIR`. hooked loads the folder at boot,
before resuming driven sessions. Settings → Providers → *Reload engine modules* reloads it without
a restart. A module exports its engine as `default`, as `engine`, or as `createEngine(api)`:

```js
// ~/.claude/hooked/providers/echo.mjs — an engine that echoes every prompt.
export function createEngine(api) {
  const { journal } = api; // the journal store, the ACP client, config helpers
  return {
    id: 'echo',
    label: 'Echo',
    capabilities: { trace: true, search: true, trash: true },
    detect: () => true,                     // is the agent installed? (provider in argument)
    available: () => null,                  // null, or why a launch must be refused
    storeKey: (provider) => 'journal:' + provider.id,
    scan: (provider) => journal.scanJournal([provider.id]),
    conversation: (s) => journal.journalConversation(s.file),
    trace: (s) => journal.journalTrace(s.file),
    setArchived: (s, archived) => journal.journalSetArchived(s.file, archived),
    listTrashed: (provider) => journal.journalListTrashed([provider.id]),
    restore: (provider, id) => journal.journalRestore(provider.id, id),
    driver: {
      start(st, opts, ctx) {
        st.id = opts.resumeId || 'echo-' + Date.now().toString(36);
        st.journal = journal.openJournal(st.provider, st.id, { engine: 'echo', cwd: st.cwd });
        st.sawMsg = true;
        ctx.setLive(st.id, st);
        ctx.done(st);
        if (opts.prompt) this.prompt(st, opts.prompt);
      },
      prompt(st, text) {
        st.journal.user(text);
        st.journal.text('echo: ' + text);
        st.journal.turnEnd('end_turn');
        return Promise.resolve();
      },
      cancel: () => Promise.resolve(),
      kill(st) { st.ended = true; },
    },
  };
}
```

and a provider that uses it: `"providers": { "parrot": { "engine": "echo", "label": "Parrot" } }`.
The test fixture `test/fixtures/providers/echo-engine.mjs` is this engine, driven end to end in
`test/providerRegistry.test.mjs`.

### Engine interface

Only `id` is required. Everything else is optional, and a missing method degrades the matching
feature (an empty list, a hidden control).

| Member | Purpose |
|---|---|
| `id`, `label` | engine id (built-in ids `claude`, `pi`, `acp` are reserved), display name |
| `capabilities` | defaults, see [Capabilities](#capabilities) |
| `mcpKind`, `skillsKind` | historical flavour names (`'claude'`, `'pi'`, or none), kept for the desktop app |
| `settingsDefaults` | its launches take hooked's Settings → New session defaults |
| `hiddenModelsSetting` | settings key of the hide list its providers share (Settings → Visible models) |
| `detect(provider)` | is the agent installed (for `enabled: "auto"`), memoised 30 s |
| `available(provider)` | `null`, or the reason a launch is refused |
| `validateModel(m, { profile })`, `validateEffort(e, { profile })` | `null`, or an error message (`profile`: the session's connection profile) |
| `storeKey(provider)` | providers sharing a key are scanned once and attributed by model |
| `scan(provider)` | session summaries (shape of `blankSummary` in `server/transcript.js`) |
| `find(provider, id)` | optional: the summary `scan` would list for `id`, or null, without scanning the whole store (`findSessionAny`, the lookup of every `/api/session/*` route). It must be exact and never cache what a change in the store would invalidate; without it, or when it throws, the store is scanned |
| `modelRef(s)` | the `provider/id` a session is attributed by |
| `conversation(s)`, `messageText(s, uuid, agentId)` | messages in the dashboard shape; the full text of one (of a sub-agent's when `agentId` is given) |
| `trace(s)`, `toolDetail(s, id)` | Trace lens |
| `toolCall(s, id, agentId)` | one call in full, `{ name, input, result }` (Grafana's result view) |
| `todos(s)`, `subagents(s)`, `subSessions(s)`, `screenshots(s)`, `backgroundJobs(s)`, `workflows(s)` | dock cards |
| `subagentDetail(s, agentId)` | a sub-agent's own run, `{ agent, messages, changes }` (with the `subagents` capability) |
| `context(s)` | `{ pct, size, contextWindow }` for the CTX gauge |
| `toolPaths(s, agentId)` | files the dashboard may serve for the session (or one of its sub-agents): allowlist of `/api/user-file`, and of `/api/screenshot` after `screenshots(s)` |
| `fileOps(s)`, `fileOpsSig(s)` | Review lens: a `Map` path → `{ file, name, tool, ops, count, lastTs }`, ops `{ kind: 'edit', old, new, all, ts }` / `{ kind: 'write', content, old?, ts }`; the signature (default: the session file's mtime and size) keys the memo |
| `setArchived(s, archived)` | trash: takes a listed session out of the store; may return its new path |
| `listTrashed(provider)`, `restore(provider, id)` | the trash list (summaries with `trashedAt`) and restore (`{ from, to }`, null when not there), called once per store |
| `resumeCommand(s, provider)` | shell command to resume by hand, or null; the session detail sends it as `resumeCommand` (with the `cd`) |
| `skillRoots(provider, cwds)` | skill folders `[{ root, source: 'user' \| 'project' \| 'plugin', project?, plugin?, enabled? }]` (Skills page, `ctx.skillRoots`) |
| `mcp` | the MCP lens, below |
| `options(provider)` | `{ models, activeModel, defaultEffort?, defaultMode?, thinkingLevels, modes, modelGroups? }` for every picker (a model: `{ name, alias, label, thinking, hideable? }`) |
| `slashCommands(provider, cwd, live)` | « / » commands; `live` is what a driven session declared (`{ commands, cwd }`) or null |
| `accounts` | sign-in hook for Accounts and `/api/provider-accounts`, below |
| `oneShot(provider, prompt, { model, timeout, json, purpose })` | one traceless prompt for hooked's utility calls (below): `{ ok, text, error }`, or `{ unavailable }` to hand over to the next provider. `model`: `'small'`, an id it may take, or none |
| `driver` | the live driver, below. Without one, the provider cannot launch |

`driver` requires `start`, `prompt`, `cancel` and `kill`. It can add:

| Member | Purpose |
|---|---|
| `ready(st)` | whether the session takes controls yet (default: once `st.sawMsg`) |
| `prompt(st, text, { parts })` | `parts`: the messages of a multi-part reply, for a driver that keeps them apart |
| `cancel(st)` | may resolve to a receipt, returned by `/api/interrupt` |
| `kill(st)` | resolves once the agent's process is gone (a restart waits for it, 5 s at most) |
| `reportsEnd` | `true` when the driver emits `session:end` itself |
| `setMode(st, mode)`, `setConfig(st, { model, effort, force })` | live switches; `setConfig` may resolve to `{ held }` to ask the user to confirm (`force`) |
| `fork(id, opts, ctx)` | writes a branch, resolves to `{ sessionId, cwd, launch?, discard? }`: hooked resumes it with `launch`'s extra options and calls `discard()` if that fails; `ctx.liveSession(id)` is the source's live entry, if any |
| `sideFork(st, opts)`, `canSideFork(st)` | one prompt on a throwaway fork (`{ text, costUsd, turns, isError }`) |
| `compact(st)` | a promise for the end of the compaction, or null when it cannot |
| `answerQuestion(st, ask, { selections, answers })` | a question card's answer |
| `liveCommands(st)`, `toolCatalog(st)` | the « / » commands the session declared; the tools it sends (`{ available, builtin, mcp, totals }`) |
| `setAutoApprove(st, on)` | the agent decides on its side too |

`start(st, opts, ctx)` gets `opts` = `{ prompt, model, effort, permissionMode, resumeId, env, mcp,
instructions, plugins }`: `mcp` the servers of `mcp-common.json` / the profile, `instructions`
Settings → System prompt, `plugins` the extensions' Claude Code plugins (pi loads their `skills/`).
ACP has no field for `instructions` or `plugins`: an ACP agent does not get them.

The composer's bash mode needs two more methods. Without them, a `!cmd` goes to the model as text:

- `bash(st, command)` runs `!cmd` and keeps its output in the session context without starting a
  turn. It resolves to `{ code, output, truncated }`. The Run button on a proposed command does not
  use it: hooked runs that command itself and sends the output through `prompt`.
- `recordCommand(st, text)` keeps the `pty` fence of a `!!cmd` terminal that hooked opened. Without
  it, hooked refuses `!!cmd`.

`mcp` (with the `mcp` capability) drives the MCP lens and `/api/mcp`. Only `descriptor` and `list`
are needed; an action without its method answers 400:

| Member | Purpose |
|---|---|
| `descriptor(provider)` | what the lens shows: `{ editable, scopes: [{ id, label, path }], legacyMigrate: { from, to, note } \| null, loginOpensBrowser, hint }` (`providerList[].mcp`) |
| `list(provider, cwd, { cached, check, profile })` | `{ servers, diagnostics, cwd }`; `cached`: the last result at once, `check`: the health check |
| `get(provider, cwd, name, { profile })` | one server, with `rows` (`[[label, value]]`) for the lens |
| `save`, `remove`, `migrate` | config edits of an `editable` engine (`{ cwd, scope, name, config }`) |
| `login`, `logout` | OAuth from the lens; `login` resolves to a login snapshot of `server/mcp.js` |

`accounts` (with the `accounts` capability) gives the provider a section in Accounts. Every member is
optional except `list`:

| Member | Purpose |
|---|---|
| `scope(provider)` | providers with the same scope share their logins and show once (pi: its agent dir) |
| `list(provider, { fresh })` | `{ available, note?, accounts: [{ id, label, status, detail?, login, apiKey, logout }], addable?, hint? }`, `status` = `ready` / `not_ready` / `invalid` / `unknown` |
| `login(provider, { account, apiKey })` | starts a sign-in, resolves to a snapshot `{ id, account, url?, expiresAt?, needsKey, needsPaste, done, ok, output }` |
| `loginState(id)`, `answer(id, text)`, `cancel(id)` | the snapshot (null for an unknown id), after a typed code or key, after cancelling |
| `logout(provider, account)` | `{ ok, message }` |
| `shutdown()` | cancels pending sign-ins when hooked stops, returns how many |

`st` is hooked's registry entry for the session. It is shared with the Claude path, so the dashboard
reads the same fields whatever the engine:

| Field | Set by | Meaning |
|---|---|---|
| `provider`, `providerConfig`, `cwd` | hooked | resolved provider config: read your options from it |
| `id` | driver | session id (`ctx.setLive(id, st)` once known) |
| `busy`, `sdkState` (`running` / `idle` / `requires_action`), `activity` | driver | live state |
| `stream` (`{ text, thinking, tool }`), `lastProse` | driver | live preview (`ctx.emit(st)` pushes it) |
| `pendingAsk` (`{ kind: 'permission' \| 'question' \| 'plan', id, toolName, questions?, resolve }`) | driver | a card waiting for the user; `resolve({ behavior: 'allow' \| 'deny', allowAlways?, selections?, answers?, freeTextAnswer?, action?, feedback?, message? })` (Claude turns it into the SDK's result, `sdkPermissionResult`) |
| `autoApprove`, `permissionMode`, `model`, `effort` | both | session controls |
| `onTurnEnd` | hooked | call it when a turn ends (ephemeral sessions archive themselves then) |

`ctx` (third argument of `start`) carries `setLive(id, st)`, `persistLaunch(id, model, effort)`,
`done(st)` (the launch succeeded), `failStartup()` (with `st.error` set), `emit(st, now)` and
`hookedMcp()` (hooked's MCP server as `{ command, args, env }`).

`api` (argument of `createEngine`) carries `journal` (the store of `server/engines/journal.js`),
`AcpClient` (to build on ACP), `providerEnv(base, provider)`, `modelMatches(patterns, ref)` and `log`.

## API

| Endpoint | |
|---|---|
| `GET /api/providers` | providers (descriptors, capabilities), engines, external module status |
| `POST /api/providers` `{ action: 'reload' }` | reload external engine modules |
| `GET /api/provider-options?provider=<id>` | launch options of one provider |
| `GET` / `POST /api/provider-accounts?provider=<id>` | sign-in through the engine's `accounts` hook (`login`, `login-status`, `login-input`, `login-cancel`, `logout`); `scripts/provider-login.mjs <provider>` drives it from a shell |
| `GET /api/sessions` | adds `providerList` (with `isDefault`, `legacy`: the provider of records naming none, `mcp`, `hiddenModelsSetting`), and `providers` (`{ id: enabled }`) |
| `GET` / `POST /api/mcp?provider=<id>` | MCP lens through the engine's `mcp` hook; no `provider` = Claude Code, `provider=pi` for any pi-based provider (the apps) |
| `POST /api/launch` | `provider` is any provider id (default: `defaultProvider` when usable, else Claude when enabled, else the first enabled provider that can drive) |
| MCP `list_providers`, `start_session { provider }` | the same from an agent |

`/api/pi-options` stays as an alias of `/api/provider-options?provider=pi` for older clients, and
`/api/pi-accounts` keeps pi's profile-shaped sign-in API for the apps.
