# Hub extension (Machines)

A hooked instance becomes a **hub** that aggregates the sessions of other hooked instances
(**nodes**, the `node` extension on their side). Nodes reach the hub through an outbound tunnel (SSE
down, POST up), the default and recommended mode, or, optionally, the hub calls them directly over
HTTPS (**direct mode**, below). It also runs the Eclipse Che controller (`CHE.md`).

- **An extension, off by default** (`extension.json`: `default: false`): Settings → Extensions →
  Machines. Off, its page is gone, its API answers 404 `extension_off`, it registers no machine and
  no tool. A hooked whose settings still have the old `multiMachine` flag gets it switched on until
  its own switch is set (`server/settings.js: multiMachineFromFlag`).
- **What the core keeps** (docs/extensions.md, "What stays in the core"): authentication
  (`server/auth.js`), the session sources (`server/sessionSources.js`), the routing of a request
  naming another machine's session (`server/remoteRoute.js`, src/hooks.server.js) and the
  per-machine API `/n/<node>/api/…` (`server/machineProxy.js`). The extension reaches them through
  `ctx` only (`server/core.js` here holds it): `registerSessionSource`, `registerTokenVerifier`,
  `principalOf` / `isOwner` (the caller the guard authenticated), the relay policy.
- **Session sources**: each connected node registers one (`ctx.registerSessionSource(nodeId,
  { label, list, status, request })`). `GET /api/sessions` appends their sessions, stamped `node` /
  `nodeLabel`; `ownerOf(sessionId)` keeps the last known node of a session while it is offline, so a
  request fails as "machine unreachable", not "session not found". `notifySourceTick(nodeId)` makes
  the open dashboards refetch. `stop()` unregisters every source.
- **Remote driving** (`multiMachineDrive`, a core feature flag): the cross route, the cross-node
  grant and the journal answer 404 while it is off.
- API (`api.js`, a route map; `'tunnel/*'` and `'cross/*'` are prefix routes): `GET /api/hub/nodes` →
  `{ nodes: [{ id, label, mode, status, lastSeen, version, owner? }] }` (plus `crossNode` per node
  while `multiMachineDrive` is on), the enrolment routes below, the tunnel routes further down, the
  agent-tool routes (last section), and `che/workspaces`, `che/config` (`CHE.md`).
- Data stays where `hub-join` and earlier versions put it, in hooked's data dir: `nodes.json`,
  `che.json`, `che-workspaces.json`.

## Enrolment (`server/enroll.js`)

The normal way to add a machine: the owner creates a one-time code on the Machines page ("Add a
machine"), and runs the command it shows on the new machine (`mise run hub-join <hubUrl> --code
<CODE> --name <id>`, node side). The node exchanges the code for its `hkn_…` token and writes its
`hub.json`. Writing `nodes.json` / `hub.json` by hand (below) remains the alternative.

| Route | Who | Body / query | Answer |
|---|---|---|---|
| `POST /api/hub/enroll-codes` | owner | `{ label? }` | `{ ok, id, code, label, expiresAt, hubUrl }`, the clear code **once**; 429 past 20 pending codes |
| `GET /api/hub/enroll-codes` | owner | | `{ ok, codes: [{ id, label, expiresAt }] }`, never the code |
| `DELETE /api/hub/enroll-codes?id=` | owner | | `{ ok }`; 400 no id, 404 unknown |
| `POST /api/hub/enroll` | **public** | `{ code, nodeId, label? }`, direct mode adds `mode: 'direct', url, hubToken` | `{ ok, nodeId, token }` (+ `mode: 'direct'`), the clear token once |
| `POST /api/hub/tunnel/leave` | node | bearer node token + `X-Hooked-Node` | `{ ok, nodeId }`: the node revoked itself; 401 / 400 / 403 like the tunnel |
| `DELETE /api/hub/nodes?id=` | owner | | `{ ok }`: revoked (channel closed, token dead, its sessions leave the list); 400 / 404 |

- **Owner** = `canManageCredentials` (`server/auth.js`), like device tokens: the signed-in user, or
  with auth `off` a loopback caller. Anyone else gets 403.
- **Codes:** `XXXX-XXXX` over `A-Z2-9` without `0 O 1 I`, case and dash ignored when typed, valid
  15 minutes, single use, at most 20 pending. Only their sha256 is kept, **in memory** (pinned on
  globalThis): a hooked restart cancels every pending code, and the page says so.
- `hubUrl` is the origin the browser used (`X-Forwarded-Proto` / `X-Forwarded-Host` first, else
  `Host`), so the command is right behind a reverse proxy.
- **`POST /api/hub/enroll`** is the only hub path exempt from the guard (`isExemptPath`): the code
  is the credential. Statuses: 400 bad body or node id (the registry's rule), 401 unknown / expired
  / used code, 409 node id taken, 429 after 10 failed codes from one IP in 15 minutes
  (`Retry-After`, same limiter shape as the password login, separate bucket). The code is consumed
  only once the node exists: after a 400 on the id or a 409 the user retries with another name.
  The label is the node's, else the code's, else the id.
- `leave` sits under `/api/hub/tunnel/` because a node principal only opens that prefix.
- **Bound codes** (V3, the Che controller, the hub extension's Che controller): `createCode({ label, nodeId, owner,
  ttlMs })` makes a code that only enrolls `nodeId` (another id → 400, the code stays usable), valid
  `ttlMs` (≤ 1 h), and marks the node `owner: 'che'` in `nodes.json`; `listNodes` reports `owner`.
  Not reachable from the API: only another module creates them.

## Nodes (`server/nodes.js`)

The registry and the contract the rest of the hub codes against:

| Export | |
|---|---|
| `startNodes()` / `stopNodes()` | load the registry, register the auth verifier `hub-nodes`, watch for offline nodes / undo all of it: verifier unregistered, channels closed, pending requests answered 502 |
| `listNodes()` | `[{ id, label, mode: 'tunnel'\|'direct', status: 'online'\|'offline'\|'incompatible', lastSeen: ISO\|null, version }]` |
| `transportFor(id)` | `{ mode, request(method, path, { headers, body, signal }) → Promise<Response>, status() }`, null for an unknown id |
| `onNodesChange(fn)` | → unsubscribe; fires when a node connects, disconnects, goes offline, or the registry changes |
| `addNode({ id, label, mode?, url?, hubToken? })` | enrols a node (tunnel by default; `mode: 'direct'` with its `url` and hub token), returns `{ id, label, mode, token }`: the clear token, **once** |
| `revokeNode(id)` | removes it, closes its channel; its token stops working at once |
| `validNodeId(id)` | the registry's id rule (enrolment checks `nodeId` with it) |

`transport.request()` resolves with a WHATWG Response whose body streams (an SSE stream stays open
through it). It never rejects except on the caller's own abort (AbortError, like fetch): no channel
→ 502 `node offline`, no response within 30 s → 504, channel dropped before the response started →
502. `body` may be a string, a Buffer/typed array, an ArrayBuffer, a Blob or a stream.
`transport.status()` and `listNodes()` read the same state.

### nodes.json

Written by enrolment; editing it by hand is the alternative (a node then needs its `hub.json`
written by hand too). In `HOOKED_DIR` (`~/.claude/hooked`), mode 0600, an array:

```json
[
  { "id": "laptop", "label": "My laptop", "mode": "tunnel", "tokenHash": "<sha256 of the token>", "createdAt": 0 },
  { "id": "server", "label": "Server", "mode": "direct", "url": "https://server:4123", "token": "hkh_…", "tokenHash": "<sha256>", "createdAt": 0 }
]
```

- `id`: lowercase letters, digits, `.`, `_`, `-` (1-63), the node's `nodeId`.
- `tunnel`: the node dials the hub with a token `hkn_…`; only its sha256 is stored (same approach as
  device tokens in `server/auth.js`). `addNode()` creates the entry and hands the token out once.
  Hand-made entry: `printf %s "$TOKEN" | sha256sum`.
- `direct`: the hub calls `url` with `token` (the hub→node token, kept in clear since the hub
  presents it); `tokenHash` is the node's own `hkn_…` token, used for `leave` only (a direct node
  opens no tunnel channel: 401). See "Direct mode".
- The file is re-read when its mtime changes (edited by hand while running is fine).

Status: `online` while the node has a channel, and for 45 s after it lost it (a reconnect does not
flap the UI; requests in that window get 502 `node offline`); `offline` after that;
`incompatible` when its last connection spoke another tunnel protocol. Direct nodes: the last
health poll's result (below).

## Direct mode (optional)

The hub calls the node's API itself, `fetch(url + path)` with `Authorization: Bearer <hub token>`,
instead of the node dialling a tunnel. **Tunnel stays the default and the recommended mode**: it
needs no inbound access to the node and no TLS on it. Use direct mode only when the node is already
reachable from the hub over HTTPS (a server behind a reverse proxy with a certificate, a private
network with TLS) and you would rather not keep a long-lived outbound channel open.

- **Enrolment:** `mise run hub-join <hub> --code … --name … --direct <node URL as the hub sees it>`
  (node side). The node generates the hub→node token (`hkh_…`), keeps only its sha256 in its
  `hub.json` and sends it in clear in the enroll request; the hub stores it with the URL in
  `nodes.json` (0600). The node still receives its own `hkn_…` token (for `leave`).
- **URL rule** (`enroll.js: directUrlProblem`): `https`, or plain `http` on a loopback host only
  (a node on the same machine, tests); no credentials, query or fragment. A private-LAN http URL is
  refused: the token would travel in clear to anyone on that network. 400 otherwise, the code stays
  usable.
- **The node must run with auth on** (`tokens` or `login`, Settings → Access): its API only requires
  a credential then. `hub-join --direct` refuses while the node's auth is `off`.
- **Transport** (`transport.js: directTransport`): same contract as the tunnel. Request and response
  bodies stream (`duplex: 'half'`); 30 s to the response headers, else 504; unreachable → 502; the
  caller's abort cancels the request or the body. The caller's `authorization`, `cookie`,
  hop-by-hop, `x-forwarded-*`, `origin`/`referer`, `accept-encoding` and `x-hooked-*` headers are
  stripped; the node's `set-cookie`, `content-encoding`/`content-length` and hop-by-hop headers are
  not relayed. No redirect is followed.
- **Status** (`nodes.js`, `transport.js: probeDirect`): `GET /api/node/info` every 15 s (and a few
  times right after enrolment): `online` (version recorded), `offline` (unreachable, an error status,
  or the node refusing the token, logged once), `incompatible` when the URL answers but not as that
  hooked node (no node info, or another node id). It feeds `listNodes()` and `onNodesChange` like a
  tunnel node, so the aggregation works unchanged.
- **The node's rules:** the node holds the hub to the same filter as tunnel requests (`/api/` only,
  no auth/tunnel paths, `allow.*`, writes only with the node's own `multiMachineDrive`), see
  `extensions/node/README.md`.
- `hub-leave` (node token, as for tunnel nodes) and `DELETE /api/hub/nodes?id=` (owner) remove the
  entry.

## The tunnel ("passerelle") protocol

`server/tunnelHub.js` (hub end, WHATWG Request → Response, no SvelteKit), `extensions/node/server/tunnel.js`
(node end). Protocol version `1`.

1. **Channel.** The node opens `GET {hub}/api/hub/tunnel` (SSE) with
   `Authorization: Bearer <node token>`, `X-Hooked-Node: <id>`, `X-Hooked-Tunnel: 1`,
   `X-Hooked-Version: <hooked version>`. The hub checks the token belongs to that node (401/403),
   the protocol (409, node marked incompatible). One channel per node: a new one replaces the old.
2. **Events, hub → node:**
   - `hello` `{ protocol, ping }` on open;
   - `req` `{ reqId, method, path, headers, body? }`: `body` base64 when ≤ 64 KiB, else `bodySize`
     and the node fetches `GET /api/hub/tunnel/<reqId>/body` (once);
   - `cancel` `{ reqId }`: the caller went away (abort, body cancelled, timeout);
   - `probe` `{ id }`: see 4;
   - `ping` every 15 s. A node that hears nothing for 45 s reconnects.
3. **Node checks** (`extensions/node/server/filter.js`): `path` must be a clean `/api/…` path (no
   traversal, no `//`), never `/api/hub/tunnel*` nor `/api/auth*`. `allow` in `hub.json` opens
   `terminal` (`/api/terminal*`), `runCommand` (`/api/run-command`), `launch` (`/api/launch`) and
   `bypassPermissions` (a JSON body naming that mode); all off by default. Without the
   `multiMachineDrive` flag **on the node**, every method but GET/HEAD gets 403 (V1: the hub reads).
   Then the node fetches `http://localhost:$PORT<path>` (`localUrl`) with
   `Authorization: Bearer <its internal token>`, the hop-by-hop, credential (`authorization`,
   `cookie`), `x-forwarded-*`, `origin`/`referer` and `accept-encoding` headers of the hub's request
   stripped, and the request's abort signal tied to `cancel`.
4. **Response, node → hub:** `POST {hub}/api/hub/tunnel/<reqId>` with `X-Hooked-Status`,
   `X-Hooked-Headers` (JSON pairs, ASCII-escaped) and the body streamed (`duplex: 'half'`). The POST
   lasts as long as the body flows. Hop-by-hop, `content-encoding` / `content-length` (the node's
   fetch already decoded the body) and `set-cookie` are dropped on both ends.
   **Chunked fallback:** `POST /api/hub/tunnel/<reqId>/chunk?seq=n` (seq 0 carries the status and
   headers), then a final `…&end=1`, one after the other; the hub holds a chunk POST while its
   reader is more than 1 MiB behind (backpressure), and answers 410 once the reader is gone. The
   node chooses with a **probe** on every connect: it streams one byte to
   `POST /api/hub/tunnel/probe` (`X-Hooked-Probe: <id>`), the hub announces it on the channel
   (`probe`), and only then the node sends the second byte. A proxy that buffers request bodies
   never lets the first byte through alone: 5 s later the node falls back to chunks. A streamed
   POST that fails later also switches the node to chunks.
5. **Hub side:** the pending `transport.request()` resolves with a Response streaming that body.
   Aborting the caller's signal (or cancelling the body) sends `cancel`, and the node aborts its
   local fetch; the hub drains the cancelled upload rather than cutting it, so the node does not
   take the cancel for a broken upload. 30 s without a response → 504 + `cancel`. Channel dropped →
   the requests not answered yet get 502 `node offline` (a streamed response lives on its own POST
   and goes on; a chunked one is cut).
6. **Reconnection:** exponential backoff 1 s → 60 s, jittered within [step/2, step], reset after a
   successful connection. The hub marks a node offline 45 s after its channel went.

### Authentication and the guard

Every tunnel route authenticates the node itself (bearer + `X-Hooked-Node`) whatever the auth mode;
a user or device credential gets nothing there. The `hub-nodes` verifier (registered on
`startNodes()`) makes a node token a principal `{ kind: 'node', id, scopes: ['node'] }` **on
`/api/hub/tunnel*` only**, and nothing elsewhere (401). With auth on, the guard in
`src/hooks.server.js` must let a `node` principal POST on the tunnel paths (it has no `drive` scope);
see `guardDecision` in `server/auth.js`. The one exception is the cross-node grant (V2, below).

### Known limits

- adapter-node's `BODY_SIZE_LIMIT` (21 MB with `npm start`) caps one streamed response POST: an SSE
  stream relayed for a very long time ends there, and the hub's consumer reconnects it.

## Aggregation, routing and the app

- `server/aggregate.js`: one session source per node of `nodes.js` (`listNodes`, `transportFor`,
  `onNodesChange`). Its `/api/sessions` is cached (fetched on connect, after each tick of its
  `/api/stream`, and every 15 s), kept 30 s while the node is unreachable, then dropped. Each tick
  ends in `notifySourceTick`, so the hub's dashboards refetch. `server/index.js` starts `nodes.js`
  then the aggregation (a checkout without `nodes.js` boots with no machine, and logs it).
- Routing (`server/remoteRoute.js`, core, called from `src/hooks.server.js` only once a source is
  registered): an `/api` request naming a remote session (query or JSON body key `id`, `session`,
  `sessionId`, `resumeId`, body key `suggest`, or an `ids` array whose sessions are all on one
  machine; a mix of machines is a 400) goes to its machine, streamed back. Same rules as the
  desktop app (`desktop/src/remote.rs`): what opens a window (`open-editor`, `open-ghostty`) is
  refused, no group across machines, an unreachable owner answers 502. A node principal is never
  routed onwards.
  - **`multiMachineDrive` off (V1, read-only):** a write is refused (403); a session's shells
    (`/api/terminal*`) stay machine-bound (read local, write refused).
  - **`multiMachineDrive` on (V2, driving):** every write naming a remote session is forwarded
    (reply, answers, plan, interrupt, kill, restart/move, mode, model, auto-approve, resume through
    `/api/launch` `resumeId`, fork, delete, tags, session meta, groups, review threads, panels, PR
    watches), and so are `/api/terminal*` and `/api/run-command`. The machine decides: its own
    `multiMachineDrive` flag, its `hub.json` `allow` (`extensions/node/README.md`). A refusal from the
    machine reaches the browser as `Machine "<label>" refused: <its reason>`.
  - **Merged maps (driving on):** `GET /api/tags` / `/api/session-meta`, and the answer of any write
    to them, carry every machine's entries for its own sessions (`withMergedMap`): a machine's map
    is fetched with a 3 s budget, its last known one kept when it does not answer.
- `/n/<node>/api/…` (`server/machineProxy.js`, core): a machine's own API, for calls naming no session (its
  providers, profiles, defaults, capabilities, a terminal id, an image upload, a launch). Reads
  always; writes once `multiMachineDrive` is on, never `open-editor` / `open-ghostty` /
  `pick-folder` (they open something on that machine). `auth/*`, `hub/*` and `node/*` are refused,
  except `GET node/info`. Guarded like `/api`.
- The app (desktop, and the web dashboard, its wasm build): remote sessions wear a machine badge
  (sidebar, Deck, session header; `desktop/src/hub.rs`). With `multiMachineDrive` off their write
  controls answer "read-only"; with it on they are driven like local ones, except "Open in editor /
  Ghostty". Calls that name no session take the machine through `/n/<node>` (`hub::on_machine`):
  the New session view's machine picker (Local + online machines, once the hub has one; another
  machine's projects come from its sessions in the merged list, its pickers from
  `/n/<node>/api/…`, the launch is `POST /n/<node>/api/launch`, which needs `allow.launch`), and the
  MCP lens of a remote session (read-only).
- The Machines page is a declarative view (`desktop.view`, `lib/view.js`, the `view` route of
  `api.js`): machines with their state and session count, Add a machine (a one-time code and its
  `mise run hub-join` command, kept in memory until closed, cancelled, used or expired, and shown
  to the owner alone), pending codes, revoke, the cross-node grant and the journal (driving on), and
  the Workspaces tab with Che on. Every control is the owner's; anyone else sees the list.

## Agent tools across machines (V2, `multiMachineDrive`)

An agent (Claude, ACP or pi session) on any machine of the fleet can list the machines and drive a
session on another one. The core tools (`start_session`, `reply_to_session`…) do not change: these
are module tools.

| Tool | Arguments | Calls (on the target machine) |
|---|---|---|
| `list_machines` | | → `{ machines: [{ id, label, status, version }] }` (the hub's nodes) |
| `machine_list_sessions` | `machine, limit?` | `GET /api/sessions`, compacted |
| `machine_get_session` | `machine, session, lastMessages?` | `GET /api/session?id=`: state, model, pending question / plan, last assistant message |
| `machine_start_session` | `machine, cwd \| project, prompt, model?, mode?, provider?` | `POST /api/launch` (`mode` → `permissionMode`; `project` matches a project name of its sessions, or is a path) |
| `machine_reply` | `machine, session, text` | `POST /api/reply` |
| `machine_interrupt` | `machine, session` | `POST /api/interrupt` |
| `machine_stop` | `machine, session` | `POST /api/kill` |

- `tools.cjs` builds them (`machineTools(base)`); the node module reuses it with another base
  (`extensions/node/tools.cjs`). Same names and schemas on both; on an instance that is hub and node,
  the node's yield (they are empty when `HOOKED_MODULES` names `hub`, or is absent). pi: `pi/`.
- Served only while `multiMachineDrive` is on: `tools.cjs` reads `settings.json`
  (`HOOKED_DATA_DIR`, else `~/.claude/hooked`) when the MCP server / pi package loads, so a flag
  change applies to new sessions. The routes refuse anyway (404) while it is off.
- The hub itself is not a target: an agent on the hub uses the core tools for its own sessions, and
  a node's agent cannot reach the hub's sessions (there is no hub-side `allow` policy for that yet).

### Routes

| Route | Who | |
|---|---|---|
| `/api/hub/cross/<machine>/api/<path>` (any method) | this hub's tools (internal token), the owner, a node **with the grant** | forwarded to that machine's `/api/<path>` (`server/cross.js`), journaled |
| `POST /api/hub/nodes/cross-node` `{ id, on }` | owner | grant / withdraw a tunnel node → `{ ok, id, crossNode }`; 400 / 404 |
| `POST /api/hub/nodes/hidden` `{ id, on }` | owner | hide / show a machine's sessions in this hub's lists (it stays connected) → `{ ok, id, hidden }`; 400 / 404 |
| `GET /api/hub/journal?limit=` | owner | `{ ok, entries: [{ at, caller, machine, method, path, status }] }`, newest first |

All three answer 404 while `multiMachineDrive` is off (`api.js`). Why not `/n/<machine>/api/…`:
`server/machineProxy.js` refuses node and hub principals (a machine never goes through its hub for the dashboard), and
the journal has to see the calls; `/api/hub/*` is never routed onwards by `server/remoteRoute.js`.
`cross` refuses `/api/auth`, `/api/hub`, `/api/node` on the target (like `/n/`), unknown machines
(404) and `..`. The target applies its own rules on top (`extensions/node/server/filter.js`: its
`multiMachineDrive` for writes, `allow.launch` for `machine_start_session`, `allow.bypassPermissions`).

### Hiding a machine

`hidden: true` on an entry of `nodes.json`, toggled by "Hide sessions" / "Show sessions" on the Machines
page. The machine stays enrolled and connected (status, its API through `/n/<id>/api/…`, the agent
tools), but the aggregator hands the session registry none of its sessions, so they leave the lists
(and, with them, the groups, folders and tags merged for them) until it is shown again.

### The cross-node grant

`crossNode: true` on a tunnel entry of `nodes.json`, off by default, toggled on the Machines page.
While `multiMachineDrive` is on, the `hub-nodes` verifier also accepts a node token on
`/api/hub/nodes` and `/api/hub/cross/*`, with `scopes: ['node', 'cross-node']` when granted, else
`['node']`. `guardDecision` lets a `node` principal through there only with the `cross-node` scope
(`GET`/`HEAD` for `/api/hub/nodes`), and nowhere else. With auth off, `cross.js` and
`GET /api/hub/nodes` refuse a node token without the grant themselves.

### Journal (`server/journal.js`)

Every call through `/api/hub/cross` is recorded: `{ at, caller, machine, method, path, status }`.
`caller` is `<machine>/<session>`: a node's id comes from its token, the session from
`X-Hooked-Caller` (resolved by the node's hooked); this hub's own tools are `hub/<session>`, resolved
here from `X-Hooked-Caller-Key` (the session's launch key, never stored nor forwarded); `-` when
unknown. **No request or response body is ever recorded, nor the query string** (prompts and replies
may be private): only the pathname. A ring of the last 500 calls, in memory (pinned on
globalThis): a restart empties it. The Machines page shows the last 100 in a collapsed section.
