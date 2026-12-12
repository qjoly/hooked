# Desk panel extension

Pushes the state of your agents to [hooked panel](https://github.com/qjoly/hooked-panel), an
Android app for a tablet on the desk. Off by default.

- **hooked dials the panel**, never the reverse: one WebSocket per address of `deskPanel.urls`
  (Settings → Extensions; `192.168.0.238`, port 4124 unless given), reconnecting with a backoff up
  to one minute. It sends `hello` (source `hooked-<host>`, kind `hooked`), then the retained state
  `sessions` and the event `session.waiting`.
- **`sessions`** is `{ value, label, items }`: the count of sessions waiting for you over the list.
  An item is `{ id, title, project, status, activity, needsYou, more }`; `more` is the sheet a tap
  opens on the panel: the question, plan or PR waiting, background jobs, todo progress, the last
  prompt and reply, model, cost, context and age. Shown: sessions not archived that
  are working, in the background or waiting for an answer; waiting, idle or ended ones only for 24 h
  after their last activity; at most 12, those waiting for you first and ended ones last
  (`lib/sessions.js`).
- **`session.waiting`** fires when a session starts waiting for you; the first list after a start
  is the baseline and fires nothing.
- **The list comes from `GET /api/sessions`** on this hooked, with the internal token, the same
  list the dashboard shows (other machines' sessions included). Polled every 5 s with its ETag, and
  only while a panel is connected; resent every minute even when unchanged.
- **Service only** (`ctx.service`): a dev server next to the service would push the same source
  twice.
- Read-only: nothing offers a tap yet, so the panel's `action` messages are ignored.
- `GET /api/desk-panel` → `{ source, panels: [{ address, url, status, error }] }`.
