import { NextRequest, NextResponse } from "next/server";
import { createFeatureBranch, deleteFeatureBranch, currentBranch } from "@/lib/system/git";
import { featureBranchGroups } from "@/lib/agent/feature-branch-groups";
import { normalizeFeatureBranch, BRANCH_PREFIXES } from "@/lib/agent/feature-branch";
import { supervisorEnabled, supervisorWorkspaceBeginOrThrow } from "@/lib/devharness/supervisor";
import { setConversationActiveFeatureBranch } from "@/lib/assistant/conversation-store";
import { setBranchScope, resolveMarketplaceItemId, normalizeItemId, type BranchScope } from "@/lib/specs/branch-scope";
import { logger } from "@/lib/logging/server-logger";

export const dynamic = "force-dynamic";

// The feature branches that EXIST, grouped by the repository holding them
// (053 FR-007).
//
// This used to be `listFeatureBranches()` (refs in BOS's own repo) merged with
// `listDeclaredFeatureBranches()` (every `activeFeatureBranch` ever recorded on
// any conversation) and returned flat. Nothing cleared that pointer when a
// branch was merged or discarded, so the merge resurrected every branch any
// conversation had ever targeted, forever — a picker whose entries mostly do
// not exist is one a user stops reading, and the branch decides where every
// subsequent write lands.
//
// Flat was also wrong on its own terms: `prj/x` in one project and `prj/x` in
// another are unrelated branches in unrelated repositories.
//
// The pending case survives inside the grouping — see featureBranchGroups.
export async function GET() {
  return NextResponse.json({ groups: await featureBranchGroups() });
}

export async function POST(req: NextRequest) {
  let body: { name?: unknown; scope?: unknown; scopeId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const name = typeof body.name === "string" ? body.name : "";
  // WHAT the branch is for, resolved BEFORE the branch exists — and now, before
  // the branch is even NAMED. Validating after creating it meant a refused scope
  // still left a branch behind; naming before resolving meant the prefix could
  // not follow from the scope (053 FR-002), so a project's branch came out
  // `bos/*` and every downstream consumer treated it as BrowserOS's. Nothing is
  // written here; this only decides.
  const scopeKind = typeof body.scope === "string" ? body.scope : "";
  const scopeId = typeof body.scopeId === "string" ? body.scopeId : "";
  let scope: BranchScope | undefined;
  let scopeNote: string | undefined;
  if (scopeKind === "bos-core") scope = { kind: "bos-core" };
  else if (scopeKind === "marketplace-item") {
    // `itemId` stays optional — every marketplace item couples the same two
    // repos, so the picker never had to ask which. It matters for ATTRIBUTION:
    // it is what tells the item being worked on from the ten others sharing
    // user-apps.
    //
    // AN UNKNOWN ID IS NOT AN ERROR. This used to refuse anything not already
    // installed, which made starting a NEW app impossible: the branch has to
    // exist BEFORE the item does — every `app_spec_*` and `app_build` call is
    // refused without one — so `dev_branch_request` for a new app necessarily
    // names something that does not exist yet. A real session hit exactly that,
    // `scopeId "follow-the-money" is not an installed marketplace item`, with no
    // way forward at all.
    //
    // The scope is self-correcting: it points at nothing while the app does not
    // exist, and at the app the moment it does, because `createItemSpec`
    // slugifies the same name into the same id. So an unrecognised id is
    // REPORTED rather than refused — a typo still surfaces, naming what IS
    // installed, without blocking the work it was trying to start.
    //
    // Reported at INFO, not warn. The message's own content is "this is
    // correct"; logging it as a warning would contradict it, and a warn level
    // that routinely fires on the normal path is how real warnings stop being
    // read.
    if (!scopeId) scope = { kind: "marketplace-item" };
    else {
      const resolved = await resolveMarketplaceItemId(scopeId);
      if (resolved.ok) scope = { kind: "marketplace-item", itemId: resolved.itemId };
      else {
        scope = { kind: "marketplace-item", itemId: normalizeItemId(scopeId) };
        scopeNote =
          `scopeId "${scopeId}" matches no installed marketplace item yet — recorded anyway, which is ` +
          `correct for an app being created. Installed: ${resolved.known.join(", ") || "(none)"}. ` +
          `If that was a typo, this branch will not be attributed to any item until one exists under that id.`;
      }
    }
  } else if (scopeKind === "repository" && scopeId) {
    // REFUSED when it names nothing, which is the opposite of the
    // marketplace-item rule above — and deliberately so. An app is created ON
    // the branch, so its id names nothing yet and must be recorded anyway; a
    // project is REGISTERED before any work on it can start (050), so an
    // unresolvable id is a typo, and recording it would cut a `prj/*` branch in
    // a repository that does not exist. Reported with what IS registered, so
    // the typo is correctable from the message.
    const { listStores } = await import("@/lib/specs/stores");
    const stores = await listStores();
    const target = stores.find((s) => s.id === scopeId);
    if (!target || target.owner === "item") {
      const known = stores.filter((s) => s.writable && s.owner !== "item" && s.owner !== "system").map((s) => s.id).sort();
      return NextResponse.json(
        { ok: false, error: `scopeId "${scopeId}" is not a registered repository. Registered: ${known.join(", ") || "(none)"}.` },
        { status: 400 },
      );
    }
    if (!target.writable) {
      return NextResponse.json(
        { ok: false, error: `Repository "${scopeId}" is read-only and cannot carry a feature branch.` },
        { status: 400 },
      );
    }
    scope = { kind: "repository", repoId: scopeId };
  } else if (scopeKind) {
    return NextResponse.json(
      { ok: false, error: `scope "${scopeKind}"${scopeId ? ` / "${scopeId}"` : ""} is not one of: bos-core, marketplace-item (with optional scopeId), repository (with scopeId).` },
      { status: 400 },
    );
  }

  // THE PREFIX FOLLOWS FROM THE SCOPE, and there is no parameter with which to
  // say otherwise (053 D1). A caller cannot produce a `prj/` branch scoped to
  // `bos-core`, or the reverse, because the scope is the prefix's only input —
  // and an explicit prefix beats whatever the caller typed, so a name is never
  // a place to re-decide which product a branch belongs to.
  const prefix = scope?.kind === "repository" ? BRANCH_PREFIXES.project : BRANCH_PREFIXES.bos;
  const branch = normalizeFeatureBranch(name, prefix);
  if (!branch) {
    return NextResponse.json(
      { ok: false, error: `Invalid branch name "${name}": use a lowercase kebab name like "my-change" (1-4 words).` },
      { status: 400 },
    );
  }

  // A BrowserOS branch is created LAZILY: the Supervisor owns BOS's git, so the
  // ref appears when the worktree does, at first delegation. A PROJECT branch is
  // not — see below.
  if (scope?.kind !== "repository") {
    try {
      // Under the Supervisor this throws (worktree provisioned at delegate time);
      // in standalone dev mode it creates or checks out the branch.
      await createFeatureBranch(branch);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // Suppress the expected "Supervisor owns git" guard — the Supervisor handles
      // branch creation itself, so from the UI's perspective this is still success.
      if (!msg.includes("Supervisor")) {
        return NextResponse.json({ ok: false, error: msg }, { status: 500 });
      }
    }
  }
  // Recorded where the Supervisor — a separate process — can read it. Without a
  // scope a branch couples BOS's own repos only (coupled-repos.mjs), which is
  // safe but not always right: a marketplace change would not get user-apps.
  //
  // Not inferred: a branch is created BEFORE anything is written to it, so there
  // is nothing to infer from. The agent already decides what kind of change this
  // is in order to load the right skills; this records that decision.
  if (scope) await setBranchScope(branch, scope);
  // Returned to the caller, not merely logged: the elicitation card is the one
  // place a mistyped item id can still be noticed and corrected. `note`, not
  // `warning` — nothing went wrong here.
  if (scopeNote) logger().info("assistant.feature-branches", scopeNote, { branch });

  // A PROJECT branch is created NOW, in that project's own repository (053
  // FR-006d). The lazy story above exists because the Supervisor owns BOS's git
  // and the ref appears with the worktree; a project ref costs one `worktree
  // add` — no data clone, no port, no build — and the branch list is derived
  // from refs that exist. A project branch that is only a NAME is in no
  // repository and in no group: invisible to the picker, to the Repositories
  // page, and to a second conversation.
  //
  // AFTER the scope is written, because the Supervisor reads the scope file to
  // decide what a branch couples. Reported rather than suppressed: unlike the
  // BrowserOS case there is no later step that makes this true, so a failure
  // here means the branch does not exist and the user needs to know before they
  // start writing into it.
  let branchWarning: string | undefined;
  if (scope?.kind === "repository" && supervisorEnabled()) {
    try {
      await supervisorWorkspaceBeginOrThrow(branch, scope.repoId);
    } catch (e) {
      branchWarning =
        `The branch "${branch}" was recorded but could not be created in "${scope.repoId}": ${(e as Error).message}. ` +
        `Work on it will fail until the Supervisor can provision its worktree.`;
      logger().error("assistant.feature-branches", "project workspace provisioning failed", undefined, {
        branch,
        repoId: scope.repoId,
        error: (e as Error).message,
      });
    }
  }

  return NextResponse.json({
    ok: true,
    branch,
    groups: await featureBranchGroups(),
    ...(scopeNote ? { note: scopeNote } : {}),
    ...(branchWarning ? { warning: branchWarning } : {}),
  });
}

// Set (or clear) a conversation's `activeFeatureBranch`. Routed through
// conversation-store.ts's own per-conversation queue — not a plain VFS write
// — so this serializes against the v2 agent loop's own message saves instead
// of racing them (see setConversationActiveFeatureBranch's doc comment).
export async function PATCH(req: NextRequest) {
  let body: { conversationId?: unknown; branch?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const conversationId = typeof body.conversationId === "string" ? body.conversationId.trim() : "";
  if (!conversationId) {
    return NextResponse.json({ ok: false, error: "conversationId is required" }, { status: 400 });
  }
  const raw = typeof body.branch === "string" ? body.branch.trim() : "";
  if (!raw) {
    await setConversationActiveFeatureBranch(conversationId, undefined);
    return NextResponse.json({ ok: true, branch: undefined });
  }
  const branch = normalizeFeatureBranch(raw);
  if (!branch) {
    return NextResponse.json({ ok: false, error: `Invalid branch name "${raw}".` }, { status: 400 });
  }
  await setConversationActiveFeatureBranch(conversationId, branch);
  return NextResponse.json({ ok: true, branch });
}

// Branches that must never be deleted through this route, whatever the caller
// asks for. `bos/031-self-healing` is the self-heal candidate itself — the
// branch the e2e suite that calls this endpoint is being developed on, so its
// own cleanup hook must not be able to saw off the limb it sits on.
const PROTECTED_BRANCHES = new Set(["bos/031-self-healing"]);

/**
 * Delete a `bos/<kebab>` feature branch by name (`?name=bos/foo`). This exists
 * because branches are created for real at delegate time (`supervisorBegin`),
 * so runs that never promote — e2e runs above all — leave real refs behind
 * with nothing to reap them.
 *
 * Deleting a name that has no local ref is a success (`existed: false`), so a
 * cleanup loop over the *declared* branch names GET returns (which include
 * ones never materialized) doesn't have to special-case them.
 */
export async function DELETE(req: NextRequest) {
  const name = (req.nextUrl.searchParams.get("name") ?? "").trim();
  if (!name) {
    return NextResponse.json({ ok: false, error: "A ?name=bos/<kebab-name> query param is required." }, { status: 400 });
  }
  if (PROTECTED_BRANCHES.has(name)) {
    return NextResponse.json({ ok: false, error: `Refusing to delete protected branch "${name}".` }, { status: 400 });
  }
  const active = await currentBranch().catch(() => "");
  if (name === active) {
    return NextResponse.json(
      { ok: false, error: `Refusing to delete "${name}": it is the active base branch this BOS is running on.` },
      { status: 400 },
    );
  }
  try {
    const { branch, existed } = await deleteFeatureBranch(name);
    return NextResponse.json({ ok: true, deleted: branch, existed, groups: await featureBranchGroups() });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    // An invalid name is the caller's fault; anything else (a branch checked
    // out in a worktree, a git failure) is a server-side condition.
    return NextResponse.json({ ok: false, error }, { status: error.startsWith("Invalid branch name") ? 400 : 500 });
  }
}
