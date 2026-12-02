import { promises as fs } from "node:fs";
import path from "node:path";
import { CANONICAL_DATA } from "./config.mjs";
import { git, isAncestorOf } from "./gitutil.mjs";
import { state } from "./state.mjs";
import { log, slog } from "./log.mjs";
import { isGitAuthFailure, resolveRemoteTokenFresh } from "./git-auth.mjs";
import { buildGitCredential } from "./secrets.mjs";

// Matches src/lib/gitops/filesystems.ts's SOURCE_FS_ID. The Supervisor is a
// separate, unbundled process with no import access to src/lib, so this is a
// literal duplicate of that constant's value, not a shared import — keep them
// in sync by hand if the source filesystem's id ever changes.
const CODE_FS_ID = "bos-src";

// Push `branch` to `remote`, recovering from a non-fast-forward rejection
// caused by BrowserOS's own checkout being shallow — Dokploy re-clones
// `code/` with `--depth 1` on every redeploy (docs/dev/deployment.md), which
// leaves git unable to prove the local branch descends from the remote's
// even when nothing really conflicts. Mirrors the recovery the per-remote
// "Push" button performs (src/app/api/git-remotes/route.ts): unshallow,
// fetch, then retry once a genuine (non-diverged) fast-forward is confirmed
// possible. Deliberately does NOT rebase or force-push on a real divergence
// — this path also runs unattended (auto-push-on-promote), so it throws a
// clear, actionable error instead of guessing; the per-remote "Push" button
// is where a human resolves that (rebase-then-retry, or an explicit
// force-push).
export async function pushWithRecovery(repoPath, remote, branch, { extraArgs = [], credArgs = [], env } = {}) {
  const attemptPush = () => git([...credArgs, "push", ...extraArgs, "--", remote, branch], repoPath, env);
  try {
    await attemptPush();
    return;
  } catch (e) {
    const msg = e?.message || String(e);
    if (isGitAuthFailure(msg)) throw e;

    let shallow = false;
    try {
      shallow = (await git(["rev-parse", "--is-shallow-repository"], repoPath)) === "true";
    } catch (e) {
      // Can't determine shallow-ness — proceed as if not shallow; the
      // fetch below still runs and the merge-base checks after it are what
      // actually decide whether recovery is possible.
      slog("warn", "push", `could not determine shallow-ness of ${repoPath}, assuming not shallow: ${e?.message || e}`);
    }
    if (shallow) await git([...credArgs, "fetch", "--unshallow", "--", remote], repoPath, env).catch((e2) => slog("warn", "push", `unshallow fetch failed: ${e2?.message || e2}`));
    await git([...credArgs, "fetch", "--", remote, branch], repoPath, env).catch((e2) => slog("warn", "push", `fetch ${remote}/${branch} failed: ${e2?.message || e2}`));

    let mergeBase;
    try {
      mergeBase = await git(["merge-base", "HEAD", `${remote}/${branch}`], repoPath);
    } catch {
      throw new Error(`push to ${remote}/${branch} rejected and no shared history was found even after unshallowing — refusing to guess; resolve manually via Settings → Versions → Git Remotes. Original error: ${msg}`);
    }
    if (!mergeBase) {
      throw new Error(`push to ${remote}/${branch} rejected and no shared history was found even after unshallowing — refusing to guess; resolve manually via Settings → Versions → Git Remotes. Original error: ${msg}`);
    }
    // BEHIND is not DIVERGED. When local is an ancestor of the remote, every
    // commit it has is already published and there is nothing to push — git
    // rejects the push only because it would rewind the remote. Reporting that
    // as "genuinely diverged" sent a user hunting for a conflict that did not
    // exist (prod user-specs, 2026-10-16). It is not a failure, but it is not a
    // silent success either: the caller is told the remote was already ahead.
    if (await isAncestorOf(repoPath, "HEAD", `${remote}/${branch}`)) {
      slog("info", "push", `${repoPath}: ${branch} is behind ${remote}/${branch} — the remote already has every local commit; nothing to push`);
      return { upToDate: true };
    }
    let canFastForward = false;
    try {
      await git(["merge-base", "--is-ancestor", `${remote}/${branch}`, "HEAD"], repoPath);
      canFastForward = true;
    } catch (e) {
      // "not an ancestor" (genuine divergence) is the expected shape of this
      // failure and is handled below (throws a clear divergence error) — but
      // log it too, since an unrelated failure (git itself erroring) would
      // otherwise be indistinguishable from a real divergence in the logs.
      slog("warn", "push", `is-ancestor check for ${remote}/${branch} failed: ${e?.message || e}`);
      canFastForward = false;
    }
    if (!canFastForward) {
      throw new Error(`push to ${remote}/${branch} rejected: local and the remote have genuinely diverged (not just a shallow-history artifact) — resolve via Settings → Versions → Git Remotes, which can rebase or force-push. Original error: ${msg}`);
    }
    await attemptPush();
  }
}

// Push base's `branch` to `origin` via base's own /api/git-remotes push
// action, rather than a bare `git push` here. That route resolves
// OAuth/token credentials through BOS's git-credential-helper — credentials
// the Supervisor (a separate, unbundled Node process with no access to
// src/lib/... or the SecretsStore) has no way to supply itself. A bare `git
// push origin ...` run from here carries no credentials at all and fails
// immediately with "could not read Username for '<host>'" the moment origin
// needs auth — i.e. always, for any HTTPS remote without a cached
// system-level credential.
async function pushOriginViaBaseApi(branch) {
  if (!state.base || state.base.state !== "ready") throw new Error("Base is not ready — cannot push to origin yet");
  const res = await fetch(`http://127.0.0.1:${state.base.port}/api/git-remotes`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "push", name: "origin", branch }),
  });
  const respBody = await res.json().catch(() => ({}));
  const errMsg = typeof respBody?.error === "string" ? respBody.error : respBody?.error?.message;
  if (!res.ok || errMsg) throw new Error(errMsg || `push to origin/${branch} failed with HTTP ${res.status}`);
  if (respBody.rebaseConflict) {
    throw new Error(respBody.message || `push to origin/${branch}: local and remote have diverged and automatic rebase conflicted — resolve via Settings → Versions → Git Remotes`);
  }
  if (respBody.unrelatedHistory) {
    throw new Error(respBody.message || `push to origin/${branch}: no shared history with the remote`);
  }
}

export async function pushNow() {
  await pushOriginViaBaseApi(state.baseBranch);
  return { pushed: state.baseBranch };
}

/** Every configured remote belonging to `filesystemId`.
 *
 *  Remote NAMES are not scoping — every filesystem's remote is conventionally
 *  named "origin" (each repo has exactly one push target), so filtering by name
 *  would (and previously did) exclude every real remote in a typical
 *  deployment. A config with no `filesystem` tag at all is a legacy entry that
 *  belongs to the BOS source checkout (mirrors belongsToFilesystem in
 *  src/app/api/git-remotes/route.ts). */
async function remotesForFilesystem(filesystemId) {
  const configPath = path.join(CANONICAL_DATA, "config", "git-remotes.json");
  let configs;
  try {
    configs = JSON.parse(await fs.readFile(configPath, "utf8"));
  } catch (e) {
    // ENOENT is an EXPECTED ABSENCE — a deployment that has configured no
    // remote at all — and means "none", which is a complete and honest answer.
    // Anything else (a permissions problem, malformed JSON) means "could not
    // check", and reporting that as "none" would tell a user their merge was
    // deliberately local when in fact BOS failed to read its own config.
    if (e?.code === "ENOENT") return [];
    slog("warn", "push", `reading git-remotes.json (${configPath}) failed: ${e?.message || e}`);
    return null;
  }
  return (Array.isArray(configs) ? configs : []).filter((r) => (r.filesystem ?? CODE_FS_ID) === filesystemId);
}

/** Push `branch` to each of `remotes`, serially. ONE push loop, whatever
 *  selected the remotes.
 *
 *  Resolves each remote's credential itself — the Supervisor decrypts
 *  secrets.json directly (see secrets.mjs's own doc comment) rather than
 *  delegating through base's API, so this still works even when base isn't
 *  running — and does it through `resolveRemoteTokenFresh` (053 FR-008c), which REFRESHES an
 *  expiring OAuth token. It used to call `resolveRemoteToken`, which does not:
 *  a GitLab token lives about two hours, so an unattended push an hour and a
 *  half after the last refresh failed with an auth error that no amount of
 *  retrying could fix, while the authenticated FETCH beside it (which had the
 *  refresh-aware wrapper) worked.
 *
 *  Errors are recorded (never just logged) but do not stop other pushes. */
async function pushToRemotes(repoPath, branch, remotes, logComponent) {
  const results = [];
  for (const remote of remotes) {
    try {
      const { credArgs, env } = await credentialFor(remote);
      const pushed = await pushWithRecovery(repoPath, remote.name, branch, { extraArgs: ["--follow-tags"], credArgs, env });
      if (pushed?.upToDate) {
        results.push({ remoteName: remote.name, status: "success", upToDate: true });
        log(`push to ${remote.name} (${branch}): nothing to push — ${remote.name} already has every local commit`);
      } else {
        results.push({ remoteName: remote.name, status: "success" });
        log(`push to ${remote.name} (${branch}): success`);
      }
    } catch (e) {
      const msg = e.message || String(e);
      results.push({ remoteName: remote.name, status: "failed", error: msg });
      slog("warn", logComponent, `push to ${remote.name} failed: ${msg}`);
    }
  }
  return results;
}

/** git args/env carrying `remote`'s credential (none when it has no token). */
async function credentialFor(remote) {
  const resolved = await resolveRemoteTokenFresh(CANONICAL_DATA, remote.name, remote.authType, remote.provider);
  if (!resolved?.token) return { credArgs: [], env: undefined };
  const cred = buildGitCredential(CANONICAL_DATA, resolved.token);
  return { credArgs: cred.args, env: cred.env };
}

/**
 * Bring `branch` up to date with the autoPush remote of `filesystemId` before a
 * promote merges into it — FAST-FORWARD ONLY.
 *
 * The code base is synced with origin before every promote (promote.mjs); a
 * coupled repo's base was not, so a promote merged onto whatever the canonical
 * checkout last saw. When another clone of the same remote had pushed (the two
 * spec stores share one repository), the merge created a real divergence and
 * the auto-push that follows could never succeed (prod user-specs, 2026-10-16).
 *
 * Synced from the SAME remote that push will target. Never rebases, merges or
 * resets: a base that has commits the remote lacks is left alone ("ahead" —
 * the push publishes them; "diverged" — a human reconciles it).
 *
 * Returns { status: "none" } when nothing would be pushed anyway, else
 * { status: "current" | "ahead" | "fast-forwarded" | "diverged", remote },
 * or { status: "failed", remote?, error } — never throws.
 */
export async function fastForwardFromAutoPushRemote(repoPath, branch, filesystemId, { checkedOut }) {
  const all = await remotesForFilesystem(filesystemId);
  if (all === null) return { status: "failed", error: "could not read the git-remotes configuration" };
  const remote = all.find((r) => r.autoPush);
  if (!remote) return { status: "none" };
  try {
    const { credArgs, env } = await credentialFor(remote);
    await git([...credArgs, "fetch", "--", remote.name, branch], repoPath, env);
    const local = await git(["rev-parse", `refs/heads/${branch}`], repoPath);
    const upstream = await git(["rev-parse", `${remote.name}/${branch}`], repoPath);
    if (local === upstream) return { status: "current", remote: remote.name };
    if (await isAncestorOf(repoPath, upstream, local)) return { status: "ahead", remote: remote.name };
    if (!(await isAncestorOf(repoPath, local, upstream))) return { status: "diverged", remote: remote.name };
    if (checkedOut) await git(["merge", "--ff-only", upstream], repoPath);
    else await git(["update-ref", `refs/heads/${branch}`, upstream, local], repoPath);
    return { status: "fast-forwarded", remote: remote.name, from: local, to: upstream };
  } catch (e) {
    return { status: "failed", remote: remote.name, error: e?.message || String(e) };
  }
}

// Auto-push: for each remote belonging to `filesystemId` with autoPush ENABLED,
// push `branch`. This is the UNATTENDED path — it runs as a side effect of a
// promote, which is why the preference gates it.
export async function runAutoPush(repoPath, branch, filesystemId) {
  const all = await remotesForFilesystem(filesystemId);
  const remotes = (all ?? []).filter((r) => r.autoPush);
  if (!remotes.length) return [];
  return pushToRemotes(repoPath, branch, remotes, "promote");
}

/**
 * Push a PROJECT's branch, regardless of the auto-push preference (053 FR-005d).
 *
 * `autoPush` governs unattended pushes. Merging a project branch is not one: the
 * user asked for the work to be delivered, and 050 FR-001a recorded a credential
 * at registration precisely so BOS could deliver it. Every repository 050
 * registers is written with `autoPush: false`, so gating this on the preference
 * meant a merge pushed NOTHING, for every project, always.
 *
 * Returns ONE of three states, never collapsing two of them into an empty array:
 *
 *   { status: "pushed", remote }           it is on the remote
 *   { status: "none",   reason }            there is no remote to push to
 *   { status: "failed", remote, error }     there is one and it did not take
 *
 * That distinction is the whole requirement. `runAutoPush` answers `[]` both
 * when nothing is configured and when nothing is enabled, and a caller that
 * reads "no warnings" as "delivered" reports a half-finished operation as a
 * success — the specific failure the promote path already has history with.
 */
export async function pushProjectBranch(repoPath, branch, filesystemId) {
  const remotes = await remotesForFilesystem(filesystemId);
  if (remotes === null) {
    return { status: "failed", error: "could not read the git-remotes configuration, so the push was not attempted" };
  }
  if (!remotes.length) {
    return { status: "none", reason: `no remote is configured for "${filesystemId}", so the merge is local only` };
  }
  const [result] = await pushToRemotes(repoPath, branch, remotes.slice(0, 1), "workspace");
  return result.status === "success"
    ? { status: "pushed", remote: result.remoteName }
    : { status: "failed", remote: result.remoteName, error: result.error };
}

// Push the just-promoted base branch to every autoPush-enabled remote
// configured for the code repo (CODE_FS_ID). Never throws — a push failure
// must not undo an already-successful promote — but every outcome is both
// logged and returned (via runAutoPush) so the caller (and ultimately the
// UI) can report "promoted, but push to X failed: <reason>" instead of a
// false all-clear.
export async function pushPromotedBase(repoPath, branch) {
  return runAutoPush(repoPath, branch, CODE_FS_ID);
}
