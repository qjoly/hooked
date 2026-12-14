# hooked as a container (deploy/helm/hooked). HOME is meant to be a persistent volume: it holds
# ~/.claude (hooked's state, transcripts, Claude's credentials) and the projects sessions work in.

# The web app: the desktop app compiled to wasm (desktop/scripts/web).
FROM rust:1.100.1-bookworm AS web
RUN apt-get update && apt-get install -y --no-install-recommends python3 \
  && rm -rf /var/lib/apt/lists/*
# resvg draws the web app's icons (desktop/scripts/icons, version of desktop/mise.toml): built here, in
# its own layer, since it has no arm64 release. mise is not in this stage.
RUN cargo install resvg --version 0.51.0 --locked
WORKDIR /app
COPY desktop ./desktop
# The image has no .git for build.rs to read the commit from (Settings → This app → Build).
ARG HOOKED_BUILD_COMMIT=
ARG HOOKED_BUILD_TIME=
RUN sh desktop/scripts/web

FROM node:26-bookworm-slim AS build
# node-pty has no Linux prebuild: it compiles.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ git ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# Scripts skipped here: `prepare` (svelte-kit sync) needs the sources, copied after for layer caching.
RUN npm ci --ignore-scripts
COPY . .
RUN npm rebuild node-pty && npm run prepare && npm run build:server && npm prune --omit=dev

FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git gnupg jq less openssh-client procps ripgrep tini unzip \
  && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && curl -fsSL https://mise.jdx.dev/gpg-key.pub | gpg --dearmor -o /usr/share/keyrings/mise.gpg \
  && echo "deb [signed-by=/usr/share/keyrings/mise.gpg] https://mise.jdx.dev/deb stable main" > /etc/apt/sources.list.d/mise.list \
  && apt-get update && apt-get install -y --no-install-recommends gh mise \
  && rm -rf /var/lib/apt/lists/*

# mise's tools live in HOME (the volume) and survive restarts; its shims go on the PATH of login
# shells, which is the environment hooked gives its sessions (loginEnv), so a project's mise.toml
# just works.
RUN printf '%s\n' 'export PATH="$HOME/.local/share/mise/shims:$PATH"' > /etc/profile.d/mise.sh

# kubectl, for sessions given Kubernetes access (chart: serviceAccount.automountToken), e.g. to
# drive sandboxes. Verified against its published checksum.
ARG KUBECTL_VERSION=v1.36.4
RUN arch="$(dpkg --print-architecture)" \
  && curl -fsSLo /usr/local/bin/kubectl "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl" \
  && echo "$(curl -fsSL "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl.sha256")  /usr/local/bin/kubectl" | sha256sum -c - \
  && chmod +x /usr/local/bin/kubectl && kubectl version --client

# pi, for pi-based providers (Mistral…); signed in from the Accounts panel.
ARG PI_VERSION=1.6.1
RUN npm install -g --no-fund --no-audit "@earendil-works/pi-coding-agent@${PI_VERSION}" \
  && npm cache clean --force && pi --version

# Mistral Vibe, for an `acp` provider running `vibe-acp`; signed in from the Accounts panel.
ARG VIBE_VERSION=3.2.1
COPY --from=ghcr.io/astral-sh/uv:0.13.15 /uv /usr/local/bin/uv
RUN UV_TOOL_DIR=/opt/uv/tools UV_TOOL_BIN_DIR=/usr/local/bin UV_PYTHON_INSTALL_DIR=/opt/uv/python \
    uv tool install --no-cache --python 3.13 "mistral-vibe==${VIBE_VERSION}" \
  && vibe-acp --version

WORKDIR /app
COPY --from=build /app/build ./build
COPY --from=web /app/desktop/target/web ./desktop/target/web
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./
COPY hook.cjs install.cjs statusline-tap.sh ./
COPY scripts/provider-login.mjs ./scripts/
COPY mcp ./mcp
COPY pi-package ./pi-package
# Extensions load at runtime from here.
COPY extensions ./extensions
COPY --chmod=0755 deploy/container/entrypoint.sh /usr/local/bin/hooked-entrypoint

# The Agent SDK ships the Claude Code binary; expose it as `claude` (claude -p, claude mcp, /login).
RUN bin="$(ls -d /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude | grep -v musl | head -1)" \
  && ln -s "$bin" /usr/local/bin/claude \
  && claude --version

# The node image's `node` user (uid 1000), so a volume owned by fsGroup 1000 just works.
ENV HOME=/home/hooked \
    SHELL=/bin/bash \
    HOST=0.0.0.0 \
    PORT=4123 \
    HOOKED_PORT=4123 \
    BODY_SIZE_LIMIT=21M \
    NODE_ENV=production \
    HOOKED_MODE=prod \
    HOOKED_WORKSPACE_DIR=/home/hooked/work
# What the service answers to GET /api/updates about itself: the image has no .git to read it from.
# Last, so a new commit only rebuilds the layers below it (docs/updates.md).
ARG HOOKED_BUILD_COMMIT=
ARG HOOKED_BUILD_TIME=
ARG HOOKED_BUILD_NUMBER=
ENV HOOKED_BUILD_COMMIT=$HOOKED_BUILD_COMMIT \
    HOOKED_BUILD_TIME=$HOOKED_BUILD_TIME \
    HOOKED_BUILD_NUMBER=$HOOKED_BUILD_NUMBER
RUN mkdir -p /home/hooked && chown node:node /home/hooked
USER node
EXPOSE 4123
VOLUME /home/hooked
ENTRYPOINT ["tini", "--", "hooked-entrypoint"]
