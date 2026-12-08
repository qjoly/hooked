# Digest extension

A daily AI recap of the previous day's sessions: per session what was accomplished, what is pending,
its status (shipped, in review, blocked…), plus highlights, blockers and the open questions.

- **Deterministic first, model second.** Sessions, prompts, tools, PR and issue links and pending
  questions come from the transcripts; a utility call (`ctx.oneShot`: a traceless `claude -p`, or
  pi's headless mode) only writes the prose. A model failure leaves a usable `partial` digest.
  `digest.provider` picks the provider that runs it (empty: the utility provider, Settings →
  Providers). `digest.model` applies when that provider has it (Claude's aliases, a pi provider's
  `provider/id`), else the provider's default. The settings section lists the chosen provider's
  models and clears the model when the provider changes.
- **The scheduler only runs in the service** (`ctx.service`): a bare `npm run live` never runs
  the model. It backfills yesterday at start, then fires daily at `digest.hour`. Switching the
  extension off stops it; manual generation from the page works whatever `digest.auto` says.
- **Custom instructions** (`digest.instructions`, up to 4000 characters) are appended to the prompt
  after the built-in rules. They can change the language, focus or tone, never the JSON shape: the
  digest is parsed from it. Empty adds nothing, so the prompt stays byte for byte the same.
- **Settings stay in `settings.json`** (`digest: { auto, hour, provider, model, instructions }`), where the desktop and
  Android apps edit them natively. The web edits them in this extension's settings section (shown whatever
  the providers: the digest runs on pi too).
- **Data stays in `HOOKED_DIR/digests/<date>.json`**, as before the extension.
- **Our own runs are hidden.** Utility calls leave no session; runs from before that recorded one,
  and the generation prompt starts with `ctx.DIGEST_PROMPT_PREFIX`. The core keeps that constant
  (`server/config.js`) so the session list, Stats and auto-tags skip them even with the extension off.
- **The agent tool `get_digest` stays in the core** list of tools (its position is part of every
  session's prompt prefix). With the extension off it answers `extension_off`.
- **Tests stub the model** with `HOOKED_DIGEST_STUB` (a JSON string returned instead of calling it).
- API: `GET /api/digest[?date=]`, `POST /api/digest { date?, force? }` (`api.js`). The desktop and
  Android apps call them from their native Digest pages, which disappear when the extension is off.
- **Settings keys** (`digest`) are declared in this folder's `settings.json`, with their defaults and
  validation: hooked's settings carry them only while the extension is on. Switched off, they leave
  `GET /api/settings`, a write ignores them, and `settings.json` keeps their values for when it is
  switched on again.
- **Default tab.** `page.defaultNav` puts the page in the navigation of a fresh install (`navTabs`
  unset).
