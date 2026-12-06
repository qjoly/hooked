# Memory extension

The Memory page: what Claude Code remembers about each project, read from
`~/.claude/projects/<slug>/memory/*.md` (one fact per file, plus the `MEMORY.md` index), grouped by
project, filtered by type and searchable.

- **Read-only.** The page never writes a memory; Claude Code owns those files.
- **Claude account only** (`"requiresCapability": "account"`): the tab and the palette entry are hidden when
  no provider uses the Claude account (a pi-only install has no such memory).
- **The project of a slug** comes from the `cwd` of one of its transcripts: a slug cannot be turned
  back into a path (a `-` in a folder name looks like a separator).
- API: `GET /api/memory` → `{ projects, total, byType }` (`api.js`). The desktop and Android apps
  call it from their native Memory pages, which disappear when the extension is off.
- **Default tab.** `page.defaultNav` puts the page in the navigation of a fresh install (`navTabs`
  unset).
