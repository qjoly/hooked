# Side quests extension

`suggest_session`: a session that notices something odd off its task (a bug, a misconfiguration, a
flaky test…) offers it as a new session instead of fixing it on the side or dropping it. The user
starts it in one click.

- **Off by default.** A new tool changes the prompt prefix of every session launched afterwards, so
  it is opt-in (Settings → Extensions). Running sessions get it on their next restart.
- **The transcript is the store.** The tool only validates its input; the suggestion is the tool
  call itself. The core reads it back from the conversation (`toolSideQuest` in `server/util.js`,
  `part.quest`, all three engines). The web shows the open ones above the composer, like the
  follow-up card (`SideQuests.svelte`); the desktop app draws the same row natively
  (`desktop/src/view/session.rs`).
- **Started / dismissed** live in `session-meta.json` (`sideQuests: { <tool call id>: 'dismissed' |
  'started:<session id>' }`, set with `POST /api/session-meta { id, sideQuest: { key, state } }`),
  returned in the session detail: web and desktop share them.
- **Short title, full brief.** `title` (120 characters max) is the button label; `prompt` is the whole first
  message, written as if the session started it itself: the new session has none of its context.
- **Start** launches a session in the quest's `cwd` (default: the caller's), in the caller's group
  (`groupWith`), with the prompt as its first message, then opens it.
- Only the suggestions in the loaded part of the conversation are offered.
