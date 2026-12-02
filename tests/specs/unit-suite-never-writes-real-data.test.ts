// Reproduction: the unit suite wrote its log records into the developer's own
// data directory.
//
// `data/logs/timeline-2026-10-18.jsonl` on a developer machine held 4,678
// records from this suite — "system VFS mounts registered" for
// `tests/services/.tmp/file-tools-a-traversal-path-cannot--…`, and the like.
// useTestDataDir pins BOS_DATA_DIR per test and RESTORES it at cleanup — to
// unset, on a developer machine. The logger buffers and flushes on a 1.5 s
// timer, so a record logged near the end of a test is written after its
// cleanup, through dataDir(), which then falls back to `<cwd>/data`: the
// developer's. Inside a deployment the restored value is the deployment's own
// BOS_DATA_DIR — its live data. Anything else that resolves a data path between
// two tests lands there the same way.
//
// So every worker starts on a scratch data root of its own
// (tests/_no-live-deployment.cjs), and a test's cleanup restores to that. A
// root already inside the suite's own sandbox — a child process a test spawned
// with its test's data dir — is kept.
//
// Run as CHILD processes with the variables set the way production has them: the
// guard runs at worker start, before any test file loads, where no same-process
// assertion can see it.
//
//   npm run test:unit -- tests/specs/unit-suite-never-writes-real-data.test.ts

import { test, expect } from "@playwright/test";
import { execFile } from "child_process";
import { promisify } from "util";
import { join } from "path";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";

const REPO_ROOT = join(__dirname, "..", "..");
const GUARD = join(REPO_ROOT, "tests", "_no-live-deployment.cjs");
const SANDBOX = join(REPO_ROOT, "tests", "services", ".tmp");
const exec = promisify(execFile);

const ROOTS = ["BOS_DATA_DIR", "BOS_CANONICAL_DATA", "BOS_SPECS_ROOT"] as const;

/** The data roots a guarded child process ends up with. */
async function rootsInChild(env: Record<string, string | undefined>): Promise<Record<string, string | undefined>> {
  const childEnv: Record<string, string | undefined> = { ...process.env };
  for (const name of ROOTS) delete childEnv[name];
  Object.assign(childEnv, env);
  const script = `process.stdout.write(JSON.stringify(Object.fromEntries(${JSON.stringify(ROOTS)}.map((k) => [k, process.env[k]]))))`;
  const { stdout } = await exec(process.execPath, ["--require", GUARD, "-e", script], { cwd: REPO_ROOT, encoding: "utf8", env: childEnv as NodeJS.ProcessEnv });
  return JSON.parse(stdout) as Record<string, string | undefined>;
}

test("with no data root set, a worker gets its own scratch root — never `<cwd>/data`", async () => {
  const roots = await rootsInChild({});
  for (const name of ROOTS) {
    expect(roots[name], name).toBeDefined();
    expect(roots[name]!.startsWith(SANDBOX), `${name}=${roots[name]}`).toBe(true);
  }
  expect(roots.BOS_DATA_DIR).not.toBe(join(REPO_ROOT, "data"));
});

test("a deployment's data roots are replaced, not inherited", async () => {
  const live = mkdtempSync(join(tmpdir(), "live-data-"));
  try {
    const roots = await rootsInChild({ BOS_DATA_DIR: live, BOS_CANONICAL_DATA: live, BOS_SPECS_ROOT: join(live, "specs") });
    for (const name of ROOTS) {
      expect(roots[name]!.startsWith(live), `${name}=${roots[name]}`).toBe(false);
      expect(roots[name]!.startsWith(SANDBOX), `${name}=${roots[name]}`).toBe(true);
    }
  } finally {
    rmSync(live, { recursive: true, force: true });
  }
});

test("a root inside the suite's own sandbox — a test's child process — is kept", async () => {
  const mine = join(SANDBOX, "scheduler-multi-tick-12345-1");
  const roots = await rootsInChild({ BOS_DATA_DIR: mine, BOS_CANONICAL_DATA: mine, BOS_SPECS_ROOT: join(mine, "specs") });
  expect(roots).toEqual({ BOS_DATA_DIR: mine, BOS_CANONICAL_DATA: mine, BOS_SPECS_ROOT: join(mine, "specs") });
});
