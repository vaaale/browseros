import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import * as specfs from "@/lib/dev/spec-fs";
import { getProject } from "@/lib/specs/projects";
import { isValidFeatureBranch, BRANCH_PREFIXES } from "@/lib/agent/feature-branch";
import { setConversationActiveFeatureBranch } from "@/lib/assistant/conversation-store";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";

// `gitlab_start_feature` — the NON-INTERACTIVE counterpart to
// `dev_branch_request` (002-gitlab-integration R8, FR-023/FR-024,
// contracts/gitlab-start-feature.md).
//
// ── Why this tool exists at all ─────────────────────────────────────────────
//
// `dev_branch_request` is a FRONTEND elicitation: it renders a card and waits
// for the user to confirm a name. The GitLab agent runs headless (the triage
// dispatcher → `runSubAgent` → `runLocalHeadless`), where
// `awaitFrontendResult` is hard-wired to `{ kind: "timeout" }` — so a headless
// agent cannot create an ordinary feature branch by any existing route. This
// closes that gap, and only that gap: same naming standard, same binding
// mechanism, same lazy git ref. It is not a GitLab-shaped special case; it is
// the branch-creation path a run with no browser has always been missing.
//
// ── Why the AGENT calls it, rather than the dispatcher pre-binding ──────────
//
// The `gitlab.issue.noted` hook carries the issue's current labels, so the
// dispatcher can see the issue is sitting at a human-waiting gate. What it
// cannot see is the human's INTENT: "looks good" and "looks wrong" are the
// same shape on the wire, and telling them apart is a semantic read (FR-027)
// that only the model can make. A dispatcher that bound a branch on every
// gate-state note would burn a feature number for every piece of feedback and
// collide with itself on the eventual approval. So the dispatcher supplies the
// CONVERSATION and the agent supplies the DECISION.
//
// ── The mid-run bind (ADR-14, the linchpin) ─────────────────────────────────
//
// `getConversationActiveFeatureBranch` is an UNCACHED read of the conversation
// file, and `file_*` / `dev_delegate` resolve the branch through it on EVERY
// call — there is no run-scoped snapshot. So binding a branch to the
// conversation a run is already on is picked up by that run's very next spec
// write. That is the whole mechanism, and it is pinned by
// `__tests__/gitlab-feature-branch.test.ts`, which drives a real `file_write`
// before and after the bind.
//
// ── Cycle discipline ────────────────────────────────────────────────────────
//
// This module imports ONLY pure/spec/conversation helpers. It must never
// import the GitLab integration's `dispatch.ts` or the sub-agent runner: both
// reach the tool registry, and the registry statically imports this file. The
// tool knows nothing about GitLab beyond its name.

/** v1 is bos-core features only (FR-029). A marketplace-item feature has a
 *  different delivery mechanism (`app_build`, no BOS feature branch) and would
 *  need its own tool rather than a store parameter here. */
const STORE_ID = "user-specs";

/** How many times to re-read the project and take the next number when the one
 *  just computed turns out to be taken. A handful: the only thing that can
 *  make this loop is a second approval landing in the same project in the
 *  milliseconds between the scan and the bind, and each retry re-reads. */
const MAX_ALLOCATION_ATTEMPTS = 5;

/** The spec-kit numbering rule, scoped to a PROJECT (numbering resets per
 *  Project, not per store).
 *
 *  Deliberately WIDER than `pipeline.ts`'s `nextFeatureId`, which takes its max
 *  over finished feature LEAVES (directories that already contain the method's
 *  leaf marker). That is the right rule for a user picking a number in Build
 *  Studio, and the wrong one here: the collision this has to survive is a
 *  concurrently-approved issue whose branch exists and whose spec.md has not
 *  landed yet, which is precisely a numbered directory with no leaf marker in
 *  it. Counting every numbered directory hands out the next free number in
 *  both cases.
 */
function nextNumber(entries: readonly specfs.SpecEntry[]): number {
  let max = 0;
  for (const entry of entries) {
    if (entry.type !== "dir") continue;
    const m = entry.name.match(/^(\d+)/);
    if (m) max = Math.max(max, parseInt(m[1], 10));
  }
  return max + 1;
}

/** `slug` is the agent's, so it is validated rather than repaired: silently
 *  rewriting it would hand back a branch whose name does not match the feature
 *  the agent is about to write, and the agent would go on quoting its own. */
function validateSlug(raw: unknown): string {
  const slug = String(raw ?? "").trim();
  if (!slug) throw new Error("slug is required — a kebab-case feature slug, e.g. \"log-viewer-filter\".");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error(
      `Invalid slug "${slug}": use lowercase kebab-case (letters, digits and single dashes), e.g. "log-viewer-filter".`,
    );
  }
  return slug;
}

/**
 * Where the feature's artifacts live, as a VFS path the `file_*` tools take.
 * Returned so the agent writes to the exact directory the branch will carry —
 * the branch artifacts are the source of truth (FR-030), and an agent guessing
 * the path would put them somewhere Build Studio does not look.
 */
function featurePathFor(projectId: string, featureId: string): string {
  return `/Specs/${STORE_ID}/${projectId}/${featureId}`;
}

export function gitlabFeatureBranchTools(): Record<string, AssistantTool> {
  return {
    gitlab_start_feature: serverTool(
      "gitlab_start_feature",
      "Create the feature branch for an approved GitLab issue and make it this conversation's active branch, " +
        "so your following file_* writes and dev_delegate land on it. Returns the branch name and the spec-store " +
        "path to write the feature's artifacts to — use what it returns, never a name you guessed. " +
        "Call it ONCE, after you have judged a human's comment to be an APPROVAL; calling it again for the same " +
        "issue returns the branch already bound. Do not call it for feedback. It does not promote or merge.",
      schema(
        {
          project: p.str('The user-specs project the feature belongs in, e.g. "integrations".'),
          slug: p.str('A kebab-case slug for the feature, e.g. "log-viewer-filter". The number is added for you.'),
        },
        ["project", "slug"],
      ),
      async (input, ctx) => {
        const conversationId = ctx.conversationId?.trim();
        if (!conversationId) {
          // A branch bound to "" would go nowhere: every later `file_*` call
          // resolves the branch from this same id, so the tool would report
          // success and the run would then be unable to write a single file.
          throw new Error(
            "This run has no conversation, so there is nothing to bind a feature branch to. " +
              "gitlab_start_feature is only usable on a conversation-bound run.",
          );
        }

        const projectId = String(input.project ?? "").trim();
        if (!projectId) throw new Error('project is required — the user-specs project id, e.g. "integrations".');
        const slug = validateSlug(input.slug);

        // ── Idempotency: one issue is one feature ────────────────────────────
        //
        // The ghost conversation is stable per issue and outlives every
        // comment on it, so a branch bound here by an earlier approval is
        // still here now. Re-approval after a revision (or a plain
        // re-dispatch) must reuse it: a second number would strand the
        // artifacts already written to the first branch.
        //
        // Keyed on the BOUND BRANCH rather than re-derived from the slug —
        // the agent may well have reworded the feature between the two
        // approvals, and the branch is what the artifacts actually live on.
        const bound = await getConversationActiveFeatureBranch(conversationId);
        if (bound) {
          const featureId = bound.replace(/^bos\//, "");
          return JSON.stringify({
            branch: bound,
            featureId,
            featurePath: featurePathFor(projectId, featureId),
            store: STORE_ID,
            reused: true,
          });
        }

        const project = await getProject(STORE_ID, projectId);
        if (!project) {
          throw new Error(
            `No project "${projectId}" in the ${STORE_ID} spec store. ` +
              "Call methods_* / list the store to see the projects, and pass one of those ids.",
          );
        }

        const projectPath = `${STORE_ID}/${projectId}`;
        for (let attempt = 1; attempt <= MAX_ALLOCATION_ATTEMPTS; attempt++) {
          // Re-read on every attempt. This IS the write-time re-check: the
          // number is computed from the project as it is at THIS moment, never
          // from a value cached earlier in the run or pre-guessed by the agent.
          const entries = await specfs.listDir(projectPath);
          const featureId = `${String(nextNumber(entries)).padStart(3, "0")}-${slug}`;
          const branch = `bos/${featureId}`;

          // BOS-specific on purpose (053 FR-002): triage writes a spec into
          // `user-specs`, which rides BrowserOS's own branch.
          if (!isValidFeatureBranch(branch, BRANCH_PREFIXES.bos)) {
            // Refused BEFORE anything is bound: a name no worktree could be
            // created for is worse than no branch, because the failure would
            // surface later, at the first spec write, with nothing naming the
            // cause. The agent re-derives a shorter slug and calls again.
            throw new Error(
              `"${branch}" is not a valid feature branch: a branch is at most four dash-separated ` +
                `lowercase segments, and the leading number spends one. Use a shorter slug than "${slug}".`,
            );
          }

          if (entries.some((e) => e.type === "dir" && e.name === featureId)) continue; // taken since the scan — bump

          await setConversationActiveFeatureBranch(conversationId, branch);
          return JSON.stringify({
            branch,
            featureId,
            featurePath: featurePathFor(projectId, featureId),
            store: STORE_ID,
          });
        }

        throw new Error(
          `Could not allocate a free feature number in "${projectPath}" after ${MAX_ALLOCATION_ATTEMPTS} attempts. ` +
            "Another run is allocating in the same project — report this rather than retrying indefinitely.",
        );
      },
    ),
  };
}
