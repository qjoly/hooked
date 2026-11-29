#!/bin/bash
# Container entrypoint: prepares HOME (a persistent volume) and starts hooked.
set -e
mkdir -p "$HOME/.claude" "${HOOKED_WORKSPACE_DIR:-$HOME/work}"
# Hooks every Claude Code event into hooked (idempotent, keeps the user's own settings).
node /app/install.cjs >/dev/null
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
cd /app
exec node build
