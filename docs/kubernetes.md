# hooked on Kubernetes

The image `ghcr.io/qjoly/hooked` (amd64 and arm64, built by `.github/workflows/image.yml`) and the
chart `deploy/helm/hooked` run hooked in one pod. Sessions run inside that pod, so whatever they
need (git, gh, credentials, the projects) has to be there.

> [!WARNING]
> hooked has no authentication: anyone who reaches it runs commands through its sessions. The
> chart only creates a ClusterIP Service. Put your own access control in front (an ingress with
> OIDC, Tailscale, Teleport...) before exposing it.

## Install

```bash
helm install hooked deploy/helm/hooked -n hooked --create-namespace \
  --set git.name="Your Name" --set git.email=you@example.com
```

Then sign in from the dashboard, top right → Accounts: Claude, and pi's model providers (Mistral
takes an API key, others an OAuth link). Everything stays on the volume. `kubectl exec -it
deploy/hooked -- claude` then `/login` works too.

And open it:

```bash
kubectl -n hooked port-forward svc/hooked 4123:4123
```

## What lives where

- **`/home/hooked` is the persistent volume** (`persistence.*`): `~/.claude` (hooked's state,
  transcripts, Claude's credentials, `settings.json` with hooked's hooks, re-applied at each start)
  and `~/work`, where projects go and where a session launched without a folder runs
  (`HOOKED_WORKSPACE_DIR`, or Settings → Default folder). The PVC is kept when the release is deleted.
- **One replica, `Recreate`**: sessions live in the process. A restart resumes the driven sessions
  from their snapshot, like `mise run deploy` on a workstation; the pod gets 30 s to save it.
- **`claude`** in the image is the binary the Agent SDK ships, so the CLI and the driven sessions are
  the same version. It updates with the image, not in place.
- **No Kubernetes API access** for sessions by default (`serviceAccount.automountToken: false`),
  except with `che.enabled` (below).

## Secrets

The chart never holds a secret value: it points at Secrets that already exist (created by hand,
External Secrets, Sealed Secrets...).

```yaml
envFrom:                  # a whole Secret, one variable per key
  - secretRef: { name: hooked-tokens }
secrets:
  env:                    # one key as one variable
    WIKI_TOKEN: { secret: wiki, key: token }
  files:                  # mounted read-only at /etc/hooked/secrets/<secret>/<key>
    - hooked-ssh
```

`GH_TOKEN` there signs `gh` in. `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or
`ANTHROPIC_API_KEY` replace the interactive Claude login.

## Settings and password

hooked's settings (`~/.claude/hooked/settings.json`, Settings in the dashboard) can be set from the
chart: an init container merges `settings` into the file at each start, the keys given winning over
what the dashboard saved (objects merged key by key, the rest untouched). A change restarts the pod.
`auth.passwordSecret` sets the owner's password from an existing Secret, written to `auth.json` as a
scrypt hash when it differs from the stored one (that signs every browser out).

```yaml
settings:
  auth: login
  extensions: { hub: true }
  featureFlags: { accessControl: true, multiMachineDrive: true }
auth:
  passwordSecret: { name: hooked-auth, key: password }
```

## Behind an authenticating proxy

An OIDC proxy in front of hooked (oauth2-proxy as a Traefik forwardAuth, for one) can sign the owner
in: hooked trusts the access token the proxy passes on, once its signature, issuer, audience and
expiry check out against the issuer's signing key (`server/proxyAuth.js`). Without that token, or
with one that does not verify, hooked asks for its own login as usual. Only in `login` mode; a bearer
token still wins. It ships behind the `proxyAuth` feature flag: the environment below configures it,
`featureFlags.proxyAuth: true` (in `settings`, or Settings → Feature flags) switches it on.

```yaml
settings:
  auth: login
  featureFlags:
    proxyAuth: true
env:
  HOOKED_PROXY_AUTH_KEY_FILE: /etc/hooked/secrets/hooked-proxy-auth/signing.pem  # PEM cert or public key
  HOOKED_PROXY_AUTH_ISSUER: https://auth.example.com/application/o/hooked/
  HOOKED_PROXY_AUTH_AUDIENCE: hooked                       # the OIDC client id
  # HOOKED_PROXY_AUTH_HEADER: x-auth-request-access-token  # the default
  # HOOKED_PROXY_AUTH_GROUP: admins                        # a group the `groups` claim must hold
secrets:
  files: [hooked-proxy-auth]
```

With oauth2-proxy: `--pass-access-token --set-xauthrequest`, and the forwardAuth middleware's
`authResponseHeaders` listing `X-Auth-Request-Access-Token`. The token's lifetime bounds the proxy
login: once it expires hooked falls back to its own login, so keep it as long as the proxy's session.
Writes carry the same Origin check as cookie sessions.

## MCP servers

`mcpServers` is given to every session, whatever its account: the `mcpServers` of a project's
`.mcp.json`. Values of `env` and `headers` may reference a secret, resolved when a session starts:

```yaml
mcpServers:
  context7:
    command: npx
    args: [-y, "@upstash/context7-mcp"]
  wiki:
    type: http
    url: https://wiki.example.com/mcp
    headers:
      Authorization: { fromEnv: WIKI_TOKEN }       # from secrets.env or envFrom
  internal:
    command: internal-mcp
    env:
      API_KEY: { file: /etc/hooked/secrets/internal/api-key }   # from secrets.files
```

They land in a ConfigMap that hooked reads at each launch (`HOOKED_MCP_COMMON_FILE`): an edit reaches
new sessions without a restart. A reference that does not resolve refuses the launch, naming the
server. A server that needs OAuth is signed in from the session's MCP lens.

## pi packages

`pi.packages` lists pi extensions to install on the volume, by an init container, at each start.
Pin a tag: a newer one upgrades on the next start; removing an entry does not uninstall it.

```yaml
pi:
  packages:
    - git:github.com/5omeOtherGuy/pi-mistral-subscription@v0.3.0
```

A sign-in that an extension adds (the Mistral subscription above) is only offered by pi's own
`/login`, not by `pi auth login`, so not by the Accounts panel either (pi issue #9448). Do it once
in the pod: `kubectl exec -it deploy/hooked -- pi`, then `/login`.

## Not available in a pod

The macOS integrations (Ghostty, the folder picker, opening an editor), the desktop and mobile
apps' local features.

## Eclipse Che workspaces

With the DevWorkspace Operator in the cluster (Eclipse Che, OpenShift Dev Spaces), hooked can run
each session in a fresh workspace that joins it as a machine (the hub extension with its Eclipse Che
setting, and the `multiMachineDrive` feature flag):

```yaml
che:
  enabled: true
  namespace: hooked-workspaces   # where DevWorkspaces go; default: the release namespace
```

This binds the pod's ServiceAccount a Role on `devworkspaces` in that namespace and mounts its token,
which the sessions in the pod can read too: keep that namespace for these workspaces. Claude's
credentials reach the workspaces through an automount Secret in that namespace. Details, the
workspace lifecycle and the idle rules: [`extensions/hub/CHE.md`](../extensions/hub/CHE.md).
