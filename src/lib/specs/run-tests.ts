import "server-only";
import { execFile, type ExecFileError } from "@/lib/process";
import path from "node:path";
import * as specfs from "@/lib/dev/spec-fs";
import { listStores } from "@/lib/specs/stores";
import { resolveTestTarget, ITEM_PLAYWRIGHT_CONFIG } from "@/lib/specs/test-target";
import { supervisorEnabled, supervisorOrigin, supervisorState, supervisorBeginOrThrow } from "@/lib/devharness/supervisor";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { pathExists } from "@/os/path-exists";

// Running one unit's Playwright e2e (the `buildstudio_run_tests` tool, via
// POST /api/specs/run-tests) and writing the results artifact into its spec.
//
// Extracted from the route because the route may only validate and dispatch
// (AGENTS.md §1.3): this is where WHERE-to-run is decided, and that decision —
// base or the active feature branch — is the one the okf-knowledge-base
// incident turned on. A decision that can only be exercised through a
// NextRequest is a decision nothing tests.
//
// `featurePath` is store-prefixed. A repo-rooted store names a feature folder
// (`user-specs/<project>/<id>`); an ITEM store is FLAT and names only itself
// (`item-<id>`) — see `unitIdFor`.

const TEST_TIMEOUT_MS = 600_000;
const MAX_DIAGNOSTIC = 8 * 1024;

export interface TestRunResult {
  error?: string;
  status?: number;
  summary?: string;
  ok?: boolean;
  passed?: number;
  failed?: number;
  skipped?: number;
  flaky?: number;
}

interface Preview {
  branch?: string;
  port?: number;
  state?: string;
}

interface PlaywrightJsonReport {
  stats?: { expected?: number; unexpected?: number; flaky?: number; skipped?: number };
  errors?: Array<{ message?: string }>;
}

export interface PlaywrightRun {
  (
    specFileRel: string,
    opts?: { cwd?: string; configPath?: string; env?: Record<string, string> },
  ): Promise<{ stdout: string; stderr: string; exitCode: number }>;
}

function clip(s: string): string {
  const t = s.trim();
  return t.length > MAX_DIAGNOSTIC ? t.slice(0, MAX_DIAGNOSTIC) + "\n…[truncated]" : t;
}

const realPlaywright: PlaywrightRun = async (specFileRel, opts) => {
  try {
    const { stdout, stderr } = await execFile(
      "npx",
      // An item runs under ITS OWN config, from ITS OWN directory — anything
      // else executes BOS's suite and reports it as the item's result.
      ["playwright", "test", specFileRel, ...(opts?.configPath ? ["--config", opts.configPath] : []), "--reporter=json"],
      {
        cwd: opts?.cwd ?? process.cwd(),
        timeout: TEST_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        env: { ...process.env, ...(opts?.env ?? {}) },
      },
    );
    return { stdout, stderr, exitCode: 0 };
  } catch (err) {
    // A failing run is an answer, not an error: its JSON report is on stdout
    // and its exit code says how it ended (1 when it could not run at all).
    const e = err as ExecFileError;
    return { stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? e.message), exitCode: typeof e.code === "number" ? e.code : 1 };
  }
};

/** The seam: tests drive the whole decision without spawning Playwright. */
let runPlaywright: PlaywrightRun = realPlaywright;
export function _setPlaywrightForTests(fn: PlaywrightRun | null): void {
  runPlaywright = fn ?? realPlaywright;
}

/**
 * The gate: an item's e2e runs on a feature branch, against that branch's
 * preview, or it does not run.
 *
 * `prepareStoreWrite` (branch-route.ts) has required a branch for a spec WRITE since
 * `BranchRequiredError`; the RUN was never gated, so a real session executed
 * the whole suite against base and was then refused the artifact — the gate
 * firing one step too late. Running the tests is the same operation on the same
 * store, and gets the same answer, in the same words.
 *
 * Returns `{ refusal }`, or `{ preview }` (undefined when BOS runs without a
 * Supervisor at all) when the run may proceed.
 */
async function requireBranchAndPreview(
  storeId: string,
  branch?: string,
): Promise<{ refusal: TestRunResult; preview?: undefined } | { refusal?: undefined; preview?: Preview }> {
  if (!branch) {
    return {
      refusal: {
      error:
        `Store "${storeId}" needs an active feature branch before its tests can be run. ` +
        `Base is the live deployment: a run there exercises code that is not what will be promoted, and leaves ` +
        `test output in a checkout whose next merge it breaks. ` +
        `Call dev_branch_request (task = a one-line description of this work), wait for the user to confirm the branch name, then retry this exact call. ` +
        `Do not look for another tool and do not run the tests by hand.`,
      status: 400,
      },
    };
  }
  if (!supervisorEnabled()) return {}; // standalone dev: no versions to confuse, nothing to pin
  const state = (await supervisorState()) as { previews?: Preview[] } | null;
  const preview = (state?.previews ?? []).find((p) => p.branch === branch);
  if (preview?.state !== "ready") {
    return {
      refusal: {
      error:
        `The preview for "${branch}" is ${preview ? `"${preview.state}"` : "not running"}, so its tests cannot run yet. ` +
        `The Supervisor honours the version pin only while a preview is READY — anything else resolves to base silently ` +
        `(control.mjs: "never a 502"), which would report base's behaviour as this branch's. ` +
        `Build the preview for "${branch}" first, then retry this exact call.`,
      status: 409,
      },
    };
  }
  return { preview };
}

export async function runFeatureTests(featurePath: string, branch?: string): Promise<TestRunResult> {
  if (!featurePath) return { error: "featurePath is required", status: 400 };

  let storeId: string;
  let rel: string;
  try {
    const resolved = await specfs.resolveStoreRoot(featurePath, branch);
    storeId = resolved.store.id;
    rel = resolved.rel;
  } catch (err) {
    return { error: (err as Error).message, status: 400 };
  }

  const store = (await listStores(branch)).find((s) => s.id === storeId);
  if (!store) return { error: `Unknown spec store "${storeId}".`, status: 400 };

  // An ITEM store is flat: `item-<id>/spec.md`, no feature folder beneath it,
  // so its unit id is its own. Demanding a trailing segment refused
  // `item-okf-knowledge-base` with "does not point to a feature folder" — and
  // the agent did the only thing left, inventing a second segment
  // (`item-okf-knowledge-base/okf-knowledge-base`) to get past the guard. That
  // worked, and wrote every artifact into a folder that does not exist.
  const unitId = store.owner === "item" ? storeId : rel.split("/").filter(Boolean).pop();
  if (!unitId) return { error: `"${featurePath}" does not point to a feature folder.`, status: 400 };

  // WHERE this store's content is, for THIS run. Everything below depends on
  // it, and getting it from `store.root` is how an item's tests came to run
  // from base while its specs were written to the branch.
  const gate = await requireBranchAndPreview(storeId, branch);
  if (gate.refusal) return gate.refusal;
  const preview = gate.preview;

  let storeRoot = store.root;
  if (store.owner === "item") {
    try {
      // The ONE branch-aware resolver — the same one every spec read and write
      // for this store already goes through (spec-fs's branchItemStoreRoot).
      storeRoot = await specfs.resolveAbsolutePath(storeId, { branch });
    } catch (err) {
      return {
        error:
          `Could not locate "${storeId}" on branch "${branch}": ${(err as Error).message} ` +
          `The tests must run from the branch's copy of the item; running base's copy would test code that is not what will be promoted.`,
        status: 409,
      };
    }
  }

  // The test file's NAME comes from the active method descriptor (045's
  // `testFile`); its LOCATION is a property of the store kind.
  const { methodForStore } = await import("@/lib/specs/pipeline");
  const descriptor = await methodForStore(storeId);
  const template = descriptor.testFile ?? "e2e/<unit-id>.spec.ts";
  const target = resolveTestTarget(store, unitId, template, storeRoot);

  if (target.kind === "unsupported") return { error: target.error, status: 400 };

  let specFileRel: string;
  let runOpts: { cwd?: string; configPath?: string; env?: Record<string, string> } | undefined;
  if (target.kind === "item") {
    // Both must exist IN THE ITEM. A missing config is an instruction to the
    // item's author (AGENTS.md §3 already specifies the layout), never a cue to
    // generate one into BOS's checkout — that is the exact move being retired.
    if (!(await pathExists(path.join(target.itemDir, target.specRel)))) {
      return {
        error: `No test file found at ${target.specRel} inside the item (${target.itemDir}). Write the Playwright e2e tests there first, then call buildstudio_run_tests again.`,
      };
    }
    if (!(await pathExists(target.configPath))) {
      return {
        error:
          `The item has e2e tests at ${target.specRel} but no ${ITEM_PLAYWRIGHT_CONFIG} beside them. ` +
          `An item's e2e runs under its OWN Playwright config, inside the item (${target.itemDir}) — ` +
          `add ${ITEM_PLAYWRIGHT_CONFIG} there (set baseURL from BOS_PREVIEW_URL, pointing at the Supervisor's origin). ` +
          `Do NOT add a config to BOS's checkout: it would be run from the wrong directory and would block promote.`,
      };
    }
    specFileRel = target.specRel;
    runOpts = {
      cwd: target.itemDir,
      configPath: target.configPath,
      // The origin that routes `/__supervisor/services/<id>/` — the service's
      // own HTTP, which a version's Next port does not serve at all — plus the
      // branch that origin should resolve to. The item's own config reads
      // BOS_PREVIEW_URL already; BOS_PIN_BRANCH is what it sends as `bos_pin`
      // so the Supervisor picks the PREVIEW's service and not base's
      // (control.mjs resolveServicePort -> pinnedVersion).
      env: {
        ...(supervisorOrigin() ? { BOS_PREVIEW_URL: supervisorOrigin() } : {}),
        ...(branch ? { BOS_PIN_BRANCH: branch } : {}),
      },
    };
  } else {
    specFileRel = target.specFileRel;
    // A repo-rooted store's tests are BOS's own `e2e/`, and they must be the
    // BRANCH's copy. `process.cwd()` is base's live checkout — the same defect
    // as the item case, through a different door, and a worse one: BOS's root
    // playwright.config.ts carries
    // `webServer: { url: BOS_E2E_BASE_URL || "http://localhost:3000", reuseExistingServer: true }`,
    // so a default run finds BASE already listening and tests it, or (with
    // nothing listening) starts `npm run dev` on base's port as a side effect
    // of "run the tests". Pointing it at the preview does both jobs: the right
    // server, and no server started.
    let cwd = process.cwd();
    if (branch && supervisorEnabled()) {
      try {
        cwd = (await supervisorBeginOrThrow(branch)).worktree;
      } catch (err) {
        return {
          error: `Could not get the worktree for branch "${branch}": ${(err as Error).message}`,
          status: 409,
        };
      }
    }
    if (!(await pathExists(path.join(cwd, specFileRel)))) {
      return {
        error: `No test file found at ${specFileRel} in ${cwd}. Write the Playwright e2e tests there first, then call buildstudio_run_tests again.`,
      };
    }
    runOpts = {
      cwd,
      ...(preview?.port ? { env: { BOS_E2E_BASE_URL: `http://127.0.0.1:${preview.port}` } } : {}),
    };
  }

  const { stdout, stderr, exitCode } = await runPlaywright(specFileRel, runOpts);

  // The JSON reporter writes a single JSON document to stdout. A non-zero exit
  // before it wrote anything, a timeout, or unrelated output on stdout all
  // leave `stdout` empty or non-JSON — guard the parse instead of letting it
  // throw, and surface what Playwright actually said rather than pretending
  // either success or a generic crash.
  let report: PlaywrightJsonReport | undefined;
  const trimmed = stdout.trim();
  if (trimmed) report = parseJsonOrUndefined(trimmed) as PlaywrightJsonReport | undefined;

  if (!report) {
    const diagnostic = clip(stderr || stdout) || "(no output)";
    return {
      error: `Playwright produced no JSON report for ${specFileRel} (exit code ${exitCode}). Check that the test file exists and that the tests actually ran:\n${diagnostic}`,
    };
  }

  const stats = report.stats ?? {};
  const passed = stats.expected ?? 0;
  const failed = stats.unexpected ?? 0;
  const flaky = stats.flaky ?? 0;
  const skipped = stats.skipped ?? 0;
  const errors = report.errors ?? [];
  const ok = exitCode === 0 && failed === 0 && errors.length === 0;

  const lines = [
    `# Test Results — ${unitId}`,
    "",
    `**Status**: ${ok ? "PASSED" : "FAILED"}`,
    "",
    `- Passed: ${passed}`,
    `- Failed: ${failed}`,
    `- Flaky: ${flaky}`,
    `- Skipped: ${skipped}`,
    "",
    `Test file: \`${specFileRel}\``,
  ];
  if (!ok && errors.length) {
    lines.push("", "## Errors", "", ...errors.map((e) => `- ${(e.message ?? "(no message)").split("\n")[0]}`));
  }

  // 046 FR-013: the results artifact is whatever the active method calls it.
  // `test-results.md` is spec-kit's name and is the artifact 045 added
  // `testFile?`/`artifacts[]` for — hardcoding it here would write a file a
  // different method's `test` phase never looks at.
  const resultsArtifact = descriptor.artifacts.find((a) => a.generates === "test")?.id ?? "test-results.md";
  const resultsPath = `${storeId}/${path.posix.join(rel, resultsArtifact)}`;
  try {
    await specfs.writeFile(resultsPath, lines.join("\n") + "\n", branch ? { branch } : undefined);
  } catch (err) {
    return {
      error: `Tests ${ok ? "passed" : "failed"} (${passed} passed, ${failed} failed) but writing ${resultsArtifact} failed: ${(err as Error).message}`,
    };
  }

  const summary = `${ok ? "All tests passed" : "Tests failed"} — ${passed} passed, ${failed} failed, ${skipped} skipped${flaky ? `, ${flaky} flaky` : ""}. Wrote ${resultsPath}.`;
  return { summary, ok, passed, failed, skipped, flaky };
}
