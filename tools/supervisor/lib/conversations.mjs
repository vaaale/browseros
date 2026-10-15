import { promises as fs } from "node:fs";
import path from "node:path";
import { CANONICAL_DATA } from "./config.mjs";
import { slog } from "./log.mjs";
import { state } from "./state.mjs";

// Conversation files live at dataDir()/vfs/Documents/Chats/<id>.json
// (src/os/vfs.ts's CANONICAL_VFS_ROOT — the Chats subtree is always read and
// written against canonical data, base or preview alike).
const CHATS_DIR = path.join(CANONICAL_DATA, "vfs", "Documents", "Chats");

/**
 * Clear `activeFeatureBranch` on every conversation still pointing at a
 * just-promoted (now-deleted) branch.
 *
 * Without this, a conversation left pointing at a branch promote just
 * retired silently recreates a branch of the same name the next time
 * anything resolves its active branch (a dev-harness call, an app install,
 * …) — `_provisionPreview` (preview.mjs) creates one fresh off base when the
 * ref is missing. That reads as "the branch came back" in Settings →
 * Versions, and — before base's home stopped being a feature-branch-shaped
 * path (042-worktree-collision) — could land the resurrected preview on the
 * exact path base itself was still running from.
 *
 * The matching conversations are found by reading their files directly here
 * (read-only, Node built-ins only — the Supervisor does not import src/lib) —
 * but the actual CLEAR is issued through base's own
 * `PATCH /api/assistant/feature-branches`, not a direct file write. Base's
 * agent loop (conversation-store.ts) is the file's real single writer,
 * serialized through its own per-conversation queue; a direct Supervisor
 * write here would be a SECOND, uncoordinated writer of the exact file BOS's
 * own client-vs-agent-loop race was just fixed for (conversations.ts /
 * conversation-store.ts) — racing a live agent turn's own save could revert
 * this clear exactly like that bug, and a plain `fs.writeFile` isn't even
 * atomic (the project's own contract: every store under `data/` must write
 * atomically). Routing through base's API reuses the one place that's
 * actually safe to write this file from, the same way `push.mjs`'s
 * `pushOriginViaBaseApi` reuses base's own git-credential-aware push instead
 * of reimplementing it standalone.
 */
export async function clearActiveFeatureBranch(branch, warnings) {
  let entries;
  try {
    entries = await fs.readdir(CHATS_DIR, { withFileTypes: true });
  } catch (e) {
    if (e?.code !== "ENOENT") {
      const msg = `reading ${CHATS_DIR} failed — activeFeatureBranch was not cleared on any conversation: ${e?.message || e}`;
      slog("error", "promote", msg, { branch });
      if (Array.isArray(warnings)) warnings.push(msg);
    }
    return; // ENOENT: no conversations directory yet — nothing to clear
  }

  const matches = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const file = path.join(CHATS_DIR, entry.name);
    try {
      const parsed = JSON.parse(await fs.readFile(file, "utf8"));
      if (parsed?.activeFeatureBranch === branch && typeof parsed.id === "string" && parsed.id) {
        matches.push(parsed.id);
      }
    } catch (e) {
      const msg = `reading ${entry.name} to check its active branch failed: ${e?.message || e}`;
      slog("warn", "promote", msg, { branch });
      if (Array.isArray(warnings)) warnings.push(msg);
    }
  }
  if (!matches.length) return;

  if (!state.base || state.base.state !== "ready" || !state.base.port) {
    const msg = `base is not ready — could not clear activeFeatureBranch on ${matches.length} conversation(s) still pointing at "${branch}"; it may resurrect this branch the next time one of them resolves its active branch`;
    slog("error", "promote", msg, { branch });
    if (Array.isArray(warnings)) warnings.push(msg);
    return;
  }

  for (const conversationId of matches) {
    try {
      const res = await fetch(`http://127.0.0.1:${state.base.port}/api/assistant/feature-branches`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ conversationId, branch: "" }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body?.ok === false) {
        throw new Error(body?.error || `HTTP ${res.status}`);
      }
    } catch (e) {
      const msg = `clearing activeFeatureBranch on conversation ${conversationId} via base API failed: ${e?.message || e}`;
      slog("warn", "promote", msg, { branch });
      if (Array.isArray(warnings)) warnings.push(msg);
    }
  }
}

/**
 * The agent runs currently in flight on `branch`, asked of base.
 *
 * WHY A MERGE HAS TO ASK (053 FR-005e). Merging deletes the branch and its
 * worktree. Doing that while a delegation is still writing into that worktree
 * produces exactly the half-delivered state FR-005b exists to prevent, and
 * leaves the conversation pointing at a branch that no longer exists. A refusal
 * the user can retry is strictly better than either.
 *
 * Only base can answer: runs live in its memory, keyed by conversation, and the
 * branch is a field on the conversation. The Supervisor can read those files
 * (see `clearActiveFeatureBranch`) but has no idea which runs are live.
 *
 * BASE NOT RUNNING ⇒ NO RUNS, and that is a real answer rather than a guess: a
 * run exists only inside base's process, so if base is not up, nothing is
 * running. A failed REQUEST to a base that IS up is different and is reported —
 * it means the question could not be asked, and a merge that proceeds on an
 * unasked question is the kind of silent assumption this feature exists to end.
 */
export async function activeRunsOnBranch(branch) {
  if (probeOverride) return probeOverride(branch);
  if (!state.base || state.base.state !== "ready" || !state.base.port) return [];
  const res = await fetch(
    `http://127.0.0.1:${state.base.port}/api/assistant/runs?branch=${encodeURIComponent(branch)}`,
  );
  if (!res.ok) throw new Error(`base answered HTTP ${res.status} when asked which runs are on "${branch}"`);
  const body = await res.json();
  return Array.isArray(body?.activeRuns) ? body.activeRuns : [];
}

/** Test seam — the question crosses a process boundary, and a merge's refusal
 *  must be assertable without standing up a base server. */
let probeOverride = null;
export function _setActiveRunProbeForTests(fn) {
  probeOverride = fn;
}
