# Testing multiple machines (V1 to V3)

A whole fleet on one computer: a hub, two machines and a fake Kubernetes API that runs Che
workspaces as local processes. Every instance is a real `node build` of your checkout with its own
throwaway data, so nothing touches your `~/.claude`. Then automated scenarios, a screen tour, and
checklists for what only a human can judge.

| What | Where |
|---|---|
| Start, stop, status | `mise run sim-up`, `sim-down [--clean]`, `sim-status` |
| Automated scenarios | `mise run sim-check` (`sim-check v1`, `v2`, `v3` to narrow) |
| Screens of the hub | `mise run sim-tour` (`-- --show` for a visible, slowed-down window) |
| Code | `scripts/sim/` (`fleet.mjs`, `fake-kube.mjs`, `check.mjs`, `tour.mjs`, `data.mjs`) |
| Data, logs, state | `$HOOKED_SIM_DIR` (default `/tmp/hooked-sim`): `state.json`, `logs/`, `shots/`, one folder per machine |

## The fleet

| Name | Port | Role |
|---|---|---|
| hub | 4301 | the hub extension with Che workspaces; flags `multiMachineDrive`, `accessControl`; auth `login` (password in the summary and `state.json`); the Che controller on the fake API, ticking every 3 s |
| laptop | 4302 | the node extension, through the tunnel, `allow: launch` only |
| server | 4303 | the node extension, in direct mode, auth `tokens` |
| kube | 4310 | `fake-kube.mjs`: DevWorkspace routes; each workspace runs the real `deploy/container/entrypoint.sh` (join with its one-time code, then `node build`) on a free port |

Each machine has fictional sessions in git repos of its own, with random ids. `sim-up` prints the
password, a read and a drive device token, and a pairing code with its `hooked://connect` link.

**Real launches need Claude credentials.** The instances use their own `CLAUDE_CONFIG_DIR`, so your
login does not follow. Export `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or
`ANTHROPIC_API_KEY` before `sim-up`: it is passed to every instance and workspace. Without it,
everything works up to the launch; then the session says "Not logged in".

## Automated scenarios (`sim-check`)

| Version | Checks |
|---|---|
| V1 | anonymous client refused; laptop (tunnel) and server (direct) online; merged list with each machine's sessions and badge; a remote session opens through the hub, both modes; a read token cannot write |
| V2 | a machine's settings readable through `/n/<machine>`; its configuration not writable; credential routes never relayed; terminal closed without `allow.terminal`; launch refused without `allow.launch` (server), accepted with it (laptop); the cross route of the agent tools; the journal |
| V3 | a pairing code traded once for a working token, with an `http` link; the Che controller configured; a workspace starts, joins as `che-<id>` (`owner: che`) and gets its session; it runs as a process of the fake operator; deleting it removes the DevWorkspace and revokes the machine; an orphan DevWorkspace of this hub is collected |

Expected: all pass in about 10 s (V3 workspaces start in a few seconds: no image to pull).

## By hand

Sign in at <http://127.0.0.1:4301> with the printed password.

### V1: seeing the fleet

- [ ] Deck and Sessions: sessions of laptop and server carry their badge; the hub's own have none.
- [ ] Machines: three rows (laptop tunnel, server direct, plus any workspace), state, version,
      session count. "Add a machine" shows a code and a `hub-join http://…` command (not https).
- [ ] Stop the laptop (`kill` its pid from `sim-status`): it goes offline within ~45 s, its sessions
      stay listed and say "machine unreachable" when opened. Restart is not scripted: `sim-down`
      then `sim-up`.
- [ ] Settings → Access: password, device tokens, Pair a device.

### V2: driving

- [ ] Open a laptop session: the composer is there; with credentials, reply and watch it run.
- [ ] New session → Machine: Local, Laptop, Server, the workspaces, and "Che workspace…". On Laptop,
      the projects are the laptop's (`…/sim/laptop/code/…`). Launch on Server: refused (no `allow.launch`).
- [ ] Machines → "cross-node" on laptop; then from a laptop session (credentials needed), ask the
      agent to `list_machines` and `machine_list_sessions` on server. The journal lists the calls.

### V3: pairing and workspaces

- [ ] Workspaces → New workspace: a public repo (or anything: an unreachable one gets an empty
      stand-in), a prompt. It goes starting → running in seconds, appears on Machines as "Che
      workspace", and "Open session" opens its session.
- [ ] Configure: change `idleMinutes` to 5 and wait 5 minutes without activity: the workspace goes
      **stopped** (the fake operator kills its process, `sim-status` shows `Stopped`). Start it again
      by hand: `curl -X PATCH -H 'Authorization: Bearer sim-kube-token' -H 'Content-Type: application/json-patch+json' -d '[{"op":"replace","path":"/spec/started","value":true}]' http://127.0.0.1:4310/apis/workspace.devfile.io/v1alpha2/namespaces/sim/devworkspaces/<name>`:
      it reconnects without a new join and goes back to running.
- [ ] A workspace that dies: `kill` its process (`sim-status` gives the pid). The operator marks it
      Failed; once the hub sees the machine offline (up to 45 s) the page shows it **stopped**,
      "stopped outside hooked", and it is deleted after `deleteAfterHours`.
- [ ] Stopping and starting it (the `curl` above with `false`, then `true`): the machine stays
      "online" up to 45 s after the stop (the hub waits that long for a reconnection), then comes
      back on the restart with the same id and no new join (`hooked.log`: one "Enrolling").
- [ ] Agent tools (credentials needed): from a hub session, `che_start_session`, `che_list_workspaces`,
      `che_delete_workspace`.

### The apps

The hub listens on `127.0.0.1` by default. For a phone, start the fleet with
`mise run sim-up -- --host 0.0.0.0`: the hub then listens on the LAN (auth `login` is on) and the
printed link carries this machine's LAN address. A pairing code is single use and lasts 15 minutes;
create more in Settings → Access → Pair a device.

- **Desktop** (`mise run desktop-dev`): Settings → paste the `hooked://connect?…&code=…` link. The
  app trades the code, stores the token, shows the hub's sessions with their badges, and the
  machine picker in New session.
- **Android emulator**: the host is `10.0.2.2` (the emulator's view of this machine): replace it in
  the link, then `adb shell am start -a android.intent.action.VIEW -d '<link>'`, or paste it in the
  connection screen.
- **iOS simulator**: `xcrun simctl openurl booted '<link>'` (the simulator reaches `127.0.0.1`).
- For each: a used or expired code says so; a revoked token (Settings → Access) gives the 401
  message pointing at where to enter a new one.

## A real cluster (not covered by the simulation)

The fake API checks the controller's logic and the workspace's join, not the DevWorkspace Operator
itself (image pulls, routing, automount Secrets, `pod-overrides`). On a cluster with Eclipse Che or
OpenShift Dev Spaces, install the chart with `che.enabled=true` and follow `extensions/hub/CHE.md`
(namespace, Claude's automount Secret, flags). Things to watch there, which the simulation cannot
show: the image's entrypoint really runs (a devfile `parent` must not override the `hooked`
component's command), the workspace reaches the hub's Service over `http://<svc>.<ns>.svc`, and the
idle stop keeps the volume.

## Troubleshooting

- `sim-up` says a fleet is up: `mise run sim-down` (a crashed run leaves `state.json`).
- A port is taken: another hooked on 4301-4303 or 4310; stop it, or edit `MACHINES` in `fleet.mjs`.
- A machine never joins: `logs/<name>.log`. A workspace: `workspaces/<name>/hooked.log` under the sim root.
- The build is slow: `mise run sim-up -- --no-build` reuses `build/` (rebuild after a code change).
