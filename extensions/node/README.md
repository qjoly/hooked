# Node extension

The machine side of multi-machine: what lets a hooked **hub** (the `hub` extension, on another
instance) reach this one, through an outbound tunnel (protocol: `extensions/hub/README.md`), or,
optionally, by calling this hooked directly over HTTPS (direct mode, below).

- **An extension, off by default** (Settings → Extensions → Node): `mise run hub-join` switches it
  on. Off: no tunnel, 404 `extension_off`. The old `multiMachine` flag carries over like the hub's.
- **No page.** `hub.json` is re-read on every settings change (core event `settings:changed`):
  `hub-join` posts one once it wrote the file.
- API: `GET /api/node/info` → `{ id, label, version, role, hub }` (`server/info.js`): `id` is the
  lowercase hostname, `version` hooked's (package.json), `role` `'hub'` when this instance also runs
  the hub extension, else `'node'`, `hub` the tunnel's state `{ url, status, lastContact }` (status
  `connecting` / `connected` / `disconnected` / `refused`), null when no hub is configured.

## Joining a hub

The normal path: create an enrollment code on the hub (its Machines page), then on this machine:

```sh
mise run hub-join https://hub.example --code ABCD-EFGH   # [--name <node-id>] [--label <text>] [--local-url <url>] [--allow launch,…] [--drive] [--force]
mise run hub-status                                       # hub.json summary + live tunnel; exit 0 only when connected
mise run hub-leave                                        # revoke on the hub, delete hub.json + hub-token, drop the tunnel
```

- `hub-join` calls `POST {hub}/api/hub/enroll` (`{ code, nodeId, label }`), writes the returned
  token to `HOOKED_DIR/hub-token` and `HOOKED_DIR/hub.json` (both 0600, tmp + rename), with every
  `allow` off. The node id defaults to the lowercase hostname. Same https rule as below. It refuses
  to replace an enrollment with another hub unless `--force` (`hub-leave` first is cleaner).
- It then switches the node extension on (and `multiMachineDrive` with `--drive`) through the running hooked (`GET` + `POST /api/settings`
  with the full `featureFlags` object), which also makes the node read hub.json and connect, and
  waits up to 20 s for the tunnel. hooked is found at `--local-url`, else `HOOKED_NODE_LOCAL_URL`,
  else localhost / 127.0.0.1 / [::1] on `HOOKED_PORT` (4123). With auth on, set `HOOKED_TOKEN` (a
  device token). If hooked is down or refuses, the flag goes into `settings.json` directly and the
  script says to restart hooked (`mise run service-restart`).
- `--allow launch,terminal,runCommand,bypassPermissions` turns those `allow` keys on in hub.json
  (default: all off); `--drive` also turns `multiMachineDrive` on. The Che workspace image uses
  both (`--allow launch --drive`, `deploy/container/entrypoint.sh`), and `HOOKED_HUB_CLUSTER_HTTP=1`
  lets it reach the hub over plain http through a cluster Service name (`<svc>.<ns>.svc`), refused
  otherwise (`lib/hubUrl.js: isClusterServiceHost`).
- `hub-leave` calls `POST {hub}/api/hub/tunnel/leave` (best effort: an unreachable hub is only a
  warning, revoke the machine on the hub then), deletes the files and posts an empty settings
  patch so the running node disconnects. It leaves the node extension on (this instance may
  be a hub too).
- All three honour `HOOKED_DATA_DIR`. Code: `lib/enroll.js` (plain node, no Vite), wrapped by
  `scripts/hub-*.mjs`; `lib/hubUrl.js` holds the rules shared with `server/config.js`.

## hub.json

Written by `hub-join`, or by hand. In `HOOKED_DIR` (`~/.claude/hooked`), mode 0600:

```json
{
  "nodeId": "laptop",
  "hubUrl": "https://hub.example",
  "tokenFile": "~/.config/hooked/hub-token",
  "tunnel": true,
  "allow": { "terminal": false, "runCommand": false, "launch": false, "bypassPermissions": false }
}
```

- `token` (inline) or `tokenFile`: the `hkn_…` token the hub's `addNode()` handed out.
- Environment overrides: `HOOKED_HUB_URL`, `HOOKED_NODE_ID`, `HOOKED_HUB_TOKEN_FILE`,
  `HOOKED_NODE_MODE` (`tunnel` | `direct` | `off`), `HOOKED_NODE_LOCAL_URL` (this hooked's own URL,
  default `http://localhost:$PORT`, or `localUrl` in the file).
- No hub URL or mode `off`: the module stays idle, nothing connects. Mode `direct` (or
  `"tunnel": false`) with a `hubTokenHash`: direct mode (below); without one, idle. A hub URL that is not https is refused (logged) unless its host is loopback.
- `allow` opens the risky routes to the hub; all off by default. Every write (any method but
  GET/HEAD) also needs this node's own `multiMachineDrive` flag. `launch` covers new sessions and
  resuming one (`/api/launch` with `resumeId`), and a Bento session the hub hands over
  (`/api/bento/run`, `extensions/bento/README.md`); `bypassPermissions` covers a mode switch to that
  mode and a launch or fork asking for it. A write to `/api/settings`, `/api/open-editor`,
  `/api/open-ghostty` or `/api/pick-folder` is always refused (it acts on this machine itself).
- The file is re-read on every settings change: a changed config reconnects.
- The hub's port must not be on fetch's blocked-port list (4190 is one: ManageSieve); the node
  then logs `cannot reach the hub: bad port`.

## Direct mode (optional)

The hub calls this hooked's API instead of this node dialling a tunnel. The tunnel stays the default
and the recommended mode (no inbound access, no TLS needed here); direct mode is for a node the hub
can already reach over HTTPS (a server behind a TLS reverse proxy, for instance).

```sh
# auth must be on first: Settings → Access, create a device token, then auth "tokens" (or "login")
HOOKED_TOKEN=<device token> mise run hub-join https://hub.example --code ABCD-EFGH --name srv --direct https://srv.example
```

- **Auth requirement.** The hub's token only means something if the API asks for credentials:
  run with access control on and auth `tokens` or `login`, which you need anyway as soon as hooked
  listens beyond loopback (`HOST=0.0.0.0` or a reverse proxy). `hub-join --direct` refuses while
  `settings.json` says auth `off` (before spending the code).
- `--direct <url>`: this node's URL **as the hub sees it**; https, or http on a loopback host only
  (same rule as the hub's). `hub-join` generates the hub→node token (`hkh_…`), sends it to the hub
  in the enroll request (`mode: 'direct', url, hubToken`) and keeps only its sha256 in `hub.json`
  (`"mode": "direct"`, `"tunnel": false`, `"hubTokenHash"`, `"url"`). The `hkn_…` token it gets back
  is still written to `hub-token`: `hub-leave` signs out with it as in tunnel mode.
- **What the hub may do.** In direct mode the module registers the auth verifier `hub-direct`
  (`server/direct.js`) instead of opening a tunnel. It turns the hub's token into a principal
  `{ kind: 'hub', id: <hubUrl>, scopes: ['read', 'drive'], check }`; `guardDecision`
  (`server/auth.js`) calls `check(method, pathname)` after authentication and refuses with what it
  returns. `check` is `filter.js: checkRequest`, the same rules as a tunnel request: `/api/…` only,
  never `/api/auth*` or `/api/hub/tunnel*`, `allow.*` for terminal / run-command / launch, and every
  write needs **this node's** `multiMachineDrive` flag (read on each request). A write body naming
  `bypassPermissions` is refused unless `allow.bypassPermissions` (`checkBody`, on a clone of the
  request).
- `GET /api/node/info` then reports `hub: { url, status: 'direct', mode: 'direct', lastContact }`
  (`lastContact`: the hub's last call); `hub-status` prints it and exits 0.

## Agent tools across machines (V2)

`tools.cjs` (and the pi package `pi/`) serves the hub module's machine tools (`list_machines`,
`machine_list_sessions`, `machine_get_session`, `machine_start_session`, `machine_reply`,
`machine_interrupt`, `machine_stop`; table in `extensions/hub/README.md`) to this node's sessions.

- They call this hooked's `/api/node/upstream/…` (`server/upstream.js`), which forwards
  `nodes` → `{hub}/api/hub/nodes` and `cross/<machine>/api/…` → `{hub}/api/hub/cross/<machine>/api/…`,
  nothing else (404), with `Authorization: Bearer <node token>` and `X-Hooked-Node`. The token is read
  from hub.json / hub-token by the server at each call; a session only holds hooked's internal
  token, and the response never carries the node token (`set-cookie` and framing headers dropped).
- The caller's launch key (`X-Hooked-Caller-Key`) is turned into its session id here and sent as
  `X-Hooked-Caller` for the hub's journal; the key itself does not leave this machine.
- The hub decides: its owner must grant this node "cross-node" on the Machines page (until then
  every call answers 403), its `multiMachineDrive` must be on, then the target machine's own rules.
- Only while `multiMachineDrive` is on **here**: the route answers 404 otherwise, and the tools are
  not served (read from settings.json when a session starts). 503 while no hub is configured.
- On an instance that is also the hub (hub module on), these tools yield to the hub module's.

Code: `server/config.js` (hub.json + env), `server/tunnel.js` (the client), `server/filter.js`
(what the hub may ask), `server/direct.js` (direct mode's verifier), `server/upstream.js` (agent
tools to the hub), `server/backoff.js`, `server/index.js` (lifecycle).
