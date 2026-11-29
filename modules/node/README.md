# Node module

The machine side of multi-machine: what lets a hooked **hub** (the `hub` module, on another
instance) reach this one, through an outbound tunnel (protocol: `modules/hub/README.md`).

- **Behind the `multiMachine` feature flag** (manifest `flag`), off by default: stopped, 404 and
  out of the Modules card while the flag is off; toggling it starts or stops the module without a
  restart.
- **No page.** A module's `page` is optional: the navigation only takes modules that have one
  (`src/lib/nav.js`), and `test/modules.test.mjs` only asks for a page shim when `page` is set.
- API: `GET /api/node/info` → `{ id, label, version, role, hub }` (`server/info.js`): `id` is the
  lowercase hostname, `version` hooked's (package.json), `role` `'hub'` when this instance also runs
  the hub module, else `'node'`, `hub` the tunnel's state `{ url, status, lastContact }` (status
  `connecting` / `connected` / `disconnected` / `refused`), null when no hub is configured.

## Joining a hub

The normal path: create an enrollment code on the hub (its Machines page), then on this machine:

```sh
mise run hub-join https://hub.example --code ABCD-EFGH   # [--name <node-id>] [--label <text>] [--local-url <url>] [--force]
mise run hub-status                                       # hub.json summary + live tunnel; exit 0 only when connected
mise run hub-leave                                        # revoke on the hub, delete hub.json + hub-token, drop the tunnel
```

- `hub-join` calls `POST {hub}/api/hub/enroll` (`{ code, nodeId, label }`), writes the returned
  token to `HOOKED_DIR/hub-token` and `HOOKED_DIR/hub.json` (both 0600, tmp + rename), with every
  `allow` off. The node id defaults to the lowercase hostname. Same https rule as below. It refuses
  to replace an enrollment with another hub unless `--force` (`hub-leave` first is cleaner).
- It then turns the `multiMachine` flag on through the running hooked (`GET` + `POST /api/settings`
  with the full `featureFlags` object), which also makes the node read hub.json and connect, and
  waits up to 20 s for the tunnel. hooked is found at `--local-url`, else `HOOKED_NODE_LOCAL_URL`,
  else localhost / 127.0.0.1 / [::1] on `HOOKED_PORT` (4123). With auth on, set `HOOKED_TOKEN` (a
  device token). If hooked is down or refuses, the flag goes into `settings.json` directly and the
  script says to restart hooked (`mise run service-restart`).
- `hub-leave` calls `POST {hub}/api/hub/tunnel/leave` (best effort: an unreachable hub is only a
  warning, revoke the machine on the hub then), deletes the files and posts an empty settings
  patch so the running node disconnects. It leaves the `multiMachine` flag on (this instance may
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
- No hub URL, mode `off` or `direct` (V2: the hub calls this node): the module stays idle, nothing
  connects. A hub URL that is not https is refused (logged) unless its host is loopback.
- `allow` opens the risky routes to the hub; all off by default. Every write (any method but
  GET/HEAD) also needs this node's own `multiMachineDrive` flag.
- The file is re-read on every settings change: a changed config reconnects.
- The hub's port must not be on fetch's blocked-port list (4190 is one: ManageSieve); the node
  then logs `cannot reach the hub: bad port`.

Code: `server/config.js` (hub.json + env), `server/tunnel.js` (the client), `server/filter.js`
(what the hub may ask), `server/backoff.js`, `server/index.js` (lifecycle).
