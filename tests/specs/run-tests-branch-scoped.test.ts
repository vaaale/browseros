// A test run belongs to a BRANCH. `buildstudio_run_tests` ran base's copy.
//
// From the real conversation (c-mv2drxpxltvq, 2026-10-10), all four calls:
//
//   {"featurePath":"item-okf-knowledge-base"}
//     -> Error: "item-okf-knowledge-base" does not point to a feature folder.
//   {"featurePath":"item-okf-knowledge-base/okf-knowledge-base"}
//     -> Tests failed (0 passed, 1 failed) but writing test-results.md failed:
//        Store … needs an active feature branch … Call dev_branch_request …
//
// Three defects, in four calls:
//
//  1. An item store is FLAT (`item-<id>/spec.md`). Demanding a trailing feature
//     segment refused its own id, so the agent invented a second one to get
//     past the guard — and every artifact thereafter was written into a folder
//     that does not exist (`…/spec/okf-knowledge-base/test-results.md` is on
//     user-apps main today because of this).
//  2. The RUN was not gated on a branch while the WRITE was. Call two executed
//     the entire suite against base, then refused to save the result. The gate
//     existed, one step too late.
//  3. Even with a branch, the item resolved through `listStores()` — which
//     records base first on purpose — so the run exercised base's copy of the
//     item while the branch held the change under test. Its specs went to the
//     branch; its tests ran somewhere else.
//
// (3) is the defect. (2) is what made it cost a promote: the run dirtied the
// canonical user-apps checkout, `git merge` then refused, and the branch was
// deleted as if it had merged.
//
// (071: "user-apps" above is the pre-071 name of the user's marketplace.)
//
//   npm run test:unit -- tests/specs/run-tests-branch-scoped.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import { join } from "path";
import { mkdirSync, writeFileSync, existsSync, readFileSync } from "fs";
import { execFileSync } from "child_process";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/specs/run-tests/route";
import { _setPlaywrightForTests } from "../../src/lib/specs/run-tests";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { stubConversationBranch } from "./_conversation-branch";

const ITEM = "okf-knowledge-base";
const STORE = `item-${ITEM}`;
const BRANCH = "bos/testfixture-okf-ingest";
/** The user's marketplace the item lives in (071). */
const MARKETPLACE = "own";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

/** A marketplace repo holding the item, with its e2e and its own config —
 *  the layout AGENTS.md §3 specifies. `marker` distinguishes the two copies.
 *  071: the user's marketplace is `user-marketplaces/<id>` (was `user-apps`),
 *  in base and in the branch's data clone alike. */
function layOutUserApps(root: string, marker: string): string {
  const apps = join(root, "user-marketplaces", MARKETPLACE);
  mkdirSync(join(apps, "items", ITEM, "e2e"), { recursive: true });
  mkdirSync(join(apps, "items", ITEM, "spec"), { recursive: true });
  git(apps, ["init", "-q", "-b", "main"]);
  writeFileSync(join(apps, "marketplace.json"), JSON.stringify({ id: MARKETPLACE, name: "My Apps", version: "1.0.0", items: [] }, null, 2));
  writeFileSync(join(apps, "items", ITEM, "spec", "spec.md"), `# ${ITEM}\n`);
  writeFileSync(join(apps, "items", ITEM, "e2e", `${ITEM}.spec.ts`), `// ${marker}\n`);
  writeFileSync(join(apps, "items", ITEM, "playwright.config.ts"), `// ${marker}\nexport default {};\n`);
  git(apps, ["add", "-A"]);
  git(apps, ["commit", "-q", "-m", "item"]);
  return apps;
}

/** A Supervisor whose data clone for BRANCH is `cloneDir`, and whose preview
 *  is in `previewState`. */
function fakeSupervisor(cloneDir: string, previewState: "ready" | "building" | "none") {
  const prevUrl = process.env.BOS_SUPERVISOR_URL;
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  __resetBeginMemoForTest();
  const realFetch = global.fetch;
  global.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes("/__supervisor/begin")) {
      return new Response(JSON.stringify({ ok: true, branch: BRANCH, worktree: join(cloneDir, "worktree"), dataDir: cloneDir }), { status: 200 });
    }
    if (url.includes("/__supervisor/state")) {
      return new Response(
        JSON.stringify({
          ok: true,
          base: { port: 3000, state: "ready" },
          previews: previewState === "none" ? [] : [{ branch: BRANCH, port: 3002, state: previewState }],
        }),
        { status: 200 },
      );
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  }) as typeof fetch;
  return () => {
    if (prevUrl === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prevUrl;
    global.fetch = realFetch;
    __resetBeginMemoForTest();
  };
}

interface Ran {
  cwd?: string;
  configPath?: string;
  env?: Record<string, string>;
}

/** Records what WOULD have run, and reports one passing test. */
function recordingPlaywright(): { runs: Ran[] } {
  const runs: Ran[] = [];
  _setPlaywrightForTests(async (_spec, opts) => {
    runs.push({ cwd: opts?.cwd, configPath: opts?.configPath, env: opts?.env });
    return { stdout: JSON.stringify({ stats: { expected: 3, unexpected: 0, flaky: 0, skipped: 0 } }), stderr: "", exitCode: 0 };
  });
  return { runs };
}

/** `branch` is the CONVERSATION's branch: the route resolves it from the
 *  conversation id (005 FR-012) and takes none from the request. */
async function runTests({ branch, ...body }: Record<string, unknown>) {
  const conv = stubConversationBranch();
  try {
    conv.set(typeof branch === "string" ? branch : undefined);
    const res = await POST(new NextRequest("http://localhost/api/specs/run-tests", { method: "POST", body: JSON.stringify({ ...body, conversationId: conv.id }) }));
    return (await res.json()) as { error?: string; summary?: string; ok?: boolean };
  } finally {
    conv.restore();
  }
}

/** Base + a branch data clone, both holding the item — and BRANCH tied to the
 *  item's marketplace (071: a branch couples only the marketplace its scope
 *  names, so the clone's copy is this branch's only when the scope says so). */
async function useTwoTrees(name: string) {
  // eslint-disable-next-line react-hooks/rules-of-hooks -- a test fixture, not a hook
  const { dir, cleanup } = useTestDataDir(name);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: MARKETPLACE, itemId: ITEM });
  const baseApps = layOutUserApps(dir, "BASE COPY");
  // INSIDE the test data dir, so cleanup() takes it with everything else — a
  // sibling directory survives the run and the next one finds a repo with
  // nothing to commit. Base's item scan only ever reads
  // <dataDir>/user-marketplaces, so a nested clone is invisible to it.
  const clone = join(dir, "preview-data");
  mkdirSync(clone, { recursive: true });
  const branchApps = layOutUserApps(clone, "BRANCH COPY");
  return { dir, baseApps, clone, branchApps, cleanup };
}

test("an item store is addressable by its own id — no invented feature segment", async () => {
  const { clone, cleanup } = await useTwoTrees("run-tests-flat-id");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    const res = await runTests({ featurePath: STORE, branch: BRANCH });
    expect(res.error ?? "", "an item's spec is flat; its own id IS the unit id").not.toContain("does not point to a feature folder");
    expect(runs.length, "and it actually ran").toBe(1);
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("without a feature branch the run is REFUSED — not run against base and refused afterwards", async () => {
  const { baseApps, clone, cleanup } = await useTwoTrees("run-tests-no-branch");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    const res = await runTests({ featurePath: STORE });

    expect(res.error ?? "").toContain("dev_branch_request");
    expect(runs, "nothing may run: the suite executed against base before the write was refused").toEqual([]);
    // FR-001c: a refusal that already created a directory is not a refusal.
    expect(git(baseApps, ["status", "--porcelain"]), "base's checkout must be untouched").toBe("");
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("with a branch, the tests run from the BRANCH's copy of the item", async () => {
  const { baseApps, clone, branchApps, cleanup } = await useTwoTrees("run-tests-branch-tree");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    const res = await runTests({ featurePath: STORE, branch: BRANCH });
    expect(res.error ?? "").toBe("");

    expect(runs.length).toBe(1);
    expect(runs[0].cwd, "the branch's item, not base's").toBe(join(branchApps, "items", ITEM));
    expect(runs[0].configPath).toBe(join(branchApps, "items", ITEM, "playwright.config.ts"));
    // The thing that proves it: the two copies differ, and the one that ran is
    // the branch's.
    expect(readFileSync(join(runs[0].cwd!, "playwright.config.ts"), "utf8")).toContain("BRANCH COPY");
    // FR-004: nothing a test run produces may appear in a canonical checkout.
    expect(git(baseApps, ["status", "--porcelain"]), "base's checkout must stay clean").toBe("");
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("the results artifact lands at the item's spec root, on the branch", async () => {
  const { baseApps, clone, branchApps, cleanup } = await useTwoTrees("run-tests-artifact");
  const restore = fakeSupervisor(clone, "ready");
  recordingPlaywright();
  try {
    const res = await runTests({ featurePath: STORE, branch: BRANCH });
    expect(res.error ?? "").toBe("");

    const onBranch = join(branchApps, "items", ITEM, "spec", "test-results.md");
    expect(existsSync(onBranch), `expected ${onBranch}`).toBe(true);
    // Not in the phantom folder the invented path segment created, and not in
    // base's tree at all.
    expect(existsSync(join(branchApps, "items", ITEM, "spec", ITEM, "test-results.md"))).toBe(false);
    expect(existsSync(join(baseApps, "items", ITEM, "spec", "test-results.md"))).toBe(false);
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("a preview that is not ready refuses the run — an unready pin falls back to BASE in silence", async () => {
  // `pinnedVersion` honours the pin cookie only while that preview is "ready";
  // a building or stopped one resolves to base, deliberately and silently
  // (control.mjs: "never a 502"). Correct for a browser, catastrophic for a
  // test run, which would then report base's behaviour as the branch's.
  const { clone, cleanup } = await useTwoTrees("run-tests-preview-cold");
  const restore = fakeSupervisor(clone, "building");
  const { runs } = recordingPlaywright();
  try {
    const res = await runTests({ featurePath: STORE, branch: BRANCH });

    expect(res.error ?? "").toMatch(/preview/i);
    expect(res.error ?? "", "say how to get one, rather than testing the wrong tree").toMatch(/build/i);
    expect(runs).toEqual([]);
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("the run is pointed at the branch's preview, through the Supervisor's origin", async () => {
  // The service path an item's e2e drives (`/__supervisor/services/<id>/`) is
  // routed on the Supervisor's listener alone — a preview's own Next port does
  // not serve it. The Supervisor picks the version from the `bos_pin` cookie
  // (control.mjs resolveServicePort -> pinnedVersion), so the origin is the
  // Supervisor's and the branch is passed for the item's config to pin with.
  const { clone, cleanup } = await useTwoTrees("run-tests-preview-url");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    await runTests({ featurePath: STORE, branch: BRANCH });
    expect(runs.length).toBe(1);
    expect(runs[0].env?.BOS_PREVIEW_URL, "the Supervisor's origin").toBe("http://fake-supervisor.invalid");
    expect(runs[0].env?.BOS_PIN_BRANCH, "which version that origin should serve").toBe(BRANCH);
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

// ---------------------------------------------------------------------------
// FR-003: a repo-rooted store has the same defect through a different door.
//
// Its tests live in BOS's own `e2e/`, and the run used `process.cwd()` — base's
// live checkout. Worse than the item case, because BOS's root
// playwright.config.ts carries `webServer: { url: BOS_E2E_BASE_URL ||
// "http://localhost:3000", reuseExistingServer: true }`: with the default, a
// run finds BASE already listening on 3000 and tests it, reporting the result
// as the branch's. If nothing is listening it starts `npm run dev` instead —
// minutes of side effect, on base's port.
//
// The two unknowns the spec left open are answered: worktrees DO get
// node_modules (worktree.mjs copies REPO's in with --reflink=auto, and a
// worktree missing them is torn down as unhealthy), and the suite needs no
// build because it drives a RUNNING server — the preview's.

function layOutRepoStore(worktree: string): string {
  const feature = "alpha/001-thing";
  mkdirSync(join(worktree, "e2e"), { recursive: true });
  writeFileSync(join(worktree, "e2e", "001-thing.spec.ts"), "// the BRANCH's copy of the suite\n");
  // beginPreview mounts every coupled spec store into the worktree at
  // specs/<id> — that mount is where a branch-scoped spec write lands, so a
  // fixture without it tests a shape the product never has.
  mkdirSync(join(worktree, "specs", "user-specs", feature), { recursive: true });
  writeFileSync(join(worktree, "specs", "user-specs", "spec-store.json"), JSON.stringify({ id: "user-specs", label: "User Specs", owner: "user", writable: true }, null, 2));
  writeFileSync(join(worktree, "specs", "user-specs", feature, "spec.md"), "# Thing\n");
  // ...and the mount is a git WORKTREE of the store repo, so writes commit.
  const mount = join(worktree, "specs", "user-specs");
  git(mount, ["init", "-q", "-b", BRANCH.replace(/\//g, "-")]);
  git(mount, ["add", "-A"]);
  git(mount, ["commit", "-q", "-m", "store"]);
  return feature;
}

test("a repo-rooted store runs from the BRANCH's worktree, against the preview", async () => {
  const { dir, clone, cleanup } = await useTwoTrees("run-tests-repo-store");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    await ensureStores();
    await ensureBuiltinMethod();
    // A user-specs feature is BrowserOS work: a branch for it couples
    // user-specs (the results file lands there), where useTwoTrees' item
    // scope would couple only the marketplace.
    await setBranchScope(BRANCH, { kind: "bos-core" });
    const userSpecs = join(specsRoot(), "user-specs");
    const feature = layOutRepoStore(join(clone, "worktree"));
    mkdirSync(join(userSpecs, feature), { recursive: true });
    writeFileSync(join(userSpecs, feature, "spec.md"), "# Thing\n");

    const res = await runTests({ featurePath: `user-specs/${feature}`, branch: BRANCH });
    expect(res.error ?? "").toBe("");

    expect(runs.length).toBe(1);
    expect(runs[0].cwd, "the branch's worktree, not BOS's live checkout").toBe(join(clone, "worktree"));
    // Without this, `reuseExistingServer` finds base on :3000 and tests it.
    expect(runs[0].env?.BOS_E2E_BASE_URL, "the preview's own origin").toBe("http://127.0.0.1:3002");
    expect(dir).toBeTruthy();
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});

test("a repo-rooted store is refused without a branch, in the same words", async () => {
  const { clone, cleanup } = await useTwoTrees("run-tests-repo-no-branch");
  const restore = fakeSupervisor(clone, "ready");
  const { runs } = recordingPlaywright();
  try {
    await ensureStores();
    await ensureBuiltinMethod();
    // A user-specs feature is BrowserOS work: a branch for it couples
    // user-specs (the results file lands there), where useTwoTrees' item
    // scope would couple only the marketplace.
    await setBranchScope(BRANCH, { kind: "bos-core" });
    const userSpecs = join(specsRoot(), "user-specs");
    const feature = layOutRepoStore(join(clone, "worktree"));
    mkdirSync(join(userSpecs, feature), { recursive: true });
    writeFileSync(join(userSpecs, feature, "spec.md"), "# Thing\n");

    const res = await runTests({ featurePath: `user-specs/${feature}` });

    expect(res.error ?? "").toContain("dev_branch_request");
    expect(runs, "one gate, every store kind").toEqual([]);
  } finally {
    restore();
    _setPlaywrightForTests(null);
    await cleanup();
  }
});
