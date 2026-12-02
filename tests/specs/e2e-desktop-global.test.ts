import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import path from "path";
import config from "../../playwright.config";
import { runPasses, listedCount } from "../../e2e/rig/passes.mjs";

// A spec whose state takes over EVERY tab gets the desktop to itself.
//
//   npm run test:unit -- tests/specs/e2e-desktop-global.test.ts
//
// e2e/031's SC-009 failed in three full runs out of three, each time differently
// ("strict mode violation: getByTestId('assistant-v2') resolved to 2 elements",
// "<div … data-testid="window-build-studio"> subtree intercepts pointer
// events"). The video shows why: two seconds in, Build Studio opens by itself
// on its conflict pane, over the chat the test is driving. e2e/035, on the
// other worker, had a conflict session live — and a live conflict session is
// pushed into every tab by design (ConflictLaunch, 035 FR-007/FR-024). Its
// beforeEach also abandons EVERY session, so two of its own tests in parallel
// close each other's.
//
// Playwright's `dependencies` alone would order it, but skip it whenever any
// earlier test failed — measured. So the config orders it for a direct
// `playwright test`, and the rig runs it as its own pass with `--no-deps`.

const ROOT = path.join(__dirname, "..", "..");

/** The spec files a pass would run — listed with the pass's own `--no-deps`,
 *  since `--project=X` alone lists X's dependencies too. */
function listed(project: string): string[] {
  const out = execFileSync("npx", ["playwright", "test", "--list", `--project=${project}`, "--no-deps"], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, BOS_E2E_REUSE: "1" },
  });
  return [...new Set([...out.matchAll(/› (\S+\.spec\.ts):\d+:\d+ ›/g)].map((m) => m[1]))];
}

// e2e/061 joined it with 064: voice output and the voice engine are GLOBAL
// settings, and every page that starts a run while they are on speaks it
// through the selected engine. 061 selects a recording engine and asserts the
// exact text it heard — so e2e/064's Assistant replies, running on the other
// worker, were recorded into 061's SC-002 ("Assistant one. A poem about rain
// [run-…] Assistant two. …"). Any chat spec could do the same.
// e2e/066 joined for the same reason: it selects a recording engine as the
// global one and asserts every segment it heard.
// e2e/067-prepare-turn installs a hook set scoped to BOS's chats: while it is
// installed, EVERY BOS chat run on the rig selects it (067 design §8a).
// e2e/070 sets the global voice engine and voice output, switches output off
// with the speaker button, and turns an audio sink on — every tab's speech.
// e2e/071 adds marketplaces of the user's: while there is more than one, EVERY
// spec's "new app" flow stops to ask which marketplace.
const DESKTOP_GLOBAL_SPECS = ["035-conflict-resolution.spec.ts", "061-app-voice.spec.ts", "066-conversation-voices.spec.ts", "067-prepare-turn.spec.ts", "070-streamed-speech.spec.ts", "071-multiple-marketplaces.spec.ts"];

test("035, 061, 066, 067-prepare-turn, 070 and 071 run only in the desktop-global project, and nothing else does", () => {
  test.setTimeout(60_000);
  expect(listed("desktop-global").sort()).toEqual(DESKTOP_GLOBAL_SPECS);
  for (const spec of DESKTOP_GLOBAL_SPECS) expect(listed("chromium")).not.toContain(spec);
});

test("the desktop-global project follows chromium, one test at a time", () => {
  const project = config.projects!.find((p) => p.name === "desktop-global")!;
  expect(project.dependencies).toEqual(["chromium"]);
  expect(project.workers).toBe(1);
});

/** A `count` that answers per project, and checks it is asked about exactly
 *  the arguments the pass then runs with. */
const counting = (counts: Record<string, number>) => async (args: string[]) => {
  const project = args.find((a) => a.startsWith("--project="))!.slice("--project=".length);
  if (project === "desktop-global") expect(args).toContain("--no-deps");
  return counts[project];
};

test("the rig runs desktop-global after chromium, without deps, even when chromium failed", async () => {
  const calls: string[][] = [];
  const code = await runPasses(["e2e/0"], async (args) => {
    calls.push(args);
    return args.includes("--project=chromium") ? 1 : 0;
  }, counting({ chromium: 3, "desktop-global": 2 }));
  expect(calls).toEqual([
    ["--project=chromium", "e2e/0"],
    ["--project=desktop-global", "--no-deps", "e2e/0"],
  ]);
  expect(code).toBe(1);
});

test("a pass's failure is the run's failure, whichever pass it was", async () => {
  const both = counting({ chromium: 1, "desktop-global": 1 });
  expect(await runPasses([], async (args) => (args.includes("--project=desktop-global") ? 1 : 0), both)).toBe(1);
  expect(await runPasses([], async () => 0, both)).toBe(0);
});

test("a pass the filter leaves empty is skipped; a filter that matches nothing fails", async () => {
  const calls: string[][] = [];
  const run = async (args: string[]) => (calls.push(args), 0);
  expect(await runPasses(["e2e/035-conflict-resolution.spec.ts"], run, counting({ chromium: 0, "desktop-global": 4 }))).toBe(0);
  expect(calls).toEqual([["--project=desktop-global", "--no-deps", "e2e/035-conflict-resolution.spec.ts"]]);

  calls.length = 0;
  expect(await runPasses(["e2e/no-such"], run, counting({ chromium: 0, "desktop-global": 0 }))).toBe(1);
  expect(calls).toEqual([]);
});

// 065 found the rig's REAL count failing where the faked one above cannot:
// `npm run e2e:rig run -- e2e/065-…spec.ts` ran its chromium pass green, then
// crashed listing the empty desktop-global pass — Playwright exits 1 on "No
// tests found" (printing "Total: 0 tests"), and `promisify(execFile)` turned
// that exit into a rejection. So every filtered run of chromium-only specs
// ended in an exception instead of skipping the empty pass. Driven for real.
test("the rig's real count reads an empty pass as 0, not as a failure", async () => {
  test.setTimeout(60_000);
  const env = { ...process.env, BOS_E2E_REUSE: "1" };
  expect(await listedCount(["--project=desktop-global", "--no-deps", "e2e/055-apps-tab-notices.spec.ts"], env)).toBe(0);
  expect(await listedCount(["--project=chromium", "e2e/055-apps-tab-notices.spec.ts"], env)).toBe(2);
});
