import { NextRequest, NextResponse } from "next/server";
import * as specfs from "@/lib/dev/spec-fs";
import { listSpecifications, getSpecification, specTree, parseTasks, activeMethodSummary } from "@/lib/specs/pipeline";
import { requestBranch } from "@/lib/specs/request-branch";

export const dynamic = "force-dynamic";


/** One refusal shape for every verb on this route.
 *
 *  `error` stays verbatim — each refusal names WHY, and paraphrasing loses the
 *  part that tells the caller what to do instead. `code` rides alongside when
 *  the failure has one, so a UI can recognise a known case (a write with no
 *  feature branch) and render text aimed at a person, rather than showing them
 *  the agent-facing recovery instructions the message carries. */
function refuse(err: unknown) {
  const code = (err as { code?: unknown })?.code;
  return NextResponse.json(
    { error: (err as Error).message, ...(typeof code === "string" ? { code } : {}) },
    { status: 400 },
  );
}

// Paths are STORE-PREFIXED (`<storeId>/<rel>`), 018-external-spec-store.
//
// THE BRANCH. Every live read and every write runs on the active feature branch
// of the conversation named by `conversationId` — resolved on the server
// (`requestBranch`, lib/specs/request-branch.ts). A request cannot name the branch it writes on.
//
// GET /api/specs[?conversationId=]            -> { tree, specs, method }  (groups per store, incl. draft-branch nodes;
//                                                `method` is the active descriptor summary — 045 FR-014, so the
//                                                client renders phases it did not compute and holds no phase vocabulary)
// GET /api/specs?id=<store/feature>           -> { spec }
// GET /api/specs?path=<store/rel>&branch=     -> { path, content, tasks?, branch }
//                                                reads a DRAFT branch (read-only `git show`, no checkout; 020) —
//                                                the tree's `<path>@<branch>` rows. Validated as a draft branch.
// GET /api/specs?path=<store/rel>[&conversationId=]
//                                             -> { path, content, tasks? }  reads through the conversation's
//                                                branch — its live, writable copy — the same place its writes go
// PUT /api/specs { path, content, conversationId } -> { path }    (write; refused for read-only stores, or with
//                                                no branch — see lib/specs/branch-route.ts prepareStoreWrite)
// DELETE /api/specs?path=<store/rel>&conversationId= -> { ok }    (delete; same gating as a write)
// PATCH /api/specs { path, to, conversationId } -> { path }       (rename/move; same gating as a write)
// Spec promotion is branch-coupled to the code promote (020) — no POST actions.
export async function GET(req: NextRequest) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  const id = url.searchParams.get("id");
  const branch = url.searchParams.get("branch");
  try {
    const live = await requestBranch(url.searchParams.get("conversationId"));
    if (path) {
      // `branch` reads a DRAFT branch via `git show` with no checkout (020) —
      // read-only, and never to be confused with the conversation's live,
      // editable copy, which is what a read without it resolves.
      const content = branch
        ? await specfs.readFileAt(path, branch)
        : await specfs.readFile(path, live ? { branch: live } : undefined);
      const tasks = path.endsWith("tasks.md") ? parseTasks(content) : undefined;
      return NextResponse.json({ path, content, tasks, ...(branch ? { branch } : {}) });
    }
    if (id) {
      return NextResponse.json({ spec: await getSpecification(id) });
    }
    // The conversation's branch makes the ITEM-store part of the tree read from
    // that branch's coupled marketplace worktree — the same place its writes go.
    // Without it the sidebar showed base's stale copy of every item artifact.
    const [tree, specs, method] = await Promise.all([specTree(live), listSpecifications(live), activeMethodSummary()]);
    return NextResponse.json({ tree, specs, method });
  } catch (err) {
    return refuse(err);
  }
}

// POST /api/specs { op: "preflight-method" | "set-method", store, method, project?, conversationId? }
//   045 FR-009/FR-010. GET alone is not enough — assigning a method WRITES
//   spec-store.json (or, with `project`, that Project's project.json), on the
//   active bos/* branch, riding the normal promote. FR-008's chain is
//   project > store > global, and the resolver honoured all three from the
//   start — but only the STORE level was reachable, so the finest-grained
//   binding existed and could not be set. `project` closes that.
//   "preflight-method" is the dry run the confirm step shows; "set-method"
//   re-runs the SAME check before writing, so a stale preview cannot be
//   confirmed into an orphaning change.
// POST /api/specs { op: "describe-dir-deletion" | "delete-dir", path, confirm?, conversationId? }
//   Every op takes the branch from `conversationId`, like every other verb here.
//   052 — folder deletion for the tree's `dir`/`feature` rows. Addressed by
//   store-prefixed PATH (ADR-3); `delete-dir` is refused with 409 + the count
//   unless `confirm: true`, at any count including zero (ADR-5).
export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const op = String(body.op ?? "");
    const methodId = String(body.method ?? "");
    const projectId = typeof body.project === "string" && body.project.trim() ? body.project.trim() : undefined;
    // 052 — the folder ops are addressed by store-prefixed PATH, not by project
    // id (ADR-3): a plain `dir` is not a project and has no id. The store is
    // DERIVED from that path rather than read from `body.store`, so a request
    // cannot name one store and a path in another — one source of truth for
    // which store is being written to.
    const dirOp = op === "describe-dir-deletion" || op === "delete-dir";
    const dirPath = typeof body.path === "string" ? body.path.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : "";
    const storeId = dirOp ? dirPath.split("/")[0] : String(body.store ?? "");
    if (!op || !storeId) {
      return NextResponse.json({ error: dirOp ? "op and path are required" : "op and store are required" }, { status: 400 });
    }

    // The SAME resolution the lifecycle ops use, marketplace included. This was
    // its own `listStores()` lookup, which never yields the synthesised
    // marketplace store — so "New app" on a marketplace heading was refused here
    // with `Unknown spec store` for the marketplace before ever reaching the code that
    // synthesises it.
    // Read here, not only inside the project-op block below: the branch is what
    // makes an app created ON it resolvable at all.
    const opBranch = await requestBranch(body.conversationId);
    const { resolveOpStore } = await import("@/lib/specs/lifecycle");
    const store = await resolveOpStore(storeId, opBranch);
    if (!store) return NextResponse.json({ error: `Unknown spec store "${storeId}".` }, { status: 400 });
    // bos-system-specs is permanently spec-kit and unconditionally read-only.
    if (!store.writable) return NextResponse.json({ error: `Store "${storeId}" is read-only.` }, { status: 400 });

    // 052 — folder lifecycle (FR-006 … FR-008). The SAME describe-then-confirm
    // discipline as the project ops below, because a folder delete is the more
    // destructive of the two: `delete-project` at least names a thing the user
    // created deliberately.
    if (dirOp) {
      const lc = await import("@/lib/specs/lifecycle");
      if (op === "describe-dir-deletion") {
        return NextResponse.json({ deletion: await lc.describeDirDeletion(dirPath, { branch: opBranch }) });
      }
      // The confirmation is the CALLER's, but the server still refuses an
      // unconfirmed delete — a destructive op reachable by one unguarded POST
      // is not protected by a dialog that lives somewhere else. This holds at
      // zero too: there is no fast-path for an empty folder (ADR-5).
      if (body.confirm !== true) {
        const d = await lc.describeDirDeletion(dirPath, { branch: opBranch });
        return NextResponse.json(
          {
            error: `Deleting "${d.label}" removes ${d.units} unit(s) and ${d.files} file(s). Re-send with confirm: true.`,
            deletion: d,
          },
          { status: 409 },
        );
      }
      // The frozen-section gate (assertEditablePath) is spec-fs's own (081 D2), not
      // re-applied here: a guard a second caller can forget is not a guard.
      await lc.deleteDirIn(dirPath, { branch: opBranch });
      return NextResponse.json({ ok: true });
    }

    // 049 — project lifecycle. The SAME implementation the agent tools call
    // (FR-010): two paths to one outcome is the shape every divergence in this
    // subsystem has taken, and the UI is where it would be found last.
    if (op === "create-project" || op === "rename-project" || op === "delete-project" || op === "describe-project-deletion") {
      const lc = await import("@/lib/specs/lifecycle");
      const branch = opBranch;
      const name = typeof body.name === "string" ? body.name : "";
      const projectId = typeof body.project === "string" ? body.project : "";
      const workflow = typeof body.workflow === "string" && body.workflow.trim() ? body.workflow.trim() : undefined;

      if (op === "create-project") {
        return NextResponse.json({ project: await lc.createProjectIn(storeId, name, { branch, workflow }) });
      }
      if (op === "rename-project") {
        return NextResponse.json({ project: await lc.renameProjectIn(storeId, projectId, name, { branch }) });
      }
      if (op === "describe-project-deletion") {
        return NextResponse.json({ deletion: await lc.describeProjectDeletion(storeId, projectId, { branch }) });
      }
      // FR-006: the confirmation is the CALLER's, but the server still refuses
      // an unconfirmed delete — a destructive op reachable by one unguarded
      // POST is not protected by a dialog that lives somewhere else.
      if (body.confirm !== true) {
        const d = await lc.describeProjectDeletion(storeId, projectId, { branch });
        return NextResponse.json(
          { error: `Deleting "${d.label}" removes ${d.units} unit(s). Re-send with confirm: true.`, deletion: d },
          { status: 409 },
        );
      }
      await lc.deleteProjectIn(storeId, projectId, { branch });
      return NextResponse.json({ ok: true });
    }

    if (op === "set-method") {
      // THE binding writer (079): manifest, constitution, and the runtime
      // install on bind — one place, behind the store's gate.
      const { setMethodBinding, BindingRefused } = await import("@/lib/specs/method/binding");
      const branch = opBranch;
      try {
        const out = await setMethodBinding({ storeId, ...(projectId ? { projectId } : {}), methodId, branch, force: body.force === true });
        return NextResponse.json({
          store: storeId,
          ...(projectId ? { project: projectId } : {}),
          method: methodId,
          ...(out.constitution ? { constitution: out.constitution } : {}),
          installed: out.installed.map((r) => ({ store: r.store, project: r.project, target: r.target })),
          skipped: out.skipped,
        });
      } catch (err) {
        if (err instanceof BindingRefused) return NextResponse.json({ error: err.message, report: err.report }, { status: 409 });
        throw err;
      }
    }

    const { getMethod } = await import("@/lib/specs/method/registry");
    const to = getMethod(methodId);
    if (!to) return NextResponse.json({ error: `Method "${methodId}" is not installed.` }, { status: 400 });

    // Validate the Project BEFORE resolving anything: binding a typo'd id would
    // otherwise write a project.json into a directory that is not a Project,
    // which nothing reads and nothing reports.
    const { getProject } = await import("@/lib/specs/projects");
    const project = projectId ? await getProject(storeId, projectId, { branch: opBranch }) : undefined;
    if (projectId && !project) {
      return NextResponse.json({ error: `Store "${storeId}" has no Project "${projectId}".` }, { status: 400 });
    }

    // Resolve `from` through the SAME chain the pipeline uses, global default
    // included. Omitting it reported the change as "spec-kit -> x" whenever the
    // user's default was something else, so the preview named a starting point
    // the store was never at.
    // THE entry point — the chain is assembled in exactly one place. This used
    // to rebuild it here and got it wrong twice: first omitting the global
    // default, then never reading `workflow`.
    const { methodForStore } = await import("@/lib/specs/pipeline");
    const from = await methodForStore(storeId, projectId);

    const { preflightMethodChange, describePreflight } = await import("@/lib/specs/method/preflight");
    const report = await preflightMethodChange(storeId, from, to, projectId);

    if (op === "preflight-method") {
      // A constitution belongs to a STORE. Reconciling one for a per-Project
      // binding would move the whole store's principles because a single
      // Project changed method — so project scope reports on the Project and
      // leaves the constitution alone.
      const constitution = projectId
        ? undefined
        : await (async () => {
            const { reconcileConstitution, describeConstitutionOutcome } = await import("@/lib/specs/method/constitution");
            const outcome = await reconcileConstitution(storeId, from, to, {
              isSystemStore: store.owner === "system",
              apply: false,
            });
            return describeConstitutionOutcome(outcome, to);
          })();
      return NextResponse.json({ report, summary: describePreflight(report), constitution });
    }

    return NextResponse.json({ error: `Unknown op "${op}".` }, { status: 400 });
  } catch (err) {
    return refuse(err);
  }
}

export async function PUT(req: NextRequest) {
  try {
    const body = await req.json();
    const path = String(body.path ?? "");
    if (!path) return NextResponse.json({ error: "path is required" }, { status: 400 });
    // The conversation's branch, so the write lands on the same branch as the
    // code (020) — never one the body names.
    const branch = await requestBranch(body.conversationId);
    // 047 FR-009's frozen sections are refused by spec-fs itself (081 D2).
    const written = await specfs.writeFile(path, String(body.content ?? ""), branch ? { branch } : undefined);
    return NextResponse.json({ path: written });
  } catch (err) {
    return refuse(err);
  }
}

export async function DELETE(req: NextRequest) {
  const url = new URL(req.url);
  const path = url.searchParams.get("path");
  if (!path) return NextResponse.json({ error: "path is required" }, { status: 400 });
  try {
    const branch = await requestBranch(url.searchParams.get("conversationId"));
    await specfs.remove(path, branch ? { branch } : undefined);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return refuse(err);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const path = String(body.path ?? "");
    const to = String(body.to ?? "");
    if (!path || !to) return NextResponse.json({ error: "path and to are required" }, { status: 400 });
    const branch = await requestBranch(body.conversationId);
    // spec-fs refuses BOTH ends of a rename that touches a frozen section
    // (081 D2): into an archive is un-reviewed archiving, out of one is
    // un-archiving.
    const renamed = await specfs.rename(path, to, branch ? { branch } : undefined);
    return NextResponse.json({ path: renamed });
  } catch (err) {
    return refuse(err);
  }
}
