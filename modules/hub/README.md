# Hub module

A hooked instance becomes a **hub** that aggregates the sessions of other hooked instances
(**nodes**, the `node` module on their side). Nodes reach the hub through an outbound tunnel (SSE
down, POST up), or the hub calls them directly (V2).

- **Behind the `multiMachine` feature flag** (manifest `flag`), off by default. While the flag is
  off the module is stopped, its page is gone from the navigation and the Modules card, its API
  answers 404, and `GET /api/modules` reports it unavailable (so the desktop and Android apps hide
  it without knowing the flag). Toggling the flag starts or stops it without a restart
  (`applyModuleSettings` treats a flagged-off module as switched off).
- **Session sources** (`server/sessionSources.js`, core): each connected node registers one
  (`registerSessionSource(nodeId, { label, list, status, request })`). `GET /api/sessions` appends
  their sessions, stamped `node` / `nodeLabel`; `ownerOf(sessionId)` keeps the last known node of a
  session while it is offline, so a request fails as "machine unreachable", not "session not
  found". `notifySourceTick(nodeId)` makes the open dashboards refetch. `stopHub()` must unregister
  every source it registered.
- Routes needing a later flag (remote driving: `multiMachineDrive`) use
  `gatedFlag('hub', 'multiMachineDrive', handler)` (`src/lib/server/modules.js`).
- API (`api.js`): `GET /api/hub/nodes` → `{ nodes: [{ id, label, mode, status, lastSeen, version }] }`,
  the enrolment routes below, and the tunnel routes further down.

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
| `POST /api/hub/enroll` | **public** | `{ code, nodeId, label? }` | `{ ok, nodeId, token }`, the clear token once |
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

## Nodes (`server/nodes.js`)

The registry and the contract the rest of the hub codes against:

| Export | |
|---|---|
| `startNodes()` / `stopNodes()` | load the registry, register the auth verifier `hub-nodes`, watch for offline nodes / undo all of it: verifier unregistered, channels closed, pending requests answered 502 |
| `listNodes()` | `[{ id, label, mode: 'tunnel'\|'direct', status: 'online'\|'offline'\|'incompatible', lastSeen: ISO\|null, version }]` |
| `transportFor(id)` | `{ mode, request(method, path, { headers, body, signal }) → Promise<Response>, status() }`, null for an unknown id |
| `onNodesChange(fn)` | → unsubscribe; fires when a node connects, disconnects, goes offline, or the registry changes |
| `addNode({ id, label })` | enrols a tunnel node, returns `{ id, label, mode, token }`: the clear token, **once** |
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
  { "id": "server", "label": "Server", "mode": "direct", "url": "https://server:4123", "token": "hkd_…" }
]
```

- `id`: lowercase letters, digits, `.`, `_`, `-` (1-63), the node's `nodeId`.
- `tunnel`: the node dials the hub with a token `hkn_…`; only its sha256 is stored (same approach as
  device tokens in `server/auth.js`). `addNode()` creates the entry and hands the token out once.
  Hand-made entry: `printf %s "$TOKEN" | sha256sum`.
- `direct` (V2): parsed and listed, but its transport is a **stub answering 501** for now.
- The file is re-read when its mtime changes (edited by hand while running is fine).

Status: `online` while the node has a channel, and for 45 s after it lost it (a reconnect does not
flap the UI; requests in that window get 502 `node offline`); `offline` after that;
`incompatible` when its last connection spoke another tunnel protocol.

## The tunnel ("passerelle") protocol

`server/tunnelHub.js` (hub end, WHATWG Request → Response, no SvelteKit), `modules/node/server/tunnel.js`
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
3. **Node checks** (`modules/node/server/filter.js`): `path` must be a clean `/api/…` path (no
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
see `guardDecision` in `server/auth.js`.

### Known limits

- adapter-node's `BODY_SIZE_LIMIT` (21 MB with `npm start`) caps one streamed response POST: an SSE
  stream relayed for a very long time ends there, and the hub's consumer reconnects it.
- Direct mode is a stub (501).

## Aggregation, routing and the web UI

- `server/aggregate.js`: one session source per node of `nodes.js` (`listNodes`, `transportFor`,
  `onNodesChange`). Its `/api/sessions` is cached (fetched on connect, after each tick of its
  `/api/stream`, and every 15 s), kept 30 s while the node is unreachable, then dropped. Each tick
  ends in `notifySourceTick`, so the hub's dashboards refetch. `server/index.js` starts `nodes.js`
  then the aggregation (a checkout without `nodes.js` boots with no machine, and logs it).
- Routing (`server/remoteRoute.js`, core, called from `src/hooks.server.js` only once a source is
  registered): an `/api` request naming a remote session (query or JSON body key `id`, `session`,
  `sessionId`, `resumeId`) goes to its machine, streamed back. Same rules as the desktop app
  (`desktop/src/remote.rs`): machine-bound paths refused, no group across machines, an unreachable
  owner answers 502. **V1 is read-only**: a write is refused (403) unless `multiMachineDrive` is on.
  A node principal is never routed onwards.
- `/n/<node>/api/…` (`server/proxy.js`): a machine's own API, for calls naming no session. Reads
  only in V1; guarded like `/api`.
- Web UI: remote sessions wear a machine badge (sidebar, Deck, session header) and hide their write
  controls in V1 (`src/lib/remote.js`). The top bar shows a machines indicator once a node is
  declared.
