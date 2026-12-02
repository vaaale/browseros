import "server-only";
import type { AssistantTool } from "../../tools";
import { serverTool, schema, p } from "./util";
import * as specfs from "@/lib/dev/spec-fs";
import { getProject } from "@/lib/specs/projects";
import { getStore, storeContentPath } from "@/lib/specs/stores";
import { ITEM_STORE_PREFIX } from "@/lib/specs/item-stores";
import { getBranchScope, type BranchScope } from "@/lib/specs/branch-scope";
import { ownerOfRemote } from "@/lib/specs/remote-owner";
import { isValidFeatureBranch, BRANCH_PREFIXES, type BranchPrefix } from "@/lib/agent/feature-branch";
import { resolveBranchScope, startFeatureBranch, type ScopeRequest } from "@/lib/agent/start-feature-branch";
import { setConversationActiveFeatureBranch } from "@/lib/assistant/conversation-store";
import { getConversationActiveFeatureBranch } from "@/lib/agent/conversations-server";
import { readIssueOrigin, originUrl } from "@/lib/integrations/services/gitlab/triage/issue-origin";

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
// The dispatcher decides WHETHER a comment approves — an Approver's
// `/approve` (integrations/services/gitlab/triage/approval.ts) — and only such
// a run has this tool in its gate at all (triage/run-tools.ts). What it does
// not decide is WHAT to start: the repository, project and slug, and for a new
// app with several marketplaces the question to ask instead. Those are the
// agent's arguments and this tool's resolution, mid-run. So the dispatcher
// supplies the CONVERSATION and the VERDICT, and the agent the branch request.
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
// one GitLab module it reads, `issue-origin.ts`, imports nothing but the
// conversation store, for exactly this reason.
//
// ── Which repository (071, FR-050–FR-052) ──────────────────────────────────
//
// v1 knew only `user-specs` and recorded NO branch scope, so an issue filed
// against one of the user's marketplaces or registered repositories could not
// be worked on, and every branch it cut coupled whatever "unscoped" meant. It
// now takes the same scope as `dev_branch_request` and goes through the same
// two functions (`resolveBranchScope`, `startFeatureBranch`), deciding in
// order:
//   1. the ISSUE's project — recorded server-side by the dispatcher, matched
//      against the remotes of the user's marketplaces and registered
//      repositories — which an agent-supplied scope may not contradict;
//   2. an existing item's location;
//   3. what is left is a QUESTION: `{ ambiguous }`, no branch. The skill posts
//      the choices on the issue and ends the run; the reply resumes it.

const SCOPES = ["bos-core", "marketplace-item", "repository"] as const;
type ScopeName = (typeof SCOPES)[number];

/** BrowserOS's own features are specified in `user-specs`. */
const BOS_SPEC_STORE = "user-specs";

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

function optional(raw: unknown): string | undefined {
  const v = String(raw ?? "").trim();
  return v || undefined;
}

function assertValidBranch(branch: string, prefix: BranchPrefix, slug: string): void {
  if (isValidFeatureBranch(branch, prefix)) return;
  // Refused BEFORE anything is bound: a name no worktree could be created for
  // is worse than no branch, because the failure would surface later, at the
  // first spec write, with nothing naming the cause. The agent re-derives a
  // shorter slug and calls again.
  throw new Error(
    `"${branch}" is not a valid feature branch: a branch is at most four dash-separated ` +
      `lowercase segments${/\/\d/.test(branch) ? ", and the leading number spends one" : ""}. Use a shorter slug than "${slug}".`,
  );
}

/** The spec store a scope's features are numbered in, and its prefix. An
 *  item has no numbered features — its spec IS the item's (`/Specs/item-<id>`). */
function specStoreOf(scope: BranchScope): string | undefined {
  if (scope.kind === "bos-core") return BOS_SPEC_STORE;
  if (scope.kind === "repository") return scope.repoId;
  return undefined;
}

/**
 * Where the feature's artifacts live, as a VFS path the `file_*` tools take.
 * Returned so the agent writes to the exact directory the branch will carry —
 * the branch artifacts are the source of truth (FR-030), and an agent guessing
 * the path would put them somewhere Build Studio does not look. Composed from
 * the store's own mount (`/Specs/<id>`, or `/Projects/<id>/<offset>` for a
 * registered repository), never by hand.
 */
async function artifactsFor(scope: BranchScope, featureId: string, projectId: string | undefined): Promise<Record<string, string>> {
  if (scope.kind === "marketplace-item") {
    if (!scope.itemId) return {};
    // An app of features (092): the feature folder the branch is for.
    const feature = scope.featureId ? `/${scope.featureId}` : "";
    return { featurePath: `/Specs/${ITEM_STORE_PREFIX}${scope.itemId}${feature}`, ...(scope.featureId ? { featureId: scope.featureId } : {}) };
  }
  const storeId = specStoreOf(scope)!;
  const store = await getStore(storeId);
  if (!store || !projectId) return { store: storeId, featureId };
  return { store: storeId, featureId, featurePath: `${storeContentPath(store)}/${projectId}/${featureId}` };
}

/** An existing app's next feature folder (092), when the app is a project of
 *  features — numbered over every numbered folder in it (`nextNumber`), read on
 *  base: the branch is cut from base, and reading through a branch nobody has
 *  provisioned yet would make headless triage provision one to count folders.
 *  Undefined for an app that is one spec, keeps its work in sections, or has
 *  no specs yet. */
async function appFeatureFor(itemId: string, slug: string): Promise<string | undefined> {
  const storeId = `${ITEM_STORE_PREFIX}${itemId}`;
  const { methodForStore, itemShape } = await import("@/lib/specs/pipeline");
  const entries = await specfs.listDir(storeId);
  // An app with no specs yet starts them with app_spec_create, which lays out
  // its first feature as its method does; nothing to number here.
  if (!entries.length || (await itemShape(storeId, await methodForStore(storeId))) !== "features") return undefined;
  return `${String(nextNumber(entries)).padStart(3, "0")}-${slug}`;
}

/** FR-051 step 1: the scope the ISSUE's own project decides, if it is one of
 *  the user's repositories. */
async function scopeFromIssue(conversationId: string): Promise<{ req: ScopeRequest; why: string } | undefined> {
  const origin = await readIssueOrigin(conversationId);
  if (!origin) return undefined;
  const owner = await ownerOfRemote(originUrl(origin));
  if (owner?.kind === "marketplace") {
    return { req: { scope: "marketplace-item", marketplaceId: owner.id }, why: `the issue is in ${origin.projectPath}, your marketplace "${owner.id}"` };
  }
  if (owner?.kind === "store" && owner.project) {
    return { req: { scope: "repository", repoId: owner.id }, why: `the issue is in ${origin.projectPath}, your registered repository "${owner.id}"` };
  }
  return undefined;
}

/** What to start: the issue's project first, then the agent's arguments. A
 *  supplied scope that contradicts the issue is refused, never obeyed. */
async function requestFor(conversationId: string, input: Record<string, unknown>): Promise<ScopeRequest> {
  const asked = optional(input.scope);
  if (asked && !SCOPES.includes(asked as ScopeName)) {
    throw new Error(`Unknown scope "${asked}". Use one of: ${SCOPES.join(", ")}.`);
  }
  const itemId = optional(input.itemId);
  const marketplaceId = optional(input.marketplaceId);
  const repositoryId = optional(input.repositoryId);

  const fromIssue = await scopeFromIssue(conversationId);
  if (fromIssue) {
    const { req, why } = fromIssue;
    if (asked && asked !== req.scope) {
      throw new Error(`Scope "${asked}" contradicts the issue: ${why}, so its branch is a ${req.scope} branch. Omit scope, or pass "${req.scope}".`);
    }
    if (req.scope === "marketplace-item") {
      if (marketplaceId && marketplaceId !== req.marketplaceId) {
        throw new Error(`marketplaceId "${marketplaceId}" contradicts the issue: ${why}. Omit marketplaceId.`);
      }
      // An itemId living elsewhere is refused by resolveBranchScope, naming where.
      return { ...req, ...(itemId ? { itemId } : {}) };
    }
    if (req.scope === "repository" && repositoryId && repositoryId !== req.repoId) {
      throw new Error(`repositoryId "${repositoryId}" contradicts the issue: ${why}. Omit repositoryId.`);
    }
    return req;
  }

  const scope: ScopeName = (asked as ScopeName | undefined) ?? (itemId || marketplaceId ? "marketplace-item" : repositoryId ? "repository" : "bos-core");
  if (scope === "marketplace-item") return { scope, ...(itemId ? { itemId } : {}), ...(marketplaceId ? { marketplaceId } : {}) };
  if (scope === "repository") {
    if (!repositoryId) throw new Error('scope "repository" needs repositoryId — the registered repository\'s id, as Settings → Repositories lists it.');
    return { scope, repoId: repositoryId };
  }
  return { scope: "bos-core" };
}

/** Allocate `NNN-slug` in `<storeId>/<projectId>`, re-reading on every
 *  attempt. This IS the write-time re-check: the number is computed from the
 *  project as it is at THIS moment, never from a value cached earlier in the
 *  run or pre-guessed by the agent. */
async function allocateNumbered(storeId: string, projectId: string, slug: string, prefix: BranchPrefix): Promise<string | undefined> {
  const projectPath = `${storeId}/${projectId}`;
  for (let attempt = 1; attempt <= MAX_ALLOCATION_ATTEMPTS; attempt++) {
    const entries = await specfs.listDir(projectPath);
    const featureId = `${String(nextNumber(entries)).padStart(3, "0")}-${slug}`;
    assertValidBranch(`${prefix}${featureId}`, prefix, slug);
    if (entries.some((e) => e.type === "dir" && e.name === featureId)) continue; // taken since the scan — bump
    return featureId;
  }
  return undefined;
}

export function gitlabFeatureBranchTools(): Record<string, AssistantTool> {
  return {
    gitlab_start_feature: serverTool(
      "gitlab_start_feature",
      "Create the feature branch for an approved GitLab issue and make it this conversation's active branch, " +
        "so your following file_* writes, dev_delegate and app_build land on it. Returns the branch name and where " +
        "to write the feature's artifacts — use what it returns, never a name you guessed. " +
        "WHICH REPOSITORY is decided from the issue's own project when it is one of the user's marketplaces or " +
        "registered repositories — then pass no scope, or the one it implies. Otherwise pass scope: bos-core " +
        "(BrowserOS itself; needs project), marketplace-item (an app; itemId for an existing one), or repository " +
        "(needs repositoryId and project). If it returns `ambiguous`, NO branch was created: post the choices as a " +
        "comment on the issue asking which, and end the run — the reply resumes it. " +
        "Call it ONCE, in a run your task says is an APPROVAL (BrowserOS decides that; no other run has this tool); " +
        "calling it again for the same issue returns the branch already bound. It does not promote or merge.",
      schema(
        {
          slug: p.str('A kebab-case slug for the feature, e.g. "log-viewer-filter". A spec-store feature gets its number added for you.'),
          scope: p.str('"bos-core", "marketplace-item" or "repository". Omit when the issue\'s project decides it.'),
          project: p.str('The spec project the feature belongs in — for bos-core a user-specs project, e.g. "integrations"; for a repository one of its projects.'),
          itemId: p.str("marketplace-item: the app's id when the feature changes an existing app (app_list lists them)."),
          marketplaceId: p.str("marketplace-item: which of the user's marketplaces a NEW app goes in — only once the user has said."),
          repositoryId: p.str("repository: the registered repository's id."),
        },
        ["slug"],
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
        const slug = validateSlug(input.slug);
        const projectId = optional(input.project);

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
          const scope: BranchScope = (await getBranchScope(bound)) ?? { kind: "bos-core" };
          const featureId = bound.replace(/^[a-z]+\//, "");
          return JSON.stringify({ branch: bound, scope, ...(await artifactsFor(scope, featureId, projectId)), reused: true });
        }

        const resolved = await resolveBranchScope(await requestFor(conversationId, input));
        if (!resolved.ok) {
          if ("error" in resolved) throw new Error(resolved.error);
          // FR-052: a question for the issue, never a guess — and nothing created.
          const choices = resolved.ambiguous.marketplaces.map((m) => ({ id: m.id, label: m.label }));
          return JSON.stringify({
            ambiguous: { choices },
            question: `Which marketplace should this app go in? ${choices.map((c) => `${c.label} (${c.id})`).join(", ")}.`,
            nextStep: "No branch was created. Post the question and these choices as a comment on the issue, and end this run; the reply resumes it — then call gitlab_start_feature again with marketplaceId.",
          });
        }
        let scope = resolved.scope;
        const prefix = scope.kind === "repository" ? BRANCH_PREFIXES.project : BRANCH_PREFIXES.bos;

        let featureId: string;
        const storeId = specStoreOf(scope);
        if (storeId) {
          if (!projectId) throw new Error(`project is required for a ${scope.kind} feature — a project of the ${storeId} spec store, e.g. "integrations".`);
          if (!(await getProject(storeId, projectId))) {
            throw new Error(
              `No project "${projectId}" in the ${storeId} spec store. ` +
                "Call methods_* / list the store to see the projects, and pass one of those ids.",
            );
          }
          const allocated = await allocateNumbered(storeId, projectId, slug, prefix);
          if (!allocated) {
            throw new Error(
              `Could not allocate a free feature number in "${storeId}/${projectId}" after ${MAX_ALLOCATION_ATTEMPTS} attempts. ` +
                "Another run is allocating in the same project — report this rather than retrying indefinitely.",
            );
          }
          featureId = allocated;
        } else {
          // An app's change: the branch is named for it, unnumbered — an item
          // has no feature folders to number.
          assertValidBranch(`${prefix}${slug}`, prefix, slug);
          if (await getBranchScope(`${prefix}${slug}`)) {
            throw new Error(`The branch "${prefix}${slug}" already exists for other work. Use a different slug.`);
          }
          featureId = slug;
          // An existing app that is a project: the feature this is, numbered
          // now and recorded with the branch.
          const appFeature = scope.kind === "marketplace-item" && scope.itemId ? await appFeatureFor(scope.itemId, slug) : undefined;
          if (appFeature && scope.kind === "marketplace-item") scope = { ...scope, featureId: appFeature };
        }

        const started = await startFeatureBranch(featureId, scope);
        if (!started.ok) throw new Error(started.error);
        await setConversationActiveFeatureBranch(conversationId, started.branch);
        return JSON.stringify({
          branch: started.branch,
          scope,
          ...(await artifactsFor(scope, featureId, projectId)),
          ...(resolved.note ? { note: resolved.note } : {}),
          ...(started.warning ? { warning: started.warning } : {}),
        });
      },
    ),
  };
}
