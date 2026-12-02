import "server-only";
import path from "path";

// Root directory for BrowserOS runtime state (VFS, settings, config, memory,
// skills, agents, docs, mcp servers, provider config). Installed items (apps,
// services, hooks) live here too: their content under user-marketplaces/<m>/ (the
// user's own GitFS repos) or a marketplace clone and their install symlinks under system/<type>/<id>.
//
// Configurable via BOS_DATA_DIR so the live-version-control feature
// (specs/005-self-modification/) can run multiple BOS versions: the active version
// uses the canonical data dir, while a previewed candidate is launched with
// BOS_DATA_DIR pointing at an isolated copy-on-write clone. Resolved once at
// module load — each version is its own process with a fixed env.
export function dataDir(): string {
  const override = process.env.BOS_DATA_DIR;
  return override && override.trim() ? override.trim() : path.join(process.cwd(), "data");
}

// The CANONICAL data root: where data that must survive a discarded preview
// lives (conversations, logs, the scheduler's election lock, item data). Every
// Supervisor-managed process — base and each preview — has BOS_CANONICAL_DATA
// set to the one real data dir, while a preview's BOS_DATA_DIR is its own
// copy-on-write clone. Outside the Supervisor it is unset and this is
// dataDir(). Read per call, like dataDir(): one helper, so no module can
// resolve it differently or once at load (057 FR-012).
export function canonicalDataDir(): string {
  const canonical = process.env.BOS_CANONICAL_DATA;
  return canonical && canonical.trim() ? canonical.trim() : dataDir();
}

// Root under which the Supervisor writes a previewed candidate's isolated data
// clone (`<root>/<branch>/…`). Mirrors tools/supervisor/lib/config.mjs's
// CLONES — same env var, same default — because the two processes must agree
// on where clones live.
//
// This is a SEPARATE path from dataDir() on purpose, and in the bastion
// deployment the two are separate bind mounts. That is why the DataFS
// capability probe has to test the pair rather than the data dir alone: a
// hardlink cannot cross a mount, so "can this filesystem hardlink?" is not the
// question the clone layer needs answered.
export function dataClonesDir(): string {
  const override = process.env.BOS_DATA_CLONES;
  return override && override.trim() ? override.trim() : path.join(process.cwd(), "bos-data-clones");
}

// The path the data-isolation capability probe reads the canonical data dir
// THROUGH. Normally dataDir() itself. BOS_CLONE_SOURCE overrides it with a
// second path to the SAME directory so the probe measures the exact
// source→clone-root pair the Supervisor's provisionClone() uses
// (cloneSource() in tools/supervisor/lib/worktree.mjs) — `link(2)` refuses to
// cross a MOUNT, so the answer depends on which path names the source, not
// just on the filesystem.
//
// Without this the probe and the clone layer disagree on exactly the
// deployments the override exists for: on the bastion's single-mount layout
// the Supervisor already produces hardlink clones from /bos/data while a probe
// measuring from /app/data reports "hardlink: no", and the Settings UI then
// offers and recommends the wrong method set. Both sides must read the same
// env var.
//
// It is NOT a second data dir — anything it points at must be the very same
// directory dataDir() names.
export function cloneSource(): string {
  const override = process.env.BOS_CLONE_SOURCE;
  return override && override.trim() ? override.trim() : dataDir();
}
