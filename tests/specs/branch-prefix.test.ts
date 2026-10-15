// 053 FR-002/FR-002a — the branch-name helpers become prefix-aware.
//
// THE BUG THIS EXISTS FOR (053 design R1, §3.1). The first draft of the design
// claimed a `bos/`-defaulted prefix parameter would leave "every existing caller
// unchanged by construction". That is true of the callers that still mean `bos/`
// and FALSE of the three that must now mean both — and the worst of them fails
// SILENTLY:
//
//     normalizeFeatureBranch("prj/playable-core")   // -> "bos/prj-playable-core"
//
// because the old implementation stripped only /^bos\//i and then slugified
// whatever was left, turning the prefix into part of the slug. `PATCH
// /api/assistant/feature-branches` runs exactly that on a conversation's active
// branch, so activating a project branch would have silently repointed the
// conversation at a BrowserOS branch of a mangled name — the same class of
// defect as 050 FR-003c's decoy write, one layer up.
//
//   npm run test:unit -- tests/specs/branch-prefix.test.ts
import { test, expect } from "@playwright/test";
import {
  BRANCH_PREFIXES,
  FEATURE_BRANCH_RE,
  parseFeatureBranch,
  isValidFeatureBranch,
  normalizeFeatureBranch,
  suggestFeatureBranchName,
} from "../../src/lib/agent/feature-branch";

/** The suggester's own fallback, assembled rather than spelled, so this file
 *  carries no branch literal it did not choose (tests/specs/test-branch-naming). */
const FALLBACK_PROJECT = `${BRANCH_PREFIXES.project}change`;

test("parseFeatureBranch splits a branch into its prefix and slug", () => {
  expect(parseFeatureBranch("bos/testfixture-one")).toEqual({ prefix: "bos/", slug: "testfixture-one" });
  expect(parseFeatureBranch("prj/testfixture-one")).toEqual({ prefix: "prj/", slug: "testfixture-one" });
});

test("parseFeatureBranch applies the SAME slug rule to every prefix", () => {
  // One validator, one rule (FR-002a). Two near-copies of a naming rule is how
  // the two spellings of one constant have repeatedly drifted in this subsystem.
  for (const prefix of ["bos/", "prj/"] as const) {
    expect(parseFeatureBranch(`${prefix}Has-Upper`), `${prefix}: uppercase`).toBeNull();
    expect(parseFeatureBranch(`${prefix}a-b-c-d-e`), `${prefix}: >4 segments`).toBeNull();
    expect(parseFeatureBranch(`${prefix}a/b`), `${prefix}: nested`).toBeNull();
    expect(parseFeatureBranch(`${prefix}`), `${prefix}: empty slug`).toBeNull();
  }
  expect(parseFeatureBranch("nope/testfixture-x")).toBeNull();
  expect(parseFeatureBranch("main")).toBeNull();
});

test("isValidFeatureBranch with no prefix accepts any KNOWN prefix", () => {
  expect(isValidFeatureBranch("bos/testfixture-one")).toBe(true);
  expect(isValidFeatureBranch("prj/testfixture-one")).toBe(true);
  expect(isValidFeatureBranch("wat/testfixture-one")).toBe(false);
});

test("isValidFeatureBranch with a prefix requires THAT prefix, both ways", () => {
  // The exclusion is the point: neither guard may be loosened to admit the
  // other's branches (FR-002b).
  expect(isValidFeatureBranch("bos/testfixture-x", BRANCH_PREFIXES.bos)).toBe(true);
  expect(isValidFeatureBranch("prj/testfixture-x", BRANCH_PREFIXES.bos)).toBe(false);
  expect(isValidFeatureBranch("prj/testfixture-x", BRANCH_PREFIXES.project)).toBe(true);
  expect(isValidFeatureBranch("bos/testfixture-x", BRANCH_PREFIXES.project)).toBe(false);
});

test("normalizeFeatureBranch PRESERVES a known prefix instead of slugifying it", () => {
  // The silent mangle. `prj/playable-core` must survive a round trip byte for
  // byte; it must never become `bos/prj-playable-core`.
  expect(normalizeFeatureBranch("prj/testfixture-core")).toBe("prj/testfixture-core");
  expect(normalizeFeatureBranch("bos/testfixture-core")).toBe("bos/testfixture-core");
});

test("normalizeFeatureBranch defaults an unprefixed name to bos/", () => {
  expect(normalizeFeatureBranch("Testfixture Core")).toBe("bos/testfixture-core");
  expect(normalizeFeatureBranch("  testfixture change  ")).toBe("bos/testfixture-change");
  expect(normalizeFeatureBranch("!!!")).toBeNull();
});

test("an EXPLICIT prefix wins over whatever the name happens to carry", () => {
  // The prefix is derived from the resolved scope (D1); a name the user typed
  // must not be able to override the scope's answer.
  expect(normalizeFeatureBranch("prj/testfixture-thing", BRANCH_PREFIXES.bos)).toBe("bos/testfixture-thing");
  expect(normalizeFeatureBranch("bos/testfixture-thing", BRANCH_PREFIXES.project)).toBe("prj/testfixture-thing");
  expect(normalizeFeatureBranch("testfixture thing", BRANCH_PREFIXES.project)).toBe("prj/testfixture-thing");
});

test("normalizeFeatureBranch still clamps to four segments", () => {
  expect(normalizeFeatureBranch("testfixture two three four five")).toBe("bos/testfixture-two-three-four");
  expect(normalizeFeatureBranch("testfixture two three four five", BRANCH_PREFIXES.project)).toBe("prj/testfixture-two-three-four");
});

test("suggestFeatureBranchName suggests under the prefix it is given", () => {
  expect(suggestFeatureBranchName("make the testfixture game playable")).toBe("bos/testfixture-game-playable");
  expect(suggestFeatureBranchName("make the testfixture game playable", BRANCH_PREFIXES.project)).toBe("prj/testfixture-game-playable");
  // Always valid, even when the task slugifies to nothing.
  expect(suggestFeatureBranchName("!!!", BRANCH_PREFIXES.project)).toBe(FALLBACK_PROJECT);
});

test("FEATURE_BRANCH_RE stays bos/-only for the callers that still mean bos/", () => {
  // self-heal (`bos/self-heal-<id>`) and tests/specs/test-branch-naming.test.ts
  // both read this constant and both mean BrowserOS specifically.
  expect(FEATURE_BRANCH_RE.test("bos/self-heal-0001")).toBe(true);
  expect(FEATURE_BRANCH_RE.test("prj/testfixture-core")).toBe(false);
});
