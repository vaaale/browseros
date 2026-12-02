// Shared fixtures for the Supervisor's worktree/data-clone/coupled-repo test
// suite (042-worktree-collision hardening). Builds on top of _helpers.mjs's
// `git()` — see ITS header comment for why config.mjs's env-derived constants
// are frozen per-process at first import: every test file below does its OWN
// env setup at module load time, before any `tools/supervisor` module is
// imported, and never relies on a SECOND, different env taking effect later
// in the same process.
//
// Every helper here only ever writes under directories it creates itself
// under the OS temp dir (`mkdtempSync`) — nothing in this file ever touches
// the real repo checkout or a real data/ directory, and every fixture is
// removed by its returned `cleanup()`, called from the test's own `finally`.
import { promises as fsp } from "node:fs";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function git(cwd, args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

export async function specReviewFixture(req, res, env, options = {}) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const branch = req.method === "GET"
    ? new URL(req.url, "http://127.0.0.1").searchParams.get("branch")
    : JSON.parse(Buffer.concat(chunks).toString()).branch;
  const repos = [["bos", env.repo], ...Object.entries(options.coupled ?? {})].map(([id, root]) => ({
    id,
    head: git(root, ["rev-parse", `refs/heads/${branch}`]),
    baseCommit: git(root, ["rev-parse", "HEAD"]),
  }));
  if (!res.headersSent) res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ state: {
    branch, key: "review-fixture", state: options.pending && req.method === "POST" ? "reconciling" : "reconciled", repos,
    counts: options.findings ?? { specUpdates: 0, questions: 0, codeFindings: 0 },
  } }));
}

async function agit(cwd, args) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { stdout } = await promisify(execFile)("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });
  return stdout.trim();
}

/**
 * A full Supervisor environment: a "REPO" git checkout (with a minimal
 * package.json so build.mjs's `npm run build`/`npm run test-build` can be
 * pointed at a fast, fake script instead of a real Next.js build) and a
 * separate "CANONICAL_DATA" directory, matching how a real deployment keeps
 * code and data apart. Sets `BOS_REPO`/`BOS_CANONICAL_DATA`/`BOS_WORKTREES`/
 * `BOS_DATA_CLONES` — all four explicitly, so nothing can fall back to a
 * path relative to the REAL process.cwd() if a test file is ever run from
 * somewhere unexpected — and CLEARS the inherited `BOS_CLONE_SOURCE`, an
 * absolute path into the live deployment that pinning the others cannot
 * defend against.
 */
/**
 * A preview-port pool private to THIS test process.
 *
 * `node --test <glob>` runs every file concurrently in its own process, and
 * config.mjs's BASE_PORT defaults to 3000 for all of them — so two files that
 * each start a real preview server were both handed 3001 and raced for it.
 * That stayed latent only because the files happened to allocate different
 * ports: proc.test.mjs binds BASE_PORT+1 as a deliberately "occupied" port,
 * and preview-lifecycle.test.mjs only reached 3001 once restorePreviews
 * stopped pre-allocating ports for restored previews. A test must not depend
 * on which port another file happens to take.
 *
 * Derived from the pid so it needs no async probe (makeSupervisorEnv is called
 * at module load, before any supervisor import, and must stay synchronous),
 * and sits below Linux's ephemeral range (32768+) so it cannot collide with
 * the kernel's own churn.
 */
function privatePortBase() {
  return 20000 + (process.pid % 250) * 40;
}

export function makeSupervisorEnv(prefix = "supervisor-test-") {
  const repo = mkdtempSync(join(tmpdir(), `${prefix}repo-`));
  git(repo, ["init", "-q", "-b", "claude"]);
  // Real BOS gitignores node_modules (worktrees hydrate their own copy,
  // never committed) and the staging dirs the atomic-clone/hydrate fix uses
  // — without this, every freshly-hydrated worktree would show as "dirty"
  // from git's own point of view, which is exactly what several tests below
  // need to NOT be true.
  writeFileSync(join(repo, ".gitignore"), "node_modules/\n*.provisioning/\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "fake-bos", version: "0.0.0", scripts: { build: "node -e \"process.exit(0)\"" } }, null, 2));
  writeFileSync(join(repo, "README.md"), "fake bos checkout\n");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);

  const dataDir = mkdtempSync(join(tmpdir(), `${prefix}data-`));
  const worktrees = mkdtempSync(join(tmpdir(), `${prefix}worktrees-`));
  const clones = mkdtempSync(join(tmpdir(), `${prefix}clones-`));

  process.env.BOS_REPO = repo;
  process.env.BOS_CANONICAL_DATA = dataDir;
  process.env.BOS_WORKTREES = worktrees;
  process.env.BOS_DATA_CLONES = clones;
  // A clone has TWO ends and both must be sandboxed. `BOS_CLONE_SOURCE` is the
  // path provisionClone() actually sources from (worktree.mjs's cloneSource()),
  // and a Supervisor-spawned process inherits the live deployment's value of it
  // — `/bos/data` on the bastion. Pinning CANONICAL_DATA alone left every
  // fixture clone copying the user's REAL data dir; clearing it makes
  // cloneSource() fall back to the CANONICAL_DATA pinned just above. A test
  // that wants the override sets it for itself afterwards
  // (clone-source-view.test.mjs). See clone-source-not-inherited.test.mjs.
  delete process.env.BOS_CLONE_SOURCE;
  // Set BEFORE any tools/supervisor import — config.mjs freezes BASE_PORT at
  // its first import and a later assignment has no effect.
  //
  // Only as a DEFAULT: several files (promote-safety, control, …) stand a
  // fake base server on an ephemeral port and pin BOS_PORT_BASE to it before
  // calling this helper, precisely so reconcile-client's hardcoded
  // `127.0.0.1:BASE_PORT` reaches that server. Overwriting their choice here
  // points the Supervisor at a port nobody is listening on.
  process.env.BOS_PORT_BASE ??= String(privatePortBase());

  return {
    repo,
    dataDir,
    worktrees,
    clones,
    portBase: Number(process.env.BOS_PORT_BASE),
    baseBranch: "claude",
    cleanup: () => {
      for (const dir of [repo, dataDir, worktrees, clones]) rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Marker-file trick used throughout: write a unique value into a directory,
 *  then later assert whether it's STILL there (proves "not recopied"/"not
 *  destroyed") or GONE (proves "genuinely recreated from scratch"). */
export async function writeMarker(dir, name, value) {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(join(dir, name), value);
}

export async function readMarker(dir, name) {
  try {
    return await fsp.readFile(join(dir, name), "utf8");
  } catch {
    return null;
  }
}

/** A minimal, valid spec-store repo (matches listSpecStores()'s discovery
 *  contract: a directory directly under SPECS_ROOT with its own `.git` and a
 *  `spec-store.json`), checked out on `defaultBranch`. */
export function makeSpecStore(specsRoot, id, defaultBranch = "master") {
  const root = join(specsRoot, id);
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", defaultBranch]);
  writeFileSync(join(root, "spec-store.json"), JSON.stringify({ id }, null, 2));
  writeFileSync(join(root, "README.md"), `${id} spec store\n`);
  git(root, ["add", "-A"]);
  git(root, ["commit", "-q", "-m", "init"]);
  return root;
}

export { agit };

/** One of the user's writable marketplaces (071): a git repo at
 *  `<dataDir>/user-marketplaces/<id>`, with an init commit on `defaultBranch`.
 *  `user-apps` is the id the 071 migration gives the user's pre-071 one. */
export function makeMarketplace(dataDir, id = "user-apps", defaultBranch = "main") {
  const root = join(dataDir, "user-marketplaces", id);
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q", "-b", defaultBranch]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "init content repo"]);
  return root;
}

/** Record what a branch is for, exactly as BOS's start-feature-branch does
 *  (`<dataDir>/system/branch-scopes.json`). A marketplace-item branch couples
 *  the marketplace it names (071) — and nothing else does. */
export function setBranchScope(dataDir, branch, scope) {
  const file = join(dataDir, "system", "branch-scopes.json");
  mkdirSync(join(dataDir, "system"), { recursive: true });
  let all = {};
  try {
    all = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  all[branch] = scope;
  writeFileSync(file, JSON.stringify(all, null, 2));
}

/** What the Supervisor's `ensureAppsRepo` did before 071, for tests that
 *  create the marketplace on first use: the repo, with an init commit on git's
 *  default branch, once. Nothing in the Supervisor creates a marketplace any
 *  more — the user adds one — so this lives here, not there. */
export function ensureMarketplace(dataDir, id = "user-apps") {
  const root = join(dataDir, "user-marketplaces", id);
  try {
    git(root, ["rev-parse", "--git-dir"]);
    return root;
  } catch (err) {
    if (!/not a git repository|ENOENT|cannot change to/i.test(`${err?.stderr || ""}${err?.message || ""}`)) throw err;
  }
  mkdirSync(root, { recursive: true });
  git(root, ["init", "-q"]);
  git(root, ["commit", "-q", "--allow-empty", "-m", "init content repo"]);
  return root;
}
