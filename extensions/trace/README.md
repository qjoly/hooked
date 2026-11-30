# Trace extension

The Trace lens of a session (key `5`): its tool calls as a timed waterfall, turn by turn, the input
and result of a call on click, a filter by tool name.

- **A session lens** (`contributes.lens`): an extension tab of the session workspace, after the
  core's Converse, Review and MCP. Props: `{ id, session, version, active }`; it only refetches
  while visible (`active`) and when the transcript grows (`version`). Switched off, the tab goes
  and an open Trace falls back to Converse.
- **The data stays with the engines.** Each engine rebuilds the spans from its own store (`trace`,
  `toolDetail`: the transcript for Claude, `server/trace.js`; the session file for pi; the journal
  for an ACP agent). The extension only serves them (`/api/trace`) and draws them.
- The desktop and Android apps keep their native Trace lens (hidden when the extension is off) and
  still read `/api/session/trace`, a core forward to `/api/trace`.
