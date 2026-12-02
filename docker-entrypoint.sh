#!/bin/sh
set -e

# ── Create "user" from CONTAINER_UID/CONTAINER_GID ──────────────────────────
# Arrives here as BOS_UID/BOS_GID — the bastion's own CONTAINER_UID/CONTAINER_GID,
# translated when it spawns this container. BOS runs as this account (not root,
# not the image's built-in "node") so files it writes to bind-mounted
# directories (data/) match the host user's uid/gid, avoiding permission
# conflicts. Defaults to 1000 (matching the bastion's own default) if unset,
# e.g. when running this image outside the bastion.
BOS_UID="${BOS_UID:-1000}"
BOS_GID="${BOS_GID:-1000}"

# ── Root never follows a link the user planted ───────────────────────────────
# Everything below runs as root, and "user" owns the data mount: anything BOS
# runs can replace a directory there with a symlink and restart the instance.
# A plain `chown` follows its target, so `ln -s /etc /app/data/vfs` once handed
# /etc to "user" at the next start (tests/bastion/docker-entrypoint-symlinks.test.ts).
# `chown -R` (GNU, -P by default) does not follow the name it is given, but it
# does resolve every directory ABOVE that name. So a directory root creates or
# chowns under the data mount must be a real directory at every level below
# the mount: a link there is refused, and the container does not start — the
# same fatal-misconfiguration rule as a data mount BOS cannot write to.
refuse_link() {
  if [ -L "$1" ]; then
    echo "[bos] refusing to start: $1 is a symbolic link — the entrypoint runs as root and will not chown or create anything through it. Replace it with a real directory." >&2
    exit 1
  fi
}
# Idempotent: a plain `docker start` on an already-provisioned container reuses
# its existing writable layer — /etc/passwd and /etc/group persist across
# stop/start, unlike a full destroy+recreate which gets a fresh one — so "user"
# may already exist from a prior start. Skip re-creating it in that case rather
# than letting groupadd/useradd's "already exists" exit codes trip `set -e`.
# Previously this forced every plain restart into the bastion's expensive
# recreate-container fallback (fresh chown -R + npm install) instead of a cheap
# start, since the container never got far enough to reuse its existing state.
if ! getent group user >/dev/null 2>&1; then
  groupadd --gid "$BOS_GID" user
fi
if ! id user >/dev/null 2>&1; then
  useradd --uid "$BOS_UID" --gid "$BOS_GID" --shell /bin/sh --home /home/user --create-home user
fi

# Allow "user" to call bos-vfs-link as root without a password (narrow scope) —
# the Dockerfile's sudoers rule targets "user" by name; it just needs the
# account to exist by the time anything invokes sudo.

# Fix ownership of writable volumes/directories now that "user" exists.
#
# /app is the bind-mounted git checkout. The bastion's git work on it (clone,
# fetch, reset) runs in a sandbox as BOS_UID:BOS_GID, so it leaves nothing
# root-owned — but checkouts that older bastions updated as root may still hold
# root-owned files, so the whole tree is still chowned on every start (`-R`
# never follows a link; node_modules is a separate Docker volume so this only
# traverses the source tree and is fast).
chown -R user:user /app

NM_OWNER=$(stat -c '%u' /app/node_modules 2>/dev/null || echo "0")
if [ "$NM_OWNER" != "$BOS_UID" ]; then
  chown -R user:user /app/node_modules
fi

DATA_OWNER=$(stat -c '%u' /app/data 2>/dev/null || echo "0")
if [ "$DATA_OWNER" != "$BOS_UID" ]; then
  chown -R user:user /app/data
fi

chown user:user /home/user

# ── bos-vfs-link's roots ─────────────────────────────────────────────────────
# The privileged helper (Dockerfile) links a Command Execution mount only to a
# folder inside these roots, read from this root-owned file — written here, as
# root, from THIS container's env at every start, so it always names the data
# dir BOS actually runs on. No BOS_DATA_DIR → no file → the helper refuses
# everything. The link parent is "/": every mount Settings makes is /<folder>.
# A preview's clone is <BOS_DATA_CLONES>/bos/<branch>/vfs
# (tools/supervisor/lib/config.mjs).
# BOS_VFS_LINK_CONF moves the file only for the entrypoint's own test (it runs
# this script unprivileged); the helper itself, as root, reads only the default.
VFS_LINK_CONF="${BOS_VFS_LINK_CONF:-/usr/local/etc/bos-vfs-link.conf}"
rm -f "$VFS_LINK_CONF"
if [ -n "$BOS_DATA_DIR" ]; then
  mkdir -p "$(dirname "$VFS_LINK_CONF")"
  {
    echo "# Written by docker-entrypoint.sh at container start; read by bos-vfs-link."
    echo "link_parent /"
    echo "vfs_root ${BOS_DATA_DIR%/}/vfs"
    if [ -n "$BOS_DATA_CLONES" ]; then echo "clone_root ${BOS_DATA_CLONES%/}/bos"; fi
  } > "$VFS_LINK_CONF"
  chown root:root "$VFS_LINK_CONF"
  chmod 644 "$VFS_LINK_CONF"
fi

# ── VFS symlinks for local-backend run_command ───────────────────────────────
# Create default VFS symlinks as root (before gosu drop) so run_command's local
# backend can write to /workspace and /Documents inside the BOS container.
# Runtime config changes are handled via sudo bos-vfs-link from the "user" process.
if [ -n "$BOS_DATA_DIR" ]; then
  # The VFS ROOT itself, not just the leaves below it: `mkdir -p .../vfs/<dir>`
  # runs as root here, and the `chown -R /app/data` above has already been and
  # gone (and is skipped entirely once /app/data's own owner matches BOS_UID),
  # so without this the vfs/ directory stays root-owned forever and ensureVfs()
  # in src/os/vfs.ts dies with EACCES creating Pictures/Desktop inside it.
  # Unconditional, so it also repairs containers provisioned before this fix.
  # BOS_DATA_DIR is the bind mount itself (the bastion's, not the user's to
  # replace); vfs/ and its leaves are the user's, so each is checked before
  # root touches it, and `chown -h` acts on the name, never a link's target.
  refuse_link "$BOS_DATA_DIR/vfs"
  mkdir -p "$BOS_DATA_DIR/vfs"
  chown -h user:user "$BOS_DATA_DIR" "$BOS_DATA_DIR/vfs"
  for _dir in workspace Documents; do
    _target="$BOS_DATA_DIR/vfs/$_dir"
    _link="/$_dir"
    # No `|| true` on these two: a data mount BOS cannot write to is a fatal
    # misconfiguration, and swallowing it is what hid this bug in the first
    # place — the container came up "healthy" with a broken VFS.
    refuse_link "$_target"
    mkdir -p "$_target"
    chown -R user:user "$_target"
    # Only create/update if the path doesn't already exist as a non-symlink.
    if [ ! -e "$_link" ] || [ -L "$_link" ]; then
      ln -sfn "$_target" "$_link" 2>/dev/null || true
    fi
  done
fi

# ── npm install + main process (as user) ─────────────────────────────────────
echo "[bos] running npm install (uid=$BOS_UID gid=$BOS_GID)..."
gosu user npm install

exec gosu user "$@"
