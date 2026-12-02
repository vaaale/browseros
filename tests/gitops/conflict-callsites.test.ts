// 035-spec-promote-conflict-escalation — the call-site conversions (T025) and
// the FR-016 completeness invariant (T040), as an executable check.
//
// FR-016 is a whole-system invariant: NO git conflict path may dead-end with a
// static "resolve manually" error and no agent. That is precisely the kind of
// property that decays silently — one new `catch { merge --abort; return
// "resolve manually" }` and the guarantee is gone with nothing failing. So it
// is asserted against the real source here, not just in a review checklist.
//
//   npm run test:unit -- tests/gitops/conflict-callsites.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync, existsSync } from "fs";
import { join } from "path";

const ROOT = join(__dirname, "..", "..");
const read = (rel: string) => readFileSync(join(ROOT, rel), "utf8");

test("FR-012: user-specs has exactly ONE promote path, and it is the escalating coupled one", () => {
  // src/lib/specs/promote.ts (promoteFeature) was a second, in-process promote
  // for a user-spec feature. Nothing called it any more — user-specs is
  // branch-coupled and promoted by the Supervisor's promoteCoupled, asserted to
  // escalate by the FR-012a tests below — and with no caller it had quietly
  // stopped compiling. This test used to read its source, so it kept passing
  // for dead code. Its absence is the invariant now, as for appPromote (FR-015).
  expect(existsSync(join(ROOT, "src/lib/specs/promote.ts"))).toBe(false);
  const callers = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const full = join(dir, n);
      if (statSync(full).isDirectory()) return n === "graphify-out" ? [] : callers(full);
      return /\.(ts|tsx|mjs)$/.test(n) && /\bpromoteFeature\b/.test(readFileSync(full, "utf8")) ? [full] : [];
    });
  expect(callers(join(ROOT, "src"))).toEqual([]);
});

test("FR-013/FR-014: git-remotes offers a choice before opening an agent session", () => {
  // Pull and Push live in remote-sync.ts; /api/git-remotes only delegates to it.
  const src = read("src/lib/gitops/remote-sync.ts");
  // No response may carry the old static dead-end flag any more.
  expect(code(src)).not.toMatch(/rebaseConflict:\s*true/);
  expect(code(src)).not.toContain("resolve manually, or force-push");
  expect(src.match(/return offerConflict\(/g)).toHaveLength(2);
  expect(src).toContain('decision?.choice === "agent"');
  expect(src).toContain('operationLabel: "pull"');
  // The per-repo working context is derived from the target filesystem, not
  // hard-coded to the source repo (FR-003/FR-004).
  // 071: looked up (the user names their marketplaces), so it is awaited.
  expect(src).toContain("repoKind: await repoKindFor(fsId)");
  // reconcile() re-takes the per-repo lock, so the route must let go of it
  // first — otherwise every escalation would stall on its own lock.
  expect(src).toMatch(/await release\(\);\s*return await escalateRebaseConflict/);
});

test("FR-012a: the Supervisor's coupled-repo pre-check escalates instead of throwing (the reported bug)", () => {
  const promote = read("tools/supervisor/lib/promote.mjs");
  const coupled = read("tools/supervisor/lib/coupled-repos.mjs");

  // The exact dead-end from the repro — `throw new Error("promote blocked — …")`
  // straight off the pre-check — is gone; the pre-check now resolves first.
  expect(promote).toContain("prepareCoupledForReview(repo, cand.branch, onCoupledEscalate)");
  expect(promote).not.toMatch(/const conflict = await coupledConflicts\(/);

  // The pre-check itself routes through the loopback pipeline — now behind a
  // `_setReconcileForTests` seam, so the outcome (escalated vs merged) can be
  // driven without a live BOS. The seam's DEFAULT is what this asserts.
  expect(coupled).toContain("let reconcileImpl = reconcileViaApi;");
  expect(coupled).toContain("await reconcileImpl(");
  // ...with the repo KIND derived from the repo, never hard-coded. 053 added a
  // third kind: a registered project is neither of BOS's own repos, and calling
  // one "user-specs" hands the conflict agent a working context claiming it is
  // resolving a spec store when it is resolving a user's own source tree.
  expect(code(coupled)).toMatch(/repoKind: repo\.kind === "project"\s*\?\s*"project"/);
  // 071: a coupled marketplace is any of the user's, kind "marketplace" — no repo is called user-apps.
  expect(code(coupled)).toContain('repo.kind === "marketplace" ? "marketplace" : "user-specs"');
  // ...and the Supervisor still never imports BOS source (D4).
  expect(coupled).not.toMatch(/from ["']@\//);
  expect(promote).not.toMatch(/from ["']@\//);
});

test("FR-012a: promoteCoupled's merge-abort warning is now an escalation", () => {
  const coupled = read("tools/supervisor/lib/coupled-repos.mjs");
  // The old terminal message told the user to go do it themselves.
  expect(coupled).not.toContain("merge manually in ${repo.root}");
  expect(coupled).toMatch(/resolveCoupledConflicts\(repo, branch, onEscalate\)/);
});

test("FR-015: user-apps has exactly ONE merge path, and it is the escalating coupled one", () => {
  // app-candidate.mjs used to be a SECOND branch scheme over user-apps, with
  // its own appPromote merge (escalated via reconcileViaApi). It is retired:
  // user-apps is branch-coupled like every spec store, so its only merge is
  // promoteCoupled's — already asserted to escalate by the two tests above.
  // Asserting the file's absence is what keeps a second path from quietly
  // coming back with no conflict handling of its own (the FR-016 invariant).
  expect(existsSync(join(ROOT, "tools/supervisor/lib/app-candidate.mjs"))).toBe(false);
  const control = read("tools/supervisor/lib/control.mjs");
  for (const route of ["app-begin", "app-promote", "app-discard"]) {
    expect(control).not.toContain(route);
  }
});

test("FR-018: the session id reaches every escalating caller's response", () => {
  expect(read("src/lib/gitops/reconcile.ts")).toContain("sessionId?: string;");
  expect(read("src/lib/gitops/reconcile-jobs.ts")).toContain("sessionId");
  expect(read("src/app/api/gitfs/reconcile/route.ts")).toContain("sessionId: job.sessionId");
  expect(read("tools/supervisor/lib/reconcile-client.mjs")).toContain("onEscalate?.(devopsConversationId, sessionId)");
  expect(read("tools/supervisor/lib/promote.mjs")).toContain("sessionId: conflictSessionId");
});

test("FR-016 (sweep finding): the git-sync mount resolve path escalates too (S6)", () => {
  const lib = read("src/lib/gitops/sync-status.ts");
  const route = read("src/app/api/git-sync/route.ts");
  // The leaf reports a conflict rather than throwing a dead-end...
  expect(lib).toContain('return { status: "conflict" }');
  // ...and the route routes it through the pipeline with the MOUNT's context —
  // the same machinery, only the working context differs (FR-003/FR-004).
  expect(route).toContain("reconcile({");
  expect(route).toContain('repoKind: "vfs-mount"');
  expect(route).toContain("mountWorkContext(remoteName)");
  expect(route).toContain("sessionId: outcome.sessionId");
});

test("FR-019: all four surfaces render the live session, not a static dead-end string", () => {
  for (const rel of [
    "src/components/desktop/VersionControls.tsx",
    "src/components/apps/settings/VersionsTab.tsx",
    "src/components/apps/settings/versions/ConflictResolutionDialog.tsx",
    "src/components/apps/settings/versions/GitRemotesTab.tsx",
  ]) {
    expect(read(rel), rel).toContain("ConflictSessionBadge");
  }
  // The specific strings this feature exists to delete (comments that quote
  // them while explaining the change don't count).
  expect(code(read("src/components/desktop/VersionControls.tsx"))).not.toContain("escalated to DevOps Agent");
  expect(code(read("src/components/apps/settings/versions/GitRemotesTab.tsx"))).not.toContain(
    "resolve the conflicts with a manual merge on the command line",
  );
});

/** Strip comments before sweeping. The invariant is about what the CODE does;
 *  a comment that quotes the old dead-end string (explaining what was removed
 *  and why) is documentation, not a violation. */
function code(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("\n")
    .filter((l) => !/^\s*(\/\/|\*)/.test(l))
    .join("\n");
}

/** Every TS/JS source file under `src/` and `tools/supervisor/`. */
function sourceFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      if (name === "node_modules" || name === ".next" || name.startsWith(".")) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs)$/.test(name)) out.push(full);
    }
  };
  walk(join(ROOT, "src"));
  walk(join(ROOT, "tools", "supervisor"));
  return out;
}

test("FR-016 completeness sweep: no conflict path dead-ends with a static 'resolve manually'", () => {
  // The user-visible shape of the bug this feature exists to remove: a git
  // conflict that reports itself as the user's problem, with no agent.
  const deadEndPhrases = [
    /rebaseConflict:\s*true/,
    /resolve manually, or force-push/,
    /merge manually in/,
    /promote blocked — \$\{conflict\}/,
  ];
  const offenders: string[] = [];
  for (const file of sourceFiles()) {
    const src = code(readFileSync(file, "utf8"));
    for (const phrase of deadEndPhrases) {
      if (phrase.test(src)) offenders.push(`${file.replace(`${ROOT}/`, "")} :: ${phrase}`);
    }
  }
  expect(offenders, `dead-end conflict paths still present:\n${offenders.join("\n")}`).toEqual([]);
});

test("FR-016 completeness sweep: every conflict-tolerating call site routes through the pipeline", () => {
  // `merge --abort` / `rebase --abort` are legitimate INSIDE the pipeline and
  // the session store (that is how they leave a repo clean). Anywhere else,
  // aborting a conflicted merge is the signature of a dead-end — so each such
  // file must also reach the pipeline.
  const allowed = new Set([
    "src/lib/gitops/reconcile.ts", // the pipeline itself
    "src/lib/gitops/sessions/store.ts", // rollback + completion
    "src/lib/gitops/git-ops.ts", // the leaf primitives (mergeBranch/rebaseOntoRemote)
    // sync-status.ts is a LEAF now: it reports `{ status: "conflict" }` and
    // its caller (/api/git-sync) escalates. Verified explicitly below.
    "src/lib/gitops/sync-status.ts",
  ]);
  const routesToPipeline = /reconcile\(|reconcileViaApi\(|resolveCoupledConflicts\(|escalateRebaseConflict\(/;
  const offenders: string[] = [];
  for (const file of sourceFiles()) {
    const rel = file.replace(`${ROOT}/`, "");
    if (allowed.has(rel) || rel.startsWith("tests/")) continue;
    const src = code(readFileSync(file, "utf8"));
    if (!/(merge|rebase)["'\s,\]]*--abort|MERGE_CONFLICT|REBASE_CONFLICT/.test(src)) continue;
    if (!routesToPipeline.test(src)) offenders.push(rel);
  }
  expect(offenders, `conflict-aborting sites that never reach the pipeline:\n${offenders.join("\n")}`).toEqual([]);
});
