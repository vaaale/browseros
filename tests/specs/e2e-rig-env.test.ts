import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { tmpdir } from "os";
import { join } from "path";
import { DEFAULT_RIG_ROOT, rigEnv, rigPaths, rigOrigins, rigRoot, snapshotDiff, suiteDataDir } from "../../e2e/rig/env.mjs";
import { spawnReport } from "../../e2e/rig/spawn-report.mjs";

// The e2e rig's environment, as a contract rather than a shell incantation.
//
// Assembling it by hand on 2026-10-11 produced every failure mode this file
// now pins:
//
//   * a bare `next dev` with no Supervisor — so every test needing a branch, a
//     preview or a worktree was unrunnable, not failing;
//   * `reuseExistingServer: true`, which adopted a dev server that had never
//     been configured for the suite;
//   * and, worst, a Supervisor pointed at the developer's own checkout: it
//     adopted the current branch as base and REAPED two real feature branches
//     that were merged into it. Correct behaviour for the Supervisor; not
//     something running tests may do.
//
// e2e/global-setup.ts once wrote `setupComplete` into `process.cwd()/data`,
// and said so: "until BOS supports a separate data dir (DataFS), e2e runs
// against the app's real data dir". That is the hazard, and the reason every
// writable path here has to be asserted, not eyeballed — on BOTH sides: the
// instance's (rigEnv) and the suite's (suiteDataDir).
//
//   npm run test:unit -- tests/specs/e2e-rig-env.test.ts

const ROOT = "/tmp/bos-e2e-rig-test";

test("every path the instance can write is inside the rig root", () => {
  const env = rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190 });
  const writable = ["BOS_CANONICAL_DATA", "BOS_DATA_DIR", "BOS_WORKTREES", "BOS_DATA_CLONES", "BOS_REPO"];
  for (const key of writable) {
    expect(env[key], `${key} must be set — an unset path falls back to the repo`).toBeTruthy();
    expect(env[key]!.startsWith(ROOT + "/"), `${key} = ${env[key]} escapes the rig root`).toBe(true);
  }
});

test("the instance's repository is the rig's clone, never the developer's checkout", () => {
  // FR-002. This is what makes branch reaping and `git clean` harmless: the
  // Supervisor adopts the current branch of whatever repo it is given.
  const env = rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190 });
  expect(env.BOS_REPO).toBe(join(ROOT, "repo"));
  expect(env.BOS_REPO).not.toBe(process.cwd());
});

test("ports are the rig's own, and base is told where the Supervisor is", () => {
  const env = rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190 });
  expect(env.BOS_PORT_BASE).toBe("3100");
  expect(env.BOS_PUBLIC_PORT).toBe("8190");
  // Not 3000/8090: a rig that squats the conventional ports cannot run beside
  // the BOS the developer is already using, and SC-003 asks it never to adopt
  // one either.
  expect(env.BOS_PORT_BASE).not.toBe("3000");
});

test("the scripted assistant provider is on, so a chat test is deterministic", () => {
  // playwright.config.ts sets BOS_E2E_SCRIPTED through `webServer.env`, which
  // only applies when Playwright starts the server itself. The rig starts it,
  // so the rig owns this.
  expect(rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190 }).BOS_E2E_SCRIPTED).toBe("1");
});

test("base runs in dev mode by default, and production is a deliberate flag", () => {
  expect(rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190 }).BOS_BASE_DEV).toBe("1");
  expect(rigEnv({ root: ROOT, basePort: 3100, publicPort: 8190, prod: true }).BOS_BASE_DEV).toBe("");
});

test("rigPaths names every directory the rig creates, so teardown can be total", () => {
  const p = rigPaths(ROOT);
  expect(Object.values(p).every((v) => v === ROOT || v.startsWith(ROOT + "/"))).toBe(true);
  expect(Object.keys(p).sort()).toEqual(["clones", "data", "repo", "root", "worktrees"]);
});

test("a snapshot difference is reported, not shrugged off", () => {
  // SC-001 is checked by the rig, not by a human running `git branch`. The run
  // that prompted this lost two branches and nothing noticed until a diff.
  const before = { branches: ["claude", "bos/testfixture-work"], ports: [] as string[] };
  const after = { branches: ["claude"], ports: [] as string[] };
  const diff = snapshotDiff(before, after);
  expect(diff).toBeTruthy();
  expect(diff!).toContain("bos/testfixture-work");
  expect(snapshotDiff(before, before)).toBeNull();
});

// The rig addresses the instance by NAME, never by IP.
//
// Next's dev server refuses to serve dev resources to an origin it does not
// trust, and logs it: "Blocked cross-origin request to Next.js dev resource
// /_next/webpack-hmr from 127.0.0.1". The page still server-renders, so the
// desktop and dock look correct — and nothing works, because the client never
// finishes booting. A dock click did nothing at all for 90 seconds; over
// `localhost` the same click opened the window in 678 ms.
//
// This is pinned because the symptom accuses the product: "the desktop is
// broken" is where half an evening went before the server's own log named it.
// Swapping it back to an IP for "determinism" would cost that evening again.
test("the rig addresses the instance as localhost, not an IP", () => {
  const origins = rigOrigins({ basePort: 3100, publicPort: 8190 });
  expect(origins.base).toBe("http://localhost:3100");
  expect(origins.supervisor).toBe("http://localhost:8190");
  for (const url of Object.values(origins)) {
    expect(/\d+\.\d+\.\d+\.\d+/.test(url), `${url} is an IP — Next dev will refuse its own dev resources`).toBe(false);
  }
});

// The suite writes its fixtures where the instance READS them.
//
// REPRODUCTION (2026-10-15): four specs — 039, 040, 045 and build-studio —
// each resolved their own data dir:
//
//     const DATA_DIR = process.env.BOS_DATA_DIR?.trim() || path.join(process.cwd(), "data");
//
// That line predates the rig. Under it, nothing sets BOS_DATA_DIR for the
// suite (the rig sets it for the INSTANCE), so every fixture went into the
// developer's own `data/` — an installed fixture app or service the rig's
// instance never saw, and test debris left in a real data dir whenever a run
// died before its afterAll. Six of their tests failed against the rig for that
// reason alone:
//
//   BOS_DATA_DIR=/tmp/scratch npm run e2e:rig run -- e2e/040-assistant-broker-capability.spec.ts \
//     e2e/039-service-tool-exposure.spec.ts e2e/045-method-packs.spec.ts e2e/build-studio.spec.ts
test("the suite's data dir is the instance's data dir, for any rig root", () => {
  for (const env of [{}, { BOS_E2E_RIG_ROOT: ROOT }]) {
    const root = rigRoot(env);
    expect(suiteDataDir(env)).toBe(rigEnv({ root, basePort: 3100, publicPort: 8190 }).BOS_DATA_DIR);
  }
  expect(rigRoot({})).toBe(DEFAULT_RIG_ROOT);
  expect(rigRoot({ BOS_E2E_RIG_ROOT: ROOT })).toBe(ROOT);
});

test("the developer's own BOS_DATA_DIR cannot redirect the suite's fixtures", () => {
  // A shell that runs BOS with a custom data dir must not make the suite write
  // there — the instance under test never reads it.
  expect(suiteDataDir({ BOS_DATA_DIR: "/home/someone/bos-data" })).toBe(join(DEFAULT_RIG_ROOT, "data"));
  expect(suiteDataDir({})).not.toBe(join(process.cwd(), "data"));
});

/** Specs that start their OWN instance, with its own data dir, and so are
 *  exempt. Each entry needs a reason. */
const OWN_INSTANCE: Record<string, string> = {
  "follow-the-money.spec.ts": "spawns its own `next start` against a preview's data clone; never touches the rig's instance",
};

test("no spec resolves the instance's data dir itself", () => {
  const dir = join(__dirname, "..", "..", "e2e");
  const offenders: string[] = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".ts"))) {
    if (OWN_INSTANCE[name]) continue;
    const src = readFileSync(join(dir, name), "utf8");
    if (/process\.env\.BOS_DATA_DIR/.test(src) || /process\.cwd\(\),\s*["']data["']/.test(src)) offenders.push(name);
  }
  expect(offenders, "use suiteDataDir() from e2e/rig/env.mjs").toEqual([]);
});

// ---------------------------------------------------------------------------
// The spawn meter (spec 058 design §3.9): opt-in, and what it reports.

test("the spawn meter is off unless asked for, and keeps inherited NODE_OPTIONS when on", () => {
  const off = rigEnv({ root: ROOT });
  expect(off.NODE_OPTIONS).toBeUndefined();
  expect(off.BOS_RIG_SPAWN_METER).toBeUndefined();

  const on = rigEnv({ root: ROOT, spawnMeter: "/tmp/meter.jsonl", nodeOptions: "--max-old-space-size=8192" });
  expect(on.BOS_RIG_SPAWN_METER).toBe("/tmp/meter.jsonl");
  const preload = join(process.cwd(), "e2e", "rig", "spawn-meter.cjs");
  expect(existsSync(preload)).toBe(true);
  expect(on.NODE_OPTIONS).toBe(`--max-old-space-size=8192 --require ${preload}`);
});

test("the meter records each spawn of the process it is preloaded into: who spawned what, and the blocked ms", () => {
  const dir = mkdtempSync(join(tmpdir(), "bos-058-meter-"));
  try {
    const file = join(dir, "meter.jsonl");
    const env = { ...process.env, BOS_RIG_SPAWN_METER: file };
    delete env.NODE_OPTIONS;
    const script = join(dir, "spawner.js");
    writeFileSync(script, "require('child_process').execFile('true', ['x'], () => {});\n");
    execFileSync(process.execPath, ["--require", join(process.cwd(), "e2e", "rig", "spawn-meter.cjs"), script], { env });
    const rows = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ file: "true", args: ["x"], argv1: script });
    expect(typeof rows[0].pid).toBe("number");
    expect(typeof rows[0].ppid).toBe("number");
    expect(rows[0].ms).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the spawn report sums blocked time per spawning process, with Next's own workers apart", () => {
  const rows = [
    { pid: 10, ppid: 1, argv1: "/r/node_modules/next/dist/server/lib/start-server.js", file: "git", args: ["status"], ms: 250 },
    { pid: 10, ppid: 1, argv1: "/r/node_modules/next/dist/server/lib/start-server.js", file: "git", args: ["log"], ms: 300 },
    { pid: 10, ppid: 1, argv1: "/r/node_modules/next/dist/server/lib/start-server.js", file: "/usr/bin/node", args: ["/r/node_modules/next/dist/compiled/jest-worker/processChild.js"], ms: 40 },
    { pid: 5, ppid: 1, argv1: "/r/tools/supervisor/supervisor.mjs", file: "git", args: ["worktree", "add"], ms: 12 },
  ];
  expect(spawnReport(rows)).toEqual({
    server: { spawns: 2, ms: 550 },
    serverNextInternal: { spawns: 1, ms: 40 },
    supervisor: { spawns: 1, ms: 12 },
    other: { spawns: 0, ms: 0 },
  });
});
