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
  and `~/work`, where projects go. The PVC is kept when the release is deleted.
- **One replica, `Recreate`**: sessions live in the process. A restart resumes the driven sessions
  from their snapshot, like `mise run deploy` on a workstation; the pod gets 30 s to save it.
- **`claude`** in the image is the binary the Agent SDK ships, so the CLI and the driven sessions are
  the same version. It updates with the image, not in place.
- **No Kubernetes API access** for sessions by default (`serviceAccount.automountToken: false`).

## Tokens and git

Load secrets as environment with `envFrom`:

```bash
kubectl -n hooked create secret generic hooked-tokens --from-literal=GH_TOKEN=ghp_…
helm upgrade hooked deploy/helm/hooked -n hooked --reuse-values \
  --set 'envFrom[0].secretRef.name=hooked-tokens'
```

`CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or `ANTHROPIC_API_KEY` in that secret
replace the interactive login. Anything else a session needs, an SSH key for pushes or a signing
key, goes in through `extraVolumes` / `extraVolumeMounts`, or into `/home/hooked` directly.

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
