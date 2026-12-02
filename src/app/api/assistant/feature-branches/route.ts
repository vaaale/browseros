import { NextRequest, NextResponse } from "next/server";
import { deleteFeatureBranch, currentBranch } from "@/lib/system/git";
import { featureBranchGroups } from "@/lib/agent/feature-branch-groups";
import { normalizeFeatureBranch } from "@/lib/agent/feature-branch";
import { setConversationActiveFeatureBranch } from "@/lib/assistant/conversation-store";
import type { BranchScope } from "@/lib/specs/branch-scope";
import { resolveBranchScope, startFeatureBranch, type ScopeRequest } from "@/lib/agent/start-feature-branch";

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
  let body: { name?: unknown; scope?: unknown; scopeId?: unknown; marketplaceId?: unknown };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body" }, { status: 400 });
  }
  const name = typeof body.name === "string" ? body.name : "";
  const scopeKind = typeof body.scope === "string" ? body.scope : "";
  const scopeId = typeof body.scopeId === "string" ? body.scopeId : "";
  const marketplaceId = typeof body.marketplaceId === "string" ? body.marketplaceId : "";

  // Validation and dispatch only: what a scope MEANS — which repositories the
  // branch touches, and which marketplace a new app goes to — is decided by
  // resolveBranchScope, the one rule every caller shares (071 FR-020).
  let request: ScopeRequest | undefined;
  if (scopeKind === "bos-core") request = { scope: "bos-core" };
  else if (scopeKind === "marketplace-item") {
    request = { scope: "marketplace-item", ...(scopeId ? { itemId: scopeId } : {}), ...(marketplaceId ? { marketplaceId } : {}) };
  } else if (scopeKind === "repository" && scopeId) request = { scope: "repository", repoId: scopeId };
  else if (scopeKind) {
    return NextResponse.json(
      { ok: false, error: `scope "${scopeKind}"${scopeId ? ` / "${scopeId}"` : ""} is not one of: bos-core, marketplace-item (with optional scopeId and marketplaceId), repository (with scopeId).` },
      { status: 400 },
    );
  }

  let scope: BranchScope | undefined;
  // Returned to the caller, not merely logged: the branch card is the one place
  // a mistyped item id can still be noticed and corrected. `note`, not
  // `warning` — nothing went wrong.
  let note: string | undefined;
  if (request) {
    const resolved = await resolveBranchScope(request);
    if (!resolved.ok) {
      // AMBIGUOUS is not a failure: the user is asked. 409 carries the choices
      // the chat card renders as its picker.
      if ("ambiguous" in resolved) {
        return NextResponse.json(
          { ok: false, error: "Which marketplace should the new app go in?", ambiguous: { marketplaces: resolved.ambiguous.marketplaces.map(({ id, label }) => ({ id, label })) } },
          { status: 409 },
        );
      }
      return NextResponse.json({ ok: false, error: resolved.error }, { status: 400 });
    }
    scope = resolved.scope;
    note = resolved.note;
  }

  const started = await startFeatureBranch(name, scope);
  if (!started.ok) return NextResponse.json({ ok: false, error: started.error }, { status: started.status });
  return NextResponse.json({
    ok: true,
    branch: started.branch,
    groups: await featureBranchGroups(),
    ...(note ? { note } : {}),
    ...(started.warning ? { warning: started.warning } : {}),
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
