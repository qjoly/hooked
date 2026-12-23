# Bento extension

hooked as the **interactive runner** of [Bento](https://github.com/bento-pm/bento) agents. Bento
keeps the issue, the agent and the history of its runs; hooked runs the session and a person drives
it. Off by default (Settings → Extensions → Bento). It needs a Bento with the runner presence route and answers
(bento-pm/bento#148).

- **Settings**: `bento.url`, the Bento server (Settings → Extensions → Bento). The agents are added
  on the page, each with its API key (Bento's Settings → Agents), a default machine and a project.
  Bento's `GET /api/v1/me` tells the key's name and workspace. Agents and keys live in
  `agents.json` in the extension's data dir (mode 0600), never in hooked's settings: a hub reads
  every machine's `GET /api/settings`.
- **Page** (`desktop.view`, `lib/view.js`): each agent's open sessions in Bento
  (`GET /api/v1/workspaces/{ws}/agent-sessions`), with their issues. *Start* on a pending one asks
  for the machine (those whose runner name and labels cover the session's `runs_on`; the default is
  the machine `runs_on` names, else the agent's) and the project, then claims that session
  (`claim` with `session`) under the machine's runner name and starts a hooked session: the issue
  as its prompt, in a worktree of the project on the branch `bento/<identifier>` (with the session's
  id appended when that branch exists). No project: hooked's default folder, no worktree. A
  running one has *Open*, its `external_url`.
- **Reports**, with the agent's key (`lib/protocol.js`, plain fetch after the reference runner of
  Bento's TypeScript SDK, `sdk/typescript/src/runner.ts`, which is not published):
  - `PATCH` `running` and `external_url` (`<origin>/session/<id>`, the origin the person used for
    *Start*: the hub's when started from a hub) at launch;
  - `turn:end` → one `turn` step (the agent's last words, the tool calls count) and the usage since
    the last report: tokens and cost from hooked's summary of the session (the cost is
    `server/pricing.js`'s), then `waiting` (with what for: a question, a plan, a permission, or a
    reply) or `running`. hooked's own `/compact` is no turn;
  - every 20 s (three calls a lease): `heartbeat`, or a `PATCH` when the session moved between
    working and waiting, or to another card; every 3 s while it waits, a `heartbeat`, so an answer
    from Bento arrives quickly;
  - the session gone → `finish`: `failed` when it ended on an error, else `succeeded`, with its last
    words, its branch and the last pull request it linked (`prLinks`, what the GitHub extension
    watches). `session:end` only notes how it ended: a hooked restart ends every session, then
    resumes them, so the next tick finishes the run only if its session is still gone.
- **The claim**: the claim gives a token (`claim`), kept with the run (`runs.json`, and in what a
  hub hands a machine) and sent as `?claim=` on every `heartbeat`, `steps`, `PATCH` and `finish`.
- **Answers from Bento.** `waiting` sends the card's options as `choices`, which a person picks
  from on the issue page: `Allow once` / `Allow always` / `Deny` for a permission, the options of a
  question (one question, single choice), `Approve` / `Keep planning` for a plan, `Open` / `Draft` /
  `Deny` for a pull request. A reply in hooked, or a question with several parts, sends none: any
  text. A call's answer carrying `answer` hands it to that card through hooked's own `/api/reply`
  or `/api/plan` (the path a click in hooked takes, with the internal token), then `PATCH`
  `running` takes it up. A card answered in hooked first (it is no longer open, or another took its
  place) drops the answer, and the `PATCH` of where the session is takes it up all the same.
- **Cancel** in Bento: the next answer says `canceled`, and the session is killed. Any other end
  in Bento (409: the lease ran out, or another claim took the session since) only stops the
  reporting, nothing more is sent for it: the session stays the person's.
- **Agent tools** (`tools.cjs`): `bento_issue` reads the session's issue, `bento_comment` writes on
  it as the agent. They post their launch key to `/api/bento/issue` and `/api/bento/comment`; the
  key of the run stays in hooked.
- **Presence**: every 45 s, each agent posts each machine online to `POST …/runners/presence`
  (`{ name, labels }`), which takes nothing but keeps the runner listed online (`GET …/runners`),
  so people launching in Bento see the machines.
- The loops start from `afterResume`. Every process holds the runs of the sessions it drives (a
  `npm run live` too); only the service finishes the runs whose session is gone, and announces the
  machines: a `npm run live` next to it shares `runs.json`, and must not end the service's runs.

## With the hub (multiple machines)

- The machines are this one and every machine of the hub (`ctx.listSessionSources()`), Eclipse Che
  workspaces included once they joined. Each is a runner in Bento: its name is the machine's id
  (this one: its host name, lowercased), its label `hooked`. A machine has the same name whether it
  claims alone or through the hub, so `runs_on: ["<machine>"]` in Bento sends a session there.
- **The hub claims, the machine reports.** `turn:end` and `session:end` fire only on the machine
  that runs the session, so the run belongs there: the hub claims for the machine, then posts the
  claimed session and the agent's key to `POST /n/<machine>/api/bento/run` (with its internal
  token, through the core's per-machine API). The machine's Bento extension launches the session
  and reports to Bento itself. Forwarding every event to the hub was the other option: it needs a
  channel from node to hub that the tunnel does not have (a node only posts responses there).
- Needs, on the hub: `multiMachineDrive`; on the machine: the Bento extension on, its own
  `multiMachineDrive`, `allow.launch` in its `hub.json` (the node extension counts `/api/bento/run`
  as a launch), and a route to the Bento server. The agent's key then lives on that machine too
  (its `runs.json`), for as long as the run.
- Not yet: starting a Bento session in a **fresh** Che workspace (the hub's Che controller launches
  with `/api/launch` once the workspace joined, without the run). A running workspace is a machine
  like any other.

## Data

`agents.json` (`[{ id, name, workspace, workspaceName, key, machine, project }]`) and `runs.json`
(`{ <hooked session>: { url, key, workspace, session, claim, issue, branch, externalUrl, state, reported } }`),
both 0600 in `~/.claude/hooked/extension-data/bento/`.
