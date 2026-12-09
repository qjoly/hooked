# Skills extension

The Skills page: every `SKILL.md` the agents can load, with its source (user, project, plugin) and provider,
its body and the files bundled with it. Read straight from disk; the skills built into the Claude
Code binary (`/simplify`, `/loop`…) are not listed.

- **Roots.** Each engine names the folders it reads (`skillRoots` hook, through `ctx.skillRoots`).
  Claude: `~/.claude/skills`, `<project>/.claude/skills`, and the `skills/` of installed plugins
  (named `<plugin>:<skill>`). pi: `<project>/.pi/skills`, `<project>/.agents/skills`,
  `<pi agent dir>/skills`, `~/.agents/skills`. ACP: the provider's `skillDirs`, if any.
  `?provider=all` lists every enabled provider, a folder once.
- **Project skills** come from the projects the client names (`?cwd=`, repeatable): the desktop
  app sends those of the sessions it lists.
- **Only listed ids resolve**: `?id=` never reads an arbitrary path.
- `statSync` follows symlinks: skills installed by other tools are often linked in.
- The composer's slash-command suggestions do not depend on this extension (`server/commands.js`
  reads the same folders on its own).
- API: `GET /api/skills` (`api.js`). The desktop and Android apps call it from their native Skills
  pages, which disappear when the extension is off.
