import { isFeatureBranch } from "./gitutil.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { RECONCILE_POLL_MS, BUILD_TIMEOUT_MS } from "./config.mjs";
import { getJson, postJson } from "./reconcile-client.mjs";
import { slog } from "./log.mjs";
import { state } from "./state.mjs";

// Spec reconciliation (093): building a preview of a bos/* branch tells base to
// reconcile its specs against its changes. The Supervisor only builds and
// serves — the reconciliation is an agent run, on base — so this is a NOTICE,
// sent once per build from buildAndStart (the one path every build takes),
// after the candidate is committed and beside the build.
//
// It names the BRANCH and nothing else. Base works out the repositories the
// branch couples — and each one's head, `refs/heads/<branch>` there, where the
// candidate has just been committed — from the branch's scope itself
// (src/lib/specs/reconcile/repos.ts), and refuses a caller's list: a notice
// that named `{ id, root, base, head }` let any caller run git anywhere.
//
// Not awaited by the build, and never fatal to it: a build must not depend on
// base being up (a documented containment — the failure is logged with its
// cause, and base reports the run itself).

/** The notice for preview `v`, or undefined when it is not a preview of a bos/* branch. */
export function noticeFor(v) {
  if (v.role !== "preview" || !isFeatureBranch(v.branch, state.baseBranch)) return undefined;
  return { branch: v.branch };
}

/** Tell base; `{ ok }`, or `{ ok: false, error }` — logged, never thrown. */
export async function notifySpecReconciliation(v) {
  const notice = noticeFor(v);
  if (!notice) return { ok: true, skipped: true };
  try {
    const res = await postJson("/api/specs/reconcile", notice);
    if (res.status !== 200) throw new Error(`base answered ${res.status}: ${res.body?.error ?? "no reason given"}`);
    return { ok: true };
  } catch (e) {
    const error = String(e?.message || e);
    slog("warn", "reconcile", `spec reconciliation of ${v.branch} was not started: ${error}`, { branch: v.branch, versionLabel: v.role });
    return { ok: false, error };
  }
}

/** Join or start the review of the prepared feature, then require a clean result. */
export async function requireSpecReview(branch) {
  const signal = AbortSignal.timeout(BUILD_TIMEOUT_MS);
  const endpoint = "/api/specs/reconcile";
  const read = ({ status, body }) => {
    const review = body?.state;
    if (status !== 200 || review?.branch !== branch || !review.key) {
      throw new Error(body?.error ?? `invalid review response from base (HTTP ${status})`);
    }
    return review;
  };
  try {
    let review = read(await postJson(endpoint, { branch }, signal));
    const key = review.key;
    while (review.state === "reconciling") {
      await delay(RECONCILE_POLL_MS, undefined, { signal });
      review = read(await getJson(`${endpoint}?branch=${encodeURIComponent(branch)}`, signal));
      if (review.key !== key) throw new Error("the reviewed commits changed; retry Promote");
    }
    if (review.state !== "reconciled") throw new Error(review.error ?? "no successful review");
    const categories = [["specUpdates", "spec update"], ["questions", "question"], ["codeFindings", "code finding"]];
    const unresolved = [];
    for (const [key, label] of categories) {
      const count = review.counts?.[key];
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("the reviewer did not return valid finding counts");
      if (count) unresolved.push(`${count} ${label}${count === 1 ? "" : "s"}`);
    }
    if (unresolved.length) throw new Error(`${unresolved.join(", ")}. Open the preview's Specs report, address the findings and retry Promote`);
    return review;
  } catch (err) {
    const reason = signal.aborted ? "timed out waiting for the reviewer" : err.message;
    throw new Error(`promote blocked — spec reconciliation: ${reason}. No candidate changes were promoted.`, { cause: err });
  }
}
