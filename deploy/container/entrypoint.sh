#!/bin/bash
# Container entrypoint: prepares HOME (a persistent volume) and starts hooked.
set -e
# Where hooked is installed: /app in the image (scripts/sim runs this script from a checkout).
APP="${HOOKED_APP_DIR:-/app}"
mkdir -p "$HOME/.claude" "${HOOKED_WORKSPACE_DIR:-$HOME/work}"
# Hooks every Claude Code event into hooked (idempotent, keeps the user's own settings).
node "$APP/install.cjs" >/dev/null
# Sessions commit from here: without an identity every `git commit` fails.
if [ -n "$GIT_AUTHOR_NAME" ] && ! git config --global user.name >/dev/null; then
  git config --global user.name "$GIT_AUTHOR_NAME"
fi
if [ -n "$GIT_AUTHOR_EMAIL" ] && ! git config --global user.email >/dev/null; then
  git config --global user.email "$GIT_AUTHOR_EMAIL"
fi
if [ ! -s "$HOME/.claude/.credentials.json" ] && [ -z "$CLAUDE_CODE_OAUTH_TOKEN" ] && [ -z "$ANTHROPIC_API_KEY" ]; then
  echo "[hooked] Claude is not signed in yet: Accounts (top right) in the dashboard, or kubectl exec -it <pod> -- claude then /login" >&2
fi
# An Eclipse Che workspace created by a hub's Che controller (the hub extension): join that hub with the
# one-time code it handed over, before hooked starts. Only once: hub.json then lives on the
# workspace's volume (HOME), and a restart of the workspace reconnects with it.
if [ -n "$HOOKED_HUB_ENROLL_CODE" ] && [ -n "$HOOKED_HUB_URL" ]; then
  hub_dir="${HOOKED_DATA_DIR:-$HOME/.claude/hooked}"
  if [ ! -s "$hub_dir/hub.json" ]; then
    APP="$APP" node --input-type=module -e '
      const { runJoin } = await import(process.env.APP + "/extensions/node/lib/enroll.js");
      const e = process.env;
      const argv = [e.HOOKED_HUB_URL, "--code", e.HOOKED_HUB_ENROLL_CODE, "--name", e.HOOKED_NODE_ID, "--drive"];
      if (e.HOOKED_NODE_LABEL) argv.push("--label", e.HOOKED_NODE_LABEL);
      if (e.HOOKED_HUB_ALLOW) argv.push("--allow", e.HOOKED_HUB_ALLOW);
      process.exitCode = await runJoin(argv, { pollTimeoutMs: 0 });
    ' || echo "[hooked] could not join the hub at $HOOKED_HUB_URL: the workspace runs standalone" >&2
  fi
fi
cd "$APP"
# HOOKED_BUILD_DIR: another build output of the checkout (scripts/sim builds into build-sim/).
exec node "${HOOKED_BUILD_DIR:-build}"
