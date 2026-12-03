# A self-hosted macOS runner

The macOS builds of the pre-release (the desktop app for Apple silicon and the iOS app) can run on a
maintainer's Mac instead of GitHub's `macos-latest`. `scripts/mac-runner` sets that up: the runner
lives in a throwaway [Tart](https://tart.run) VM behind [Softnet](https://github.com/cirruslabs/softnet),
so the code of a build reaches the internet and nothing else.

## What runs there, and what never does

- **Only `prerelease.yml`** (a merge to `main`, or a manual run) uses the runners, and only when the
  repository variable `HOOKED_MACOS_RUNNER` is set. Unset, everything stays on GitHub's runners:
  clearing the variable is the way back, no commit needed.
- **Pull requests never do.** `ci.yml` does not pass a runner, so `build-ios.yml` and
  `build-desktop.yml` keep their `macos-latest` default there. The repository is public: a pull
  request, a fork's or a dependency bot's, runs whatever its author wrote (`build.rs`, install
  scripts, a changed workflow). That must not happen on a Mac that is on someone's LAN.
- Android, Windows, Linux and the publish job stay on GitHub's runners: the signing key (a repository
  secret) is only used there.

## Why a VM

A runner on the bare Mac runs jobs as a user of that Mac, with the LAN, every service on `127.0.0.1`
(hooked's own API on `:4123` drives Claude sessions) and the user's files within reach, and a job that
leaves something behind affects the next one. In the VM:

- Softnet only lets a VM send traffic to globally routable IPv4 addresses (and to the gateway of its
  bridge, which is the host). The script adds an explicit block of the private ranges and of CGNAT
  (`100.64.0.0/10`, Tailscale) so that a change of that default does not quietly open the LAN.
- No directory of the Mac is shared, and audio and clipboard are off.
- A job gets a fresh clone of the image (copy-on-write, a few seconds) and the VM is deleted after it.
- The token that registers the runner stays on the Mac. The VM only receives a one-use
  [JIT configuration](https://docs.github.com/en/rest/actions/self-hosted-runners#create-configuration-for-a-just-in-time-runner-for-a-repository),
  valid for a single job.

`mac-runner check` proves the isolation instead of assuming it: from inside a throwaway VM it checks
that the internet answers, that the router and every private address of the Mac time out, and that
none of the usual ports of the Mac (22, 80, 443, 3000, 4123, 5173, 5900, 8080) answers on the VM's
gateway (a service bound to `0.0.0.0` would). `install` refuses to go on if it fails.

## Adding your Mac

Requirements: a Mac with Apple silicon on macOS 26 or newer (Softnet), Homebrew, `gh` logged in (not
needed with a registration token), and
about 100 GB of free disk for the image (Xcode is in it). A VM takes `CPU` cores and `MEMORY` MB while it
waits for a job, 6 and 8 GB by default: pass `--cpu` / `--memory` on a busy machine.

Registering a runner takes the admin role on the repository, and GitHub has no lighter role for it.
On a repository owned by a user only the owner is an admin. Two ways, depending on who you are:

**You are an admin, `gh` logged in.** Nothing to pass. Every job gets a fresh VM and a one-use JIT
configuration that the script asks GitHub for:

```bash
scripts/mac-runner setup     # Tart, Softnet, the image, the runner, then the isolation check
scripts/mac-runner install   # runs it at login (LaunchAgent), after checking again
```

**You are not.** An admin gives you a registration token, which they get in Settings → Actions →
Runners → New self-hosted runner (it is on the `./config.sh` line) or with
`gh api -X POST repos/OWNER/NAME/actions/runners/registration-token --jq .token`. It expires after an
hour, and the image takes longer than that to pull, so ask for it once `setup` says the image is ready:

```bash
scripts/mac-runner setup                       # no token: prepares everything, the slow part
scripts/mac-runner register --token <TOKEN>    # a minute: registers the runner in the image
scripts/mac-runner install
```

(`setup --token <TOKEN>` does both, for an image that is already there.) Nothing needs a GitHub
credential after that, not even `gh`. Every job still runs in a fresh clone of the image and runs
`run.sh --once`. What differs from the admin way is that the runner's own credentials sit in the
image, so a job can read them and register another runner under that identity. The jobs are the
ones of `prerelease.yml` on `main`, which is why this is acceptable, but it is the reason to prefer
the JIT way when someone with the role is around. Leaving is the admin's too: the runner stays listed
until they remove it in Settings → Actions → Runners.

The first time, `setup` asks for your password once: Softnet needs the setuid bit to create the VM's
network. Then, once per repository and not per Mac (an admin's step too):

```bash
gh variable set HOOKED_MACOS_RUNNER --body hooked-macos
```

Several maintainers can do this: their runners all carry the label `hooked-macos`, GitHub gives a job
to whichever is idle, and the runner's name (`<login>-<host>`, with the time added in the JIT way)
says whose Mac took it. A runner
serves one job at a time. If none is online, the macOS jobs of `prerelease.yml` wait: clear the
variable to send them back to GitHub's runners.

| Command | |
|---|---|
| `scripts/mac-runner status` | the service, the VMs on this Mac, the runners GitHub knows about |
| `scripts/mac-runner run` | the same loop in the foreground (what the LaunchAgent runs) |
| `scripts/mac-runner check` | the isolation check alone |
| `scripts/mac-runner setup` | again: refreshes the runner binary in the image (do it now and then; a registered runner keeps its registration) |
| `scripts/mac-runner uninstall [--purge]` | stops it; `--purge` also deletes the image and the config |

Settings (`--repo`, `--label`, `--image`, `--cpu`, `--memory`) are kept in
`~/.config/hooked-runner/env`; the log is `~/.local/state/hooked-runner/runner.log`. The LaunchAgent
runs the script where it is: reinstall if the checkout moves. The Mac has to be awake: the script holds
off idle sleep, a closed lid still sleeps.

## Traps

- **Homebrew asks you to trust the taps.** Tart and Softnet come from `openai/tools`, a third-party tap,
  and recent Homebrew refuses to load its formulae until `brew trust --formula openai/tools/tart
  openai/tools/softnet` (read them first: Softnet ends up setuid root). The script prints the command
  and does not run it. If `brew` is not on your shell's PATH, it is `/opt/homebrew/bin/brew`: the script
  finds it by itself.
- **launchd's PATH is bare**: the script sets Homebrew's itself, and guest commands go through
  `zsh -lc` for the same reason.
- **`tart exec` needs the guest agent**, present in Cirrus Labs' non-vanilla images. A custom `--image`
  without it never gets past booting.
- **Tart has to find `softnet` on its PATH with the setuid bit set** (or passwordless sudo). After a
  `brew upgrade softnet` the bit is gone: `setup` sets it again.
- **Softnet does not stop a service of the Mac from being reached through the VM's gateway** if it
  listens on `0.0.0.0`. hooked binds `127.0.0.1` by default; `check` looks for the usual ports, not
  for all of them.
- **A job can still use anything the repository's workflow hands it**: `contents: read` here, no
  secret in the macOS jobs. Don't add one to them.
- **The runner version drifts**: a runner too old updates itself at the start of each job, which
  costs time. `setup` again refreshes it.
- **`--once` can race**: a registered runner exits after its job, and in rare cases GitHub hands it a
  second job at that moment, which then fails and has to be rerun. A JIT runner has no such window.
- **Between two jobs a registered runner is offline** for the time a VM takes to boot (under a
  minute): a job queued then waits for it, it does not fail.
- **A killed VM can leave a session open** on GitHub's side for a registered runner; the next VM
  retries until it expires.
