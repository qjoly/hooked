# Eclipse Che workspaces (in the hub extension)

Sessions in fresh **Eclipse Che workspaces**: the hub creates a `DevWorkspace` per session, the
workspace starts hooked and joins the hub as an ephemeral machine, and the hub launches the session
there. Starting a session becomes "start a session in a new workspace", from Machines → Workspaces
or from an agent (`che_start_session`).

- **Part of the hub extension**, behind its setting `featureFlags.cheWorkspaces` (Settings →
  Extensions → Machines → Eclipse Che workspaces), off by default, on the hub only. Turn
  `multiMachineDrive` on too, to drive their sessions from the hub. Code: `server/che/`,
  `lib/devworkspace.js`, `lib/cheTools.cjs`, the Workspaces tab of `lib/view.js`.
- **Needs a Kubernetes API**: the hub in a pod with the chart's `che.enabled` (ServiceAccount
  token + Role), or `HOOKED_CHE_KUBE_URL` outside a cluster. Without one the page says so.
- **Needs authentication on** (`auth: login` or `tokens`, Settings → Access): a workspace reaches
  the hub's Service from inside the cluster, past any ingress in front of it, and runs an agent on
  a repository. With authentication off, code there could drive the hub without credentials, so
  the page refuses to create workspaces until it is on.
- Works with the DevWorkspace Operator of Eclipse Che or Red Hat OpenShift Dev Spaces
  (`workspace.devfile.io/v1alpha2`).

## Lifecycle of a workspace (`server/workspaces.js`)

1. **Request**: `POST /api/hub/che/workspaces { repo, branch?, devfile?, prompt, model?, provider?, mode?, label? }`
   (`lib/devworkspace.js: validateRequest`). `repo` is https or ssh without credentials; `devfile`,
   an https URL, becomes the workspace's `parent` (tools, extra containers). `bypassPermissions` is
   never accepted.
2. **Creation**: a one-time enrolment code bound to the node id `che-<id>` (hub `enroll.js`
   `createCode({ nodeId, owner: 'che', ttlMs })`), then the `DevWorkspace` `hooked-<id>`: the repo as
   its project, one `hooked` container on the configured image, and in its environment
   `HOOKED_HUB_URL`, `HOOKED_NODE_ID`, `HOOKED_HUB_ENROLL_CODE`, `HOOKED_HUB_ALLOW=launch`.
3. **Start**: the image's entrypoint (`deploy/container/entrypoint.sh`) runs `hub-join --code …
   --name che-<id> --allow launch --drive` before starting hooked: `hub.json` and the node token
   land on the projects volume (`HOME=/projects/.home`), the node extension and the
   `multiMachineDrive` flag on. hooked opens the tunnel: the pod needs no Service or Route.
4. **Launch**: as soon as the machine is online, the hub calls its `POST /api/launch` with the
   prompt and no `cwd`: the workspace runs it in its default folder, the clone
   (`HOOKED_WORKSPACE_DIR=/projects/<project>`). The prompt is dropped from the record once launched.
5. **End of life**: no activity on the machine's sessions for `idleMinutes` (a `working` or
   `background` session counts as activity) → `onIdle: 'stop'` sets `spec.started: false` (the
   volume keeps the transcripts; restarting it from the Che dashboard brings the machine back), or
   `'delete'` deletes it. A stopped workspace is deleted after `deleteAfterHours` (0 = never).
   Deleting revokes the machine and cancels a pending code.

Failures keep their record (phase `failed`, with the reason) until deleted from the page: a
DevWorkspace in `Failed`, a machine that did not join within `startMinutes`, a launch the
workspace refused (400/403/404). A transient launch error is retried on the next tick.

### Why a one-time code and not a Secret

The plan was a node token in a Secret mounted into the workspace. The DevWorkspace Operator does
not mount a Secret into one workspace only: an automount Secret goes into every workspace of the
namespace, and `pod-overrides` / `container-overrides` cannot add a volume mount. So the workspace
gets a one-time code instead, in its spec in clear but harmless: single use, valid `startMinutes`
(≤ 60), and it enrolls the node id `che-<id>` only (any other id is refused, `enroll.js`). Once
the workspace used it, it opens nothing; the node token never appears in the cluster's objects.

**The residual risk, and what closes it.** Until the workspace has used its code, whoever can read
DevWorkspaces in the namespace can read the code and enroll `che-<id>` first: that machine then
receives the session's prompt and becomes the session (the real workspace's join is refused and it
runs standalone, which the page shows as a workspace that never joins). So the namespace must be
the hub's alone: no Che user's namespace, no one else with `get`/`list`/`watch` on
`devworkspaces` there (the chart's Role grants it to the hub's ServiceAccount only; check the
cluster's other RoleBindings and ClusterRoles). Keep `startMinutes` as low as image pulls allow: it
is also the code's validity.

### Garbage collection

Every tick also lists the DevWorkspaces labelled `app.kubernetes.io/managed-by=hooked,
hooked.dev/hub=<hubId>`:

- a DevWorkspace without a record (the hub died mid-create, records lost) is deleted;
- a record whose DevWorkspace is gone (deleted from Che) is dropped and its machine revoked;
- a machine with `owner: 'che'` that no record claims is revoked.

`hubId` (random, in `che.json`) keeps two hubs sharing a namespace from deleting each other's
workspaces.

## Configuration (`server/config.js`)

`che.json` in `HOOKED_DIR` (0600), edited on the Workspaces page (owner only), with the environment
over it (the Helm chart sets it; those keys show read-only):

| Key | Env | Default | |
|---|---|---|---|
| `namespace` | `HOOKED_CHE_NAMESPACE` | the pod's namespace | where DevWorkspaces go (the Role is limited to it) |
| `hubUrl` | `HOOKED_CHE_HUB_URL` | — | how workspaces reach the hub: https, or `http://<svc>.<ns>.svc:<port>` |
| `image` | `HOOKED_CHE_IMAGE` | `ghcr.io/qjoly/hooked:latest` | hooked + Claude Code + pi |
| `maxWorkspaces` | `HOOKED_CHE_MAX_WORKSPACES` | 5 | failed ones do not count |
| `idleMinutes` | `HOOKED_CHE_IDLE_MINUTES` | 60 | |
| `onIdle` | | `stop` | or `delete` |
| `deleteAfterHours` | | 72 | stopped → deleted; 0 = never |
| `startMinutes` | | 20 | time to join the hub (also the code's validity) |
| `memoryLimit`, `cpuLimit` | | `4Gi`, `2` | the `hooked` container |
| `routingClass`, `storage` | | `che`, `per-workspace` | |

**Plain http to a cluster Service.** A machine refuses a plain-http hub URL (its token travels
over it) unless the host is loopback. A Che workspace reaching the hub through its Service
(`<svc>.<ns>.svc[.cluster.local]`) is accepted when `HOOKED_HUB_CLUSTER_HTTP=1`, which the
controller sets for such a URL (`extensions/node/lib/hubUrl.js: isClusterServiceHost`). Any other
plain-http URL is refused, by the controller (`configProblem`) and by the machine.

**Claude's identity in the workspace.** Never in the image or the DevWorkspace. Give the namespace
an automount Secret, which the DevWorkspace Operator injects into every workspace there:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: hooked-claude
  namespace: hooked-workspaces
  labels:
    controller.devfile.io/mount-to-devworkspace: "true"
    controller.devfile.io/watch-secret: "true"
  annotations:
    controller.devfile.io/mount-as: env
stringData:
  CLAUDE_CODE_OAUTH_TOKEN: "…"   # or ANTHROPIC_API_KEY
```

## Helm

```yaml
che:
  enabled: true
  namespace: hooked-workspaces   # default: the release namespace
  # hubUrl: default http://<release>-hooked.<release namespace>.svc:4123
  # image:  default the chart's image
```

This mounts the ServiceAccount token into the hub's pod and binds it a Role on `devworkspaces`
(get, list, create, patch, delete) in that namespace, nothing else. **Sessions running in the hub's
pod can read that token too**: anyone driving a session on the hub can create or delete
DevWorkspaces in that namespace. Keep it a namespace dedicated to these workspaces.

Then on the hub: Settings → Extensions → Machines (with Eclipse Che workspaces), and Settings → Feature flags → `multiMachineDrive`.

## API (`api.js`)

- `GET /api/hub/che/workspaces` → `{ ok, workspaces: [{ id, name, nodeId, nodeStatus, label, repo,
  branch?, project, phase, message, sessionId?, createdAt, launchedAt?, lastActiveAt?, stoppedAt? }],
  config }` (`config.problem` says why workspaces cannot be created yet).
- `POST /api/hub/che/workspaces` (a write: drive token or owner) → `{ ok, workspace }`; 400 bad request,
  409 not configured, 429 `maxWorkspaces` reached, 403/502 Kubernetes refused.
- `DELETE /api/hub/che/workspaces?id=`.
- `GET|POST /api/hub/che/config` (owner only): an empty string resets a key to its default; keys pinned
  by the environment are refused.

## Agent tools (`tools.cjs`, `pi/`)

`che_start_session`, `che_list_workspaces`, `che_delete_workspace`. Once running, the workspace is
the machine `che-<id>`: the hub's `machine_get_session` / `machine_reply` follow and drive it.

## Traps

- The controller runs only where the module runs (the hub, while it is on). Switched off, the
  workspaces keep running and nothing stops them on idle; the next start picks them up from
  `che-workspaces.json`.
- A hub restart between the record and the DevWorkspace leaves a record in `starting`, failed
  after `startMinutes`; one between the DevWorkspace and the record cannot happen (record first).
- A launch whose answer was lost (a timeout, a hub restart during `launching`) is not sent twice:
  before launching again the controller looks for a session on the workspace, fresh by
  construction, and takes it.
- The workspace image must run its entrypoint: a devfile `parent` that overrides the `hooked`
  component's command breaks the join.
