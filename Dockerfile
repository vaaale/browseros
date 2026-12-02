# BrowserOS user-container image
# Runs the Supervisor on port 8090. Per-user data is mounted at BOS_DATA_DIR.
# node_modules are populated by docker-entrypoint.sh on first start if absent
# (supports a per-user named volume for mutable dependencies).
#
# This image doubles as the run_command local sandbox environment (FR-024):
# it bundles the same runtimes as docker/run-command/Dockerfile so that
# run_command works inside a user container without a separate image.
# Package selection mirrors docker/run-command/Dockerfile exactly so both
# backends produce identical skill behaviour.
#
# Approx compressed image size: ~1.5–2 GB (LibreOffice ~400 MB, Python stack
# ~150 MB, Claude Code + OpenCode ~200 MB, BOS source + Node.js base ~300 MB).
# If > 3 GB is a concern, build a slim variant that omits LibreOffice.

#FROM node:20-alpine AS runtime
FROM node:trixie AS runtime

# System packages — all in one layer to minimise image size.
# LibreOffice requires OpenJDK on Alpine; we include the headless JRE only.
RUN apt-get update && apt-get install -y \
    git ca-certificates \
    shared-mime-info \
    gosu \
    sudo \
    python3 \
    python3-venv \
    poppler-utils \
    ffmpeg \
    libreoffice \
    openjdk-25-jre-headless \
    fonts-dejavu fonts-liberation \
    vim

# node:trixie ships a "node" user/group at uid/gid 1000 by default. BOS itself
# runs as a DIFFERENT account, "user" — created fresh by docker-entrypoint.sh
# at container start from CONTAINER_UID/CONTAINER_GID (== the bastion's env
# vars, passed through as BOS_UID/BOS_GID), so it matches the host user and
# bind-mounted files don't end up owned by a foreign uid. Since CONTAINER_UID
# commonly defaults to 1000 (the host's first non-root user), "node" at 1000
# would collide with useradd trying to create "user" at that same id —
# renumber "node" out of the way here so 1000 stays free for "user".
RUN groupmod --gid 5000 node && \
    usermod --uid 5000 --gid 5000 node && \
    chown -R 5000:5000 /home/node

# Python tooling lives in a virtualenv, NOT the system interpreter.
# Alpine's system Python is "externally managed" (PEP 668) — bare pip installs
# fail. A venv on PATH makes python/pip/ipython resolve to it transparently.
ENV VIRTUAL_ENV=/opt/venv
RUN python3 -m venv "$VIRTUAL_ENV"
ENV PATH="$VIRTUAL_ENV/bin:$PATH"

# Match the package set from docker/run-command/Dockerfile so local-backend
# run_command behaves identically to the Docker-backend sandbox.
#
# `uv` and `ruamel.yaml` are here for METHOD PACKS, not for BOS itself
# (048 FR-025). BMAD v6 ships ~5,200 lines of Python and 75 of its files shell
# out to `uv run` against scripts installed at `{project-root}/_bmad/scripts/`.
#
# `uv` INSTALLS NOTHING here — every one of those scripts declares only
# `requires-python` in its PEP 723 block, so uv is pinning an interpreter, and
# node:trixie's Python 3.13 already satisfies `>=3.11`. It is carried so those 75
# files run VERBATIM: the alternative is rewriting `uv run` -> `python3` across
# all of them, which forks the skills' text and has to be re-applied on every
# upstream release — the drift 048's amended FR-010 exists to end.
#
# `ruamel.yaml` is the single third-party dependency in the whole of BMAD's
# Python: `bmad-sprint-planning/scripts/sprint_plan.py` declares it. Everything
# else is stdlib, verified by running it.
#
# Python itself is NOT new here — this venv already carries six packages for
# run_command skills. What a missing `uv` would cost: `resolve_customization.py`
# documents a fallback, but `memlog.py` explicitly has none ("All writes go
# through the shared script, never by hand"), so it is a silently broken run log
# rather than degraded operation.
#
# markitdown is PINNED, which the rest of this list is not. Its PDF converter
# routes the WHOLE document through pdfplumber as soon as a single page looks
# like a table, and pdfplumber infers word breaks from glyph geometry, so prose
# comes back fused ("Wedescribethearchitectureandablationsof"). The plugin
# installed just below corrects that, and it imports two private names from
# markitdown to avoid vendoring 400 lines of its heuristics — so an unpinned
# upgrade could break the import. markitdown only WARNS when a plugin fails to
# load, so that break would silently restore the fused output rather than fail.
RUN pip install --no-cache-dir \
    ipython \
    "markitdown[all]==0.1.8" \
    Pillow \
    python-pptx \
    python-docx \
    jq \
    uv \
    ruamel.yaml

# Per-page PDF extractor routing (see the plugin's README for the upstream
# regression). Plugins are opt-in on markitdown's CLI: `file_to_markdown`
# passes `-p`, without which this is installed but inert.
# Copied on its own, ahead of `COPY . .`, so editing BOS source does not
# invalidate the layer. Shared verbatim with docker/run-command/Dockerfile —
# one copy of the source, so the two images cannot drift.
COPY docker/run-command/markitdown-pdf-plugin /tmp/markitdown-pdf-plugin
RUN pip install --no-cache-dir /tmp/markitdown-pdf-plugin && rm -rf /tmp/markitdown-pdf-plugin

# pptxgenjs is a Node package (used by run_command skills for pptx generation).
# Make it resolvable from /workspace scripts via NODE_PATH.
RUN npm install -g pptxgenjs docx xlsx-populate
ENV NODE_PATH=/usr/local/lib/node_modules

# bos-vfs-link: the one privileged helper. It lets the non-root "user" process
# link a Command Execution mount (e.g. /Documents) to its VFS folder for the
# local-backend run_command — and nothing else: only <link_parent>/<name>, only
# over nothing or an existing VFS link, only to an existing directory inside the
# VFS roots docker-entrypoint.sh writes to /usr/local/etc/bos-vfs-link.conf at
# every start. Anything the agent runs can call it through sudo, so it trusts
# neither argument (docker/bos-vfs-link/bos-vfs-link and its test,
# tests/assistant/run-command-vfs-link-helper.test.ts). Root-owned, 755.
COPY docker/bos-vfs-link/bos-vfs-link /usr/local/bin/bos-vfs-link
RUN chown root:root /usr/local/bin/bos-vfs-link && chmod 755 /usr/local/bin/bos-vfs-link

# Allow the "user" account (created at runtime by docker-entrypoint.sh) to call
# bos-vfs-link as root without a password (narrow scope). The rule is name-based —
# sudoers doesn't need "user" to exist yet at build time, only by the time it's invoked.
RUN echo "user ALL=(root) NOPASSWD: /usr/local/bin/bos-vfs-link" > /etc/sudoers.d/bos-vfs-link \
    && chmod 440 /etc/sudoers.d/bos-vfs-link

WORKDIR /app

# Copy source (node_modules excluded by .dockerignore)
COPY . .

# Install mcp-proxy
#RUN pipx install mcp-proxy

# Install Claude Code and OpenCode CLIs globally
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code,opencode-ai
RUN npm install -g @anthropic-ai/claude-code opencode-ai
RUN npm install -g @googleworkspace/cli

ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright-browsers
RUN npx playwright install --force chrome
# This container has no CAP_SYS_ADMIN and no seccomp override for Chromium's
# sandbox, which therefore cannot start here: browser automation launches it
# with --no-sandbox ONLY where this says so (src/lib/automation/playwright-mcp.ts).
# The container is the boundary here; everywhere else the sandbox stays on.
ENV BOS_CHROMIUM_NO_SANDBOX=1

COPY docker-entrypoint.sh /docker-entrypoint.sh
RUN chmod +x /docker-entrypoint.sh

EXPOSE 8090

# Report whether BOS is actually SERVING, not merely whether the container is up.
# The Supervisor is PID 1, so it survives the death of the base Next.js server —
# without this, a container with a dead base server still shows as "Up" and
# nothing outside it notices (that hid a production outage for 10 hours).
# /__supervisor/health probes base and returns {ok:false} when it isn't serving.
# start-period is generous: a cold first start runs npm install AND a full
# `next build` before base can answer.
HEALTHCHECK --interval=30s --timeout=10s --start-period=900s --retries=3 \
  CMD node -e "require('http').get({host:'127.0.0.1',port:8090,path:'/__supervisor/health',timeout:8000},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{try{process.exit(JSON.parse(b).ok?0:1)}catch(e){process.exit(1)}})}).on('error',()=>process.exit(1)).on('timeout',function(){this.destroy();process.exit(1)})"

# BOS_DATA_DIR is set by the bastion when spawning containers (/app/data).
# The Supervisor listens on 8090.
ENTRYPOINT ["/docker-entrypoint.sh"]
CMD ["node", "tools/supervisor/supervisor.mjs"]
