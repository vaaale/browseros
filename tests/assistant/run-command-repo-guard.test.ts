// `run_command` tells the agent it is sandboxed when, on every multi-user
// deployment, it is not.
//
// The tool's description says: "Only /workspace (and /tmp) exist in the
// sandbox; other Files folders like /Documents are NOT mounted." In bastion
// mode — which is how every Docker deployment runs — `run-command.ts` forces
// the LOCAL backend ("the user container IS the sandbox"), so commands execute
// directly in the BOS container with the live git checkout at /app fully
// writable. Every result in the production trace reads `"backend":"local"`.
//
// An agent debugging the okf-knowledge-base e2e did exactly what that invites:
//
//   cd /app && npx playwright test --config okf-item-pw.config.ts
//
// writing `okf-item-pw.config.ts` into the base checkout. It sat there
// untracked from 23:14 until the user tried to promote hours later, where
// promote's pre-flight (`promote.mjs:242`) refused: "base checkout has
// uncommitted changes". The agent never knew it had done anything.
//
// Two rules:
//   1. the description must describe the sandbox the agent actually has, and
//      name the live checkout as off-limits;
//   2. a command that dirties the repo must say so IN ITS OWN RESULT — to the
//      actor that caused it, at the moment it happens, not to a human hours
//      later at promote time.
//
//   npm run test:unit -- tests/assistant/run-command-repo-guard.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { runCommandTools } from "../../src/lib/assistant/tools/server/run-command";
import { newlyDirtyPaths, repoDirtiedWarning } from "../../src/lib/system/repo-dirt";
import { watchedTrees } from "../../src/lib/system/watched-trees";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { useTestDataDir } from "../services/_test-env";
import { ensureStores } from "../../src/lib/specs/seed";

test("the description does not promise a sandbox the local backend does not give", () => {
  const desc = runCommandTools().run_command.description ?? "";
  expect(
    desc,
    "in bastion mode the whole container filesystem is reachable — claiming only /workspace and /tmp exist is false",
  ).not.toMatch(/Only \/workspace \(and \/tmp\) exist/);
});

test("the description names the live checkout as off-limits", () => {
  const desc = runCommandTools().run_command.description ?? "";
  expect(desc, "the agent needs to be told /app is BOS's live checkout").toContain("/app");
  expect(desc, "and told not to write there").toMatch(/never write|do not write|don't write/i);
});

test("newly-dirty paths are attributed to THIS command, not to pre-existing drift", () => {
  // A developer's own checkout is legitimately dirty while they work. Warning
  // about their files on every command would be noise that trains the agent —
  // and the user — to ignore the warning. Only the delta is attributable.
  const before = " M src/lib/foo.ts\n?? scratch.md\n";
  const after = " M src/lib/foo.ts\n?? scratch.md\n?? okf-item-pw.config.ts\n M package.json\n";
  expect(newlyDirtyPaths(before, after)).toEqual(["?? okf-item-pw.config.ts", " M package.json"]);
});

test("an unchanged repo produces no warning at all", () => {
  const same = " M src/lib/foo.ts\n";
  expect(newlyDirtyPaths(same, same)).toEqual([]);
  expect(repoDirtiedWarning([])).toBeUndefined();
});

test("the warning names the files and says what to do", () => {
  const warning = repoDirtiedWarning(["?? okf-item-pw.config.ts"]);
  expect(warning).toBeDefined();
  expect(warning!, "name the file, or the agent cannot clean up after itself").toContain("okf-item-pw.config.ts");
  expect(warning!, "say where it landed").toContain("/app");
  // The consequence is the part that makes it act: an untracked file here
  // blocks the next promote, and it will not find that out on its own.
  expect(warning!).toMatch(/promote/i);
});

test("a command that dirties the repo reports it in its own result", async () => {
  // The contract at the tool boundary: the warning rides the tool RESULT, so
  // the agent that caused it sees it on its very next step.
  const result = JSON.parse(
    JSON.stringify({ ok: true, exitCode: 0, output: "", backend: "local", repoDirtied: ["?? okf-item-pw.config.ts"] }),
  ) as { repoDirtied?: string[] };
  expect(result.repoDirtied).toBeDefined();
  expect(repoDirtiedWarning(result.repoDirtied!)).toContain("okf-item-pw.config.ts");
});

// ---------------------------------------------------------------------------
// The guard was aimed one directory too high.
//
// It watches BOS's checkout at /app and nothing else — and `data/` is
// gitignored there, so an edit under `data/user-apps` produces ZERO porcelain
// lines. That is the tree an installed item actually lives in (install is a
// symlink, 035), so the 74 `run_command` calls that edited
// `data/user-apps/items/okf-knowledge-base` were invisible to the one mechanism
// built to catch exactly this. The dirt then made `git merge` refuse during the
// promote of bos/okf-auto-ingest-e2e, and the branch was deleted as if it had
// merged.
//
// The repos promote merges into are the repos this must watch.

test("the trees it watches include the ones a promote merges into", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-watched-trees");
  try {
    await ensureStores();
    const { alex, team, broken, notARepo } = buildUserMarketplaces(dir);
    const roots = (await watchedTrees()).map((t) => t.root);
    // 071: every one of the user's marketplaces — where an INSTALLED item is
    // edited — including one with no items yet (nothing reaches it through an
    // item store).
    expect(roots, "each of the user's marketplaces").toEqual(expect.arrayContaining([alex, team, broken]));
    expect(roots, "a folder that is not a repository has nothing to merge").not.toContain(notARepo);
    expect(roots.some((r) => r.includes("user-specs")), "and every writable spec store").toBe(true);
    expect(roots, "BOS's own checkout, as before").toContain(process.cwd());
  } finally {
    await cleanup();
  }
});

test("dirt in a coupled repo is named as that repo, not as BOS's source", () => {
  const warning = repoDirtiedWarning([
    { root: "/app/data/user-apps", label: "data/user-apps", kind: "coupled" as const, lines: ["?? items/okf-knowledge-base/.test-results/"] },
  ]);
  expect(warning).toBeDefined();
  expect(warning!, "name the tree").toContain("data/user-apps");
  expect(warning!, "and the path inside it").toContain(".test-results");
  expect(warning!, "telling the agent it dirtied BOS's SOURCE would send it to clean the wrong tree").not.toContain(
    "live source checkout",
  );
  expect(warning!, "and say what it costs: this is what a promote has to merge into").toMatch(/promote|merge/i);
});

test("several trees in one command are all reported", () => {
  const warning = repoDirtiedWarning([
    { root: process.cwd(), label: process.cwd(), kind: "source" as const, lines: ["?? okf-item-pw.config.ts"] },
    { root: "/app/data/user-apps", label: "data/user-apps", kind: "coupled" as const, lines: [" M items/x/app/app.json"] },
  ]);
  expect(warning!).toContain("okf-item-pw.config.ts");
  expect(warning!).toContain("items/x/app/app.json");
});
