import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { promoteIssues, promoteIncomplete, promoteAlert, type PostResult } from "../../src/lib/supervisor/client";

// "Promoted bos/okf-auto-ingest-e2e, but with issues: …" — the headline said
// PROMOTED while half of it had not been promoted at all.
//
// The code landed; `user-apps`, which carried the entire item change, did not
// merge. The user read "Promoted", dismissed the alert, and the handler's
// `window.location.reload()` took the only copy of that sentence with it
// (VersionControls.tsx:304).
//
// A coupled repo that did not merge is not a footnote on a success. It is the
// same class as `dataLossWarnings`, which already earned both a structured
// field and a `DATA NOT PROMOTED:` marker ("so they aren't buried"), for
// exactly this reason — a string in `warnings[]` is indistinguishable from a
// failed worktree cleanup.
//
//   npm run test:unit -- tests/specs/promote-partial-report.test.ts

const merged = { id: "user-specs", merged: true, target: "master" };
const failed = {
  id: "user-apps",
  merged: false,
  target: "main",
  reason: "the merge did not run: Your local changes would be overwritten by merge",
};
const nothing = { id: "bos-system-specs", merged: false, target: "master", nothingToMerge: true };

test("a coupled repo that did NOT merge is named, marked, and listed FIRST", () => {
  const r: PostResult = {
    coupled: [merged, failed],
    warnings: ["remove preview worktree /worktrees/bos/x failed: not a working tree"],
  };
  const issues = promoteIssues(r) ?? [];

  expect(issues[0], "the unmerged repo outranks a cleanup warning").toMatch(/^NOT MERGED: user-apps/);
  expect(issues[0]).toContain("Your local changes would be overwritten");
  expect(issues.join("\n")).not.toContain("user-specs");
});

test("'nothing to merge' is not a failure — most promotes touch one coupled repo", () => {
  // Every branch couples repos it never wrote to. Reporting those as failures
  // is a warning that fires on every promote, which is one nobody reads.
  expect(promoteIssues({ coupled: [merged, nothing] })).toBeNull();
  expect(promoteIncomplete({ coupled: [merged, nothing] })).toEqual([]);
});

test("promoteIncomplete names the repos the headline must not claim were promoted", () => {
  expect(promoteIncomplete({ coupled: [merged, failed, nothing] })).toEqual(["user-apps"]);
  expect(promoteIncomplete({}), "a promote with no coupled repos at all is complete").toEqual([]);
});

test("the dialog does not say 'Promoted' over a repo that merged nothing", () => {
  // Both call sites (VersionControls and VersionsTab) build this sentence, so
  // it lives in ONE place — a headline rule copy-pasted into two components is
  // a headline rule that will be true in one of them.
  const text = promoteAlert("bos/testfixture-okf-ingest", { coupled: [merged, failed] }) ?? "";
  expect(text).not.toMatch(/^Promoted/);
  expect(text).toContain("user-apps");
  expect(text, "say the work still exists — the user's first question is whether they lost it").toMatch(/intact/i);
  expect(text).toContain("NOT MERGED: user-apps");
});

test("an ordinary promote still reads as one", () => {
  expect(promoteAlert("bos/testfixture-x", { coupled: [merged, nothing] }), "nothing to report").toBeNull();
  expect(promoteAlert("bos/testfixture-x", { coupled: [merged], warnings: ["worktree cleanup moaned"] })).toMatch(
    /^Promoted bos\/testfixture-x, but with issues/,
  );
});

test("the existing issue sources still report, and data loss still outranks plain warnings", () => {
  const r: PostResult = {
    pushResults: [{ remoteName: "origin", status: "failed", error: "auth" }],
    dataLossWarnings: [{ item: "okf", files: ["config.json"], message: "okf: API key not promoted" }],
    warnings: ["something minor"],
    coupled: [failed],
  };
  const issues = promoteIssues(r) ?? [];
  expect(issues[0]).toMatch(/^NOT MERGED: user-apps/);
  expect(issues[1]).toMatch(/^DATA NOT PROMOTED:/);
  expect(issues.some((i) => i.startsWith("push to origin"))).toBe(true);
  expect(issues.at(-1)).toBe("something minor");
});
