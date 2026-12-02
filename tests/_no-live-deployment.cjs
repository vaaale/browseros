// Unit-suite live-deployment guard. Preloaded into EVERY Node process of the
// run (including each Playwright worker) via `NODE_OPTIONS=--require` in the
// `test:unit` npm script, alongside `_no-external-network.cjs`.
//
// WHY THIS EXISTS
//
// The unit suite can be run INSIDE a live BOS. A self-modifying agent running
// `npm run test:unit` on its own initiative is a normal thing for this product
// to do, and every Supervisor-managed BOS process is launched with the live
// deployment's coordinates in its environment
// (tools/supervisor/lib/base.mjs, proc.mjs):
//
//     BOS_SUPERVISOR_URL=http://127.0.0.1:<public port>
//     BOS_REPO / BOS_WORKTREES / BOS_DATA_CLONES
//
// A child process inherits all of it. `src/lib/devharness/supervisor.ts` gates
// on nothing but the presence of BOS_SUPERVISOR_URL, so a test that writes a
// spec on a feature branch POSTs to the LIVE Supervisor's
// `/__supervisor/begin` — which creates a real branch, a real worktree and a
// real data clone in the running deployment.
//
// That is not hypothetical. A production box was found carrying 21 `bos/*`
// branches, 18 of which are fixture names straight out of this suite
// (`bos/history`, `bos/lifecycle-test`, `bos/project-layer`, `bos/core-change`,
// `bos/follow-the-money`, `bos/from-the-picker`, …), each with a data clone
// that was a full copy of the user's data dir. On a developer machine nothing
// is listening on the control port, so the suite looks perfectly hermetic and
// the leak only ever appears in production. `tests/services/_test-env.ts`
// documents the same shape for BOS_SPECS_ROOT (~50 stray projects in a live
// spec store) and for BOS_CANONICAL_DATA (corrupt conversation fixtures in a
// real data dir).
//
// WHAT IT DOES
//
// 1. Clears the AMBIENT values, so nothing resolves the live deployment by
//    accident. A test that genuinely wants a Supervisor sets
//    BOS_SUPERVISOR_URL to its own fake and restores it afterwards
//    (tests/self-heal/integration-partial-build.test.ts, edge-branches.test.ts)
//    — that keeps working, because an explicit fixture is not an inherited
//    production URL.
// 2. Refuses any request to the control plane AT THE INHERITED ORIGIN.
//    Clearing an env var only helps until some module re-sets it or captured
//    it at import time. Scoping the block to the origin that was inherited is
//    what keeps it honest: a test that stands up its OWN fake Supervisor on an
//    ephemeral port is a fixture and must keep working, while the one origin
//    that is definitely a live deployment stays unreachable. With nothing
//    inherited — a developer machine — nothing is blocked, because there is no
//    live deployment to protect.
//
// 3. Stops git from climbing into the checkout the suite runs from. Test data
//    dirs live INSIDE it (tests/services/.tmp/…), and git finds a repository
//    by walking up from its cwd — so a git command in a test dir that never
//    became its own repo operated on BOS itself. It once switched a
//    developer's checkout to a fixture branch and committed their whole
//    uncommitted working tree as "spec: write spec.md". With the checkout's
//    root in GIT_CEILING_DIRECTORIES (inherited by every git a test, or the
//    code under test, spawns), that is "not a git repository" instead. Git
//    run FROM the root still finds it; only the climb is refused.
//
// See tests/specs/unit-suite-never-reaches-live-supervisor.test.ts, which
// exercises this from a CHILD process because the bug only exists across the
// process boundary this guard is installed at, and
// tests/specs/unit-suite-never-commits-to-bos.test.ts for (3).

// Deployment coordinates that must never be inherited. BOS_DATA_DIR /
// BOS_CANONICAL_DATA / BOS_SPECS_ROOT are deliberately NOT in this list:
// clearing them makes dataDir() fall back to `<cwd>/data`, which inside a
// deployment is the very directory we are trying to protect. They are REPLACED
// with a scratch root of the worker's own instead (below), and pinned per test
// by tests/services/_test-env.ts.
//
// BOS_CLONE_SOURCE IS in the list, unlike its data-dir cousins: it is an
// absolute second path to the live deployment's canonical data dir, and
// clearing it is safe precisely because it is not a data dir of its own —
// cloneSource() then falls back to whatever dataDir() the test pinned. Left
// inherited, a test that sandboxes only BOS_DATA_DIR still sends the DataFS
// probe's scratch writes into the running deployment's real data.
const LIVE_DEPLOYMENT_VARS = ["BOS_SUPERVISOR_URL", "BOS_REPO", "BOS_WORKTREES", "BOS_DATA_CLONES", "BOS_CLONE_SOURCE"];

// Captured BEFORE the delete, because it is the one origin we know belongs to
// a running deployment rather than to a test's own fixture.
const INHERITED_SUPERVISOR_ORIGIN = (() => {
  const raw = process.env.BOS_SUPERVISOR_URL;
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch {
    // Unparseable: nothing can match it, so there is nothing to block. The
    // env var still gets cleared below, which is the protection that matters.
    return null;
  }
})();

for (const name of LIVE_DEPLOYMENT_VARS) {
  if (process.env[name] !== undefined) {
    console.warn(`[test-guard] ignoring inherited ${name} — the unit suite must not address a live deployment`);
    delete process.env[name];
  }
}

// require(), not import: this file is loaded by `node --require`, which only
// accepts CommonJS (same shape as _no-external-network.cjs beside it).
// eslint-disable-next-line @typescript-eslint/no-require-imports
const path = require("node:path");
// eslint-disable-next-line @typescript-eslint/no-require-imports
const fs = require("node:fs");
const CHECKOUT_ROOT = path.resolve(__dirname, "..");

// The data roots: a scratch root of this process's own, unless one is already
// inside the suite's sandbox (a child process a test spawned with its test's
// data dir). useTestDataDir pins them per test and RESTORES them at cleanup —
// and whatever resolves a data path between two tests resolves the restored
// value: a log record the logger flushes on its timer after its test's cleanup,
// above all. Restored to unset, that is `<cwd>/data`; restored to an inherited
// value, a deployment's live data. 4,678 of this suite's log records were found
// in a developer's data/logs that way
// (tests/specs/unit-suite-never-writes-real-data.test.ts).
const SANDBOX_ROOT = path.join(CHECKOUT_ROOT, "tests", "services", ".tmp");
const DATA_ROOTS = ["BOS_DATA_DIR", "BOS_CANONICAL_DATA", "BOS_SPECS_ROOT"];
const insideSandbox = (p) => {
  const rel = path.relative(SANDBOX_ROOT, path.resolve(p));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};
if (!DATA_ROOTS.every((name) => process.env[name] && insideSandbox(process.env[name]))) {
  const scratch = path.join(SANDBOX_ROOT, `worker-${process.pid}`);
  fs.mkdirSync(scratch, { recursive: true });
  process.env.BOS_DATA_DIR = scratch;
  process.env.BOS_CANONICAL_DATA = scratch;
  process.env.BOS_SPECS_ROOT = path.join(scratch, "specs");
  process.on("exit", () => fs.rmSync(scratch, { recursive: true, force: true }));
}
const ceilings = (process.env.GIT_CEILING_DIRECTORIES || "").split(path.delimiter).filter(Boolean);
if (!ceilings.includes(CHECKOUT_ROOT)) {
  process.env.GIT_CEILING_DIRECTORIES = [...ceilings, CHECKOUT_ROOT].join(path.delimiter);
}

const CONTROL_PREFIX = "/__supervisor/";

function urlOf(input) {
  if (typeof input === "string") return input;
  if (input && typeof input === "object" && typeof input.url === "string") return input.url;
  if (input) return String(input);
  return "";
}

function isLiveControlPlane(input) {
  if (!INHERITED_SUPERVISOR_ORIGIN) return false;
  try {
    const url = new URL(urlOf(input), "http://127.0.0.1");
    return url.origin === INHERITED_SUPERVISOR_ORIGIN && url.pathname.startsWith(CONTROL_PREFIX);
  } catch {
    // Not a parseable URL, so it cannot be addressing the inherited origin.
    // Whatever it is, fetch itself is the right thing to complain about it.
    return false;
  }
}

const realFetch = globalThis.fetch;
globalThis.fetch = function guardedFetch(input, init) {
  if (isLiveControlPlane(input)) {
    const err = new Error(
      "BOS test guard: refusing to call the LIVE Supervisor control plane at " +
        `${INHERITED_SUPERVISOR_ORIGIN} from the unit suite. Reaching it creates real branches, worktrees and ` +
        "data clones in a running deployment (this is how 18 fixture-named bos/* branches ended up in production). " +
        "Stub the seam, or stand up your own fake Supervisor and point BOS_SUPERVISOR_URL at that.",
    );
    err.code = "BOS_TEST_SUPERVISOR_BLOCKED";
    return Promise.reject(err);
  }
  return realFetch.call(this, input, init);
};
