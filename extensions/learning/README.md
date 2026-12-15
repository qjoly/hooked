# Learning extension

Driven Claude sessions review themselves and keep what they learned as skills, in a library of
hooked's own. Modelled on Hermes Agent's background review. Off by default (`"default": false`),
switched in Settings → Extensions. It used to hide behind the `learning` feature flag: a flag left
on carries over to the extension's switch (`learningFromFlag` in `server/settings.js`). Its page
(`page.key: learning`) is a declarative view (`server/view.js`, `GET /api/learning/view`): live
sessions with their counters and a Review now button, the skills (open, lock, archive, restore,
delete), each skill's SKILL.md and history (revert), and the review log. A review started from the
page runs in the background; the page refreshes every 10 s.

- **Claude and pi sessions.** Any driven session whose engine has a side fork takes part: Claude
  (Agent SDK) and pi (claude-bridge, Mistral...). ACP sessions do not.
- **The library is a local plugin** (`~/.claude/hooked/learned`, `HOOKED_LEARNED_DIR`), passed to the
  SDK through the lifecycle's `plugins(ctx)`. Only hooked's sessions load
  it, as `hooked-learned:<name>`. A pi session loads its `skills/` folder with `--skill`. `~/.claude/skills`, installed plugins and project skills are never
  written. Applies to sessions launched or resumed while the extension is on.
- **When**: every `TURN_INTERVAL` turns or `TOOL_INTERVAL` tool-calling steps of a session
  (`lib/learning.js`), counted in memory from the `turn:end` event. Not after hooked's `/compact`, an error, an ephemeral
  session, or while a question is pending. `POST /api/learning { op: 'review' }` runs one now, with
  an optional focus.
- **How**: `ctx.sideFork()` resumes the session as a non-persisted fork with the same
  options, so the review reads the cached prefix. It is one turn: the existing skills' text is in the
  prompt (up to `MAX_INLINE_SKILLS`) and every tool is refused by a `PreToolUse` hook, never removed
  (that would change the prefix). Each extra turn would re-read the whole conversation: on a long
  session a review used to cost about $11 in API terms, mostly from the reads of its tool turns.
  `hook.cjs` ignores the fork (`HOOKED_SIDE_FORK`). Each review records its cost and turns.
  On pi, the fork is `pi --fork` into a temporary session folder with the parent's command line,
  and `pi-package/side-fork.js` refuses the tools (`piSideFork`).
- **Counters are in memory.** A hooked restart sets them back to zero.
- **The fork does not write.** It answers with a JSON list of `create` / `update` actions; hooked
  validates them (name, sizes, locks, at most 3) and writes `SKILL.md`.
- **Every write is in `ledger.jsonl`** with the content it replaced: Revert puts it back (reverting a
  create archives the skill). Archived skills move to `.archive/`, out of the plugin. Locked skills
  (`state.json`) are never touched by a review. Reviews are logged in `reviews.jsonl` (last 200).
- Not done yet: a curator (stale and unused skills), ACP sessions.
- API: `GET /api/learning` (`?name=` for one skill), `POST /api/learning`
  `{ op: 'review' | 'archive' | 'restore' | 'delete' | 'lock' | 'unlock' | 'revert' }`.
