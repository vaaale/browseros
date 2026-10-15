// Test fixtures must not name feature branches after real features.
//
// A unit test running inside a live BOS creates REAL branches: the code paths
// under test are gated on `supervisorEnabled()`, and where that is true
// `specfs.writeFile({ branch })` POSTs `/__supervisor/begin`, which manufactures
// the branch, a worktree and a full clone of the data dir. (The guard in
// tests/_no-live-deployment.cjs now closes that channel — this file is the
// second line of defence, for the case where the guard is absent because the
// worktree running the tests is checked out at an older commit.)
//
// The branches that appeared on the production box were named
// `bos/follow-the-money`, `bos/agentic-editor-appearance`, `bos/history`,
// `bos/core-change`, `bos/project-layer`, `bos/file-tools-contract` — the
// actual feature branches those features were originally built on. Once they
// exist in the repo there is nothing to distinguish a fixture's debris from
// someone's real, unfinished work, so cleaning up means reading every branch
// and guessing. That is the cost this rule removes.
//
// THE RULE: a `bos/…` OR `prj/…` branch literal in test code starts with
// `<prefix>testfixture-`.
//
// 053 extended this to `prj/`, and the stakes there are HIGHER, not lower. A
// leaked `bos/*` fixture lands in BrowserOS's own repository, which BOS itself
// reaps (reconcileFeatureBranches). A leaked `prj/*` fixture lands in a USER'S
// OWN repository — one BOS merely contributes to — where no BOS cleanup path
// runs at all, and where a stray branch sits next to their real work forever.
//
// Note the shape it has to fit: FEATURE_BRANCH_SLUG (src/lib/agent/feature-branch.ts)
// is /^[a-z0-9]+(?:-[a-z0-9]+){0,3}$/ — FOUR dash-separated segments, total, and
// the SAME rule under either prefix.
// `testfixture` spends one, so a fixture branch gets at most three more.
// Longer names must be shortened, not prefixed onto.
//
//   npm run test:unit -- tests/specs/test-branch-naming.test.ts
import { test, expect } from "@playwright/test";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { FEATURE_BRANCH_SLUG, parseFeatureBranch } from "../../src/lib/agent/feature-branch";

const ROOT = join(__dirname, "..", "..");
const SCANNED = ["tests", "e2e"];
const PREFIXES = ["bos/", "prj/"] as const;
const FIXTURE = "testfixture-";
/** `<prefix>testfixture-` for every known prefix. */
const FIXTURE_PREFIXES = PREFIXES.map((p) => `${p}${FIXTURE}`);
const isFixture = (branch: string) => FIXTURE_PREFIXES.some((p) => branch.startsWith(p));

/**
 * Literals that are deliberately NOT fixture branch names and must keep their
 * exact spelling. Each entry needs a reason — this list is the only way to opt
 * out, so an unexplained addition is how the rule quietly stops working.
 */
const ALLOWED = new Map<string, string>([
  // Inputs to isFeatureBranch/requireFeatureBranch's own validation. Renaming
  // them would change what is under test: these strings are chosen to be
  // rejected (or accepted) for a specific reason.
  ["bos/claude", "validation input: the base branch is not a feature branch"],
  ["bos/Has-Upper", "validation input: must be rejected for uppercase"],
  ["bos/a-b-c-d-e", "validation input: must be rejected for >4 segments"],
  ["bos/good-name", "validation input: the accepted case"],
  // Produced by the product, not chosen by the test: selfHealBranch(caseId) in
  // src/lib/self-heal/types.ts returns `bos/self-heal-<caseId>`. A test
  // asserting that mapping has to spell the real output.
  ["bos/self-heal-", "product-generated prefix (selfHealBranch)"],
  ["bos/self-heal-0001", "product-generated: selfHealBranch('0001')"],
  ["bos/self-heal-0002", "product-generated: selfHealBranch('0002')"],
  ["bos/self-heal-0141", "product-generated: selfHealBranch('0141')"],
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    // Test scratch output, not source.
    if (entry.startsWith(".tmp")) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(entry)) out.push(full);
  }
  return out;
}

const LITERAL = /["'`]((?:bos|prj)\/[A-Za-z0-9._\-/]+)["'`]/g;

/** Branch literals in CODE. Comment lines are skipped on purpose: prose
 *  legitimately quotes the real historical branch names when explaining what
 *  went wrong, and rewriting that would destroy the explanation. */
function branchLiterals(): { branch: string; where: string }[] {
  const found: { branch: string; where: string }[] = [];
  for (const root of SCANNED) {
    for (const file of walk(join(ROOT, root))) {
      const rel = file.slice(ROOT.length + 1);
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        const t = line.trimStart();
        if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
        for (const m of line.matchAll(LITERAL)) found.push({ branch: m[1], where: `${rel}:${i + 1}` });
      });
    }
  }
  return found;
}

test("every feature-branch literal in a test is marked as a fixture", () => {
  const offenders = branchLiterals()
    .filter(({ branch }) => !isFixture(branch) && !ALLOWED.has(branch))
    // `<branch>.provisioning` is a staging PATH, not a branch name.
    .filter(({ branch }) => !branch.endsWith(".provisioning") || !isFixture(branch.slice(0, -".provisioning".length)));

  expect(
    offenders.map((o) => `${o.branch}  (${o.where})`).sort(),
    `Every bos/… or prj/… branch a test uses must start with ${FIXTURE_PREFIXES.join(" or ")} so it is ` +
      `unmistakable in a real repo. ` +
      `These names collided with the actual feature branches the features were built on, which is why ` +
      `18 of them on a production box were indistinguishable from real work.`,
  ).toEqual([]);
});

test("every fixture branch is a VALID feature branch — the prefix costs a segment", () => {
  // FEATURE_BRANCH_RE allows four dash-separated segments. `testfixture` is
  // one of them, so a name with three more is the limit; a fourth makes the
  // branch unprovisionable and the test fails somewhere far from the cause.
  const invalid = branchLiterals()
    .filter(({ branch }) => isFixture(branch))
    // `<branch>.provisioning` is the clone layer's staging PATH, and the bare
    // prefix is this file's own constant — neither is a branch name.
    .map(({ branch, where }) => ({ branch: branch.replace(/\.provisioning$/, ""), where }))
    .filter(({ branch }) => !FIXTURE_PREFIXES.includes(branch))
    // One slug rule, every prefix (053 FR-002a) — `parseFeatureBranch` is it.
    .filter(({ branch }) => !parseFeatureBranch(branch));

  expect(
    invalid.map((o) => `${o.branch}  (${o.where})`).sort(),
    `These exceed the shared slug rule (${FEATURE_BRANCH_SLUG}) — shorten the name rather than adding segments.`,
  ).toEqual([]);
});

test("the allowlist stays small and every entry explains itself", () => {
  for (const [name, reason] of ALLOWED) {
    expect(reason.length, `allowlist entry "${name}" needs a real reason`).toBeGreaterThan(20);
  }
  // A growing allowlist is how this rule dies. If a new entry is genuinely
  // needed, raising this bound should be a deliberate, reviewed act.
  expect(ALLOWED.size, "allowlist has grown — is the new entry really not a fixture branch?").toBeLessThanOrEqual(8);
});

// Two test FILES sharing one fixture branch name take turns failing.
//
// `supervisorBegin` memoises "where does this branch live" in a module-level
// Map — deliberately, and for a measured reason (twelve installed items
// provisioned one branch 48 times without it). Playwright reuses worker
// processes across files, and nineteen test files install a fake Supervisor by
// stubbing `global.fetch`. So the first file in a worker to ask about
// `bos/testfixture-follow-the-money` decided where it lived for every file
// after it, and the next one to ask was handed a data clone that does not
// exist from where it is standing:
//
//   Error: user-apps is not mounted for branch "bos/testfixture-follow-the-money"
//          (ENOENT); its content cannot be written there yet.
//       at branchDataRoot (src/lib/devharness/branch-data-root.ts:63)
//
// Five files shared that name. Which one failed depended on the order Playwright
// happened to pick, so the suite failed on a different test each run —
// item-binding-on-branch, then delegate-item-spec-path, then
// second-service-generalization — and passed entirely on the run after. That is
// AGENTS.md §3's "corrupts an innocent file that runs next, where the failure
// then surfaces", and it cost most of a diagnosis to attribute.
//
// Resetting the memo per test was tried first and is unsound: the reset would
// have to live in a module every file imports, and module caching binds a
// module-scope `test.beforeEach` to whichever file loaded it FIRST — so it
// works when that file runs alone and nowhere else. A unique name per file
// needs no coordination at all, and this check is what keeps it true.
test("no two test files that fake a Supervisor share a fixture branch name", async () => {
  const { readdirSync, readFileSync, statSync } = await import("fs");
  const { join } = await import("path");

  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === ".tmp" || name === "node_modules") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".test.ts")) files.push(p);
    }
  };
  walk("tests");

  const owners = new Map<string, string[]>();
  for (const file of files) {
    const src = readFileSync(file, "utf8");
    // Only files that stand up their OWN Supervisor can disagree about where a
    // branch lives; the rest may share a name harmlessly.
    if (!src.includes("BOS_SUPERVISOR_URL =")) continue;
    for (const match of new Set(src.match(/bos\/testfixture-[a-z0-9-]+/g) ?? [])) {
      owners.set(match, [...(owners.get(match) ?? []), file]);
    }
  }

  const shared = [...owners.entries()].filter(([, fs]) => fs.length > 1);
  expect(
    shared.map(([branch, fs]) => `${branch}: ${fs.join(", ")}`),
    "give each file its own fixture branch name — the Supervisor begin memo is keyed by branch and outlives the file that filled it",
  ).toEqual([]);
});

// A unique name per FILE is not enough on its own: tests INSIDE one file can
// share a fixture branch while each fakes a different worktree.
// tests/specs/spec-fs-core.test.ts did exactly that — `readRoot(): resolves
// through the Supervisor's mounted worktree` began the file's one fixture branch
// against its own scratch dir, the memo kept that answer, and `writeRoot():
// under the Supervisor, writes land in its mounted worktree` was handed the
// first test's (already deleted) worktree whenever the two shared a worker:
//
//   Error: Spec store "user-specs" is not mounted on branch "<that branch>":
//          mount did not complete for an unknown reason
//
// Deterministic with one worker:
//   npm run test:unit -- tests/specs/spec-fs-core.test.ts --workers=1
//
// The reset belongs IN the file's own stub — called on install and on restore —
// not in a shared module's `beforeEach` (see above for why that one is unsound).
// Standing up a fake Supervisor means whatever the previous one answered is no
// longer true, and putting it back must not leave this one's answers behind.
test("a test file that fakes the Supervisor's begin resets the begin memo in its stub", async () => {
  const { readdirSync, readFileSync, statSync } = await import("fs");
  const { join } = await import("path");

  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === ".tmp" || name === "node_modules") continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith(".test.ts")) files.push(p);
    }
  };
  walk("tests");

  const leaking = files.filter((file) => {
    const src = readFileSync(file, "utf8");
    // The memo only exists in a process that loaded BOS's own modules. A file
    // that fakes a Supervisor solely for child processes it spawns (the
    // live-deployment guard's own test) has nothing in-process to leak.
    const loadsBos = /from "(?:\.\.\/)+src\//.test(src);
    return loadsBos && src.includes("BOS_SUPERVISOR_URL =") && src.includes("/__supervisor/begin") && !src.includes("__resetBeginMemoForTest()");
  });
  expect(
    leaking,
    "call __resetBeginMemoForTest() when the stub is installed AND when it is restored — the begin memo is process-global and keyed by branch alone",
  ).toEqual([]);
});
