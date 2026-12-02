// 093: building a preview of a bos/* branch tells base to reconcile its specs.
//
//   node --test tests/supervisor/spec-reconcile-notice.test.mjs
//
// The Supervisor only builds and serves; the reconciliation is an agent run, so
// it happens on base. Every build goes through buildAndStart — the version
// bar's, the agent's, a resume — so the notice is sent there, once, beside the
// build: after the candidate is committed (its head is what is reconciled), and
// whether or not the build then succeeds. It names the BRANCH and nothing else:
// base works the repositories out from the branch's scope itself. A notice that
// named them (`{ id, root, base, head }`) was a contract any caller could use
// to run git in any directory, with options, so base refuses `repos` now.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

// A fake base, listening BEFORE the Supervisor's config is imported: BASE_PORT is read at import.
const received = [];
let arrived;
let nextArrival = new Promise((r) => (arrived = r));
let answer = 200;
const base = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    received.push({ path: req.url, body: JSON.parse(raw || "{}") });
    res.writeHead(answer, { "content-type": "application/json" });
    res.end(JSON.stringify(answer === 200 ? { state: { state: "reconciling" } } : { error: "refused (test)" }));
    arrived();
    nextArrival = new Promise((r) => (arrived = r));
  });
});
await new Promise((r) => base.listen(0, "127.0.0.1", r));
after(() => base.close());
process.env.BOS_PORT_BASE = String(base.address().port);

const env = makeSupervisorEnv("spec-reconcile-notice-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");
writeFileSync(join(env.repo, "package.json"), JSON.stringify({ name: "fake-bos", scripts: { build: "node -e \"process.exit(1)\"" } }));
git(env.repo, ["add", "-A"]);
git(env.repo, ["commit", "-q", "-m", "a build that fails (fixture)"]);

const { addWorktreeForBranch } = await import("../../tools/supervisor/lib/worktree.mjs");
const { buildAndStart } = await import("../../tools/supervisor/lib/build.mjs");
const { noticeFor, notifySpecReconciliation } = await import("../../tools/supervisor/lib/spec-reconcile.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
const { state } = await import("../../tools/supervisor/lib/state.mjs");
initLogStore(env.dataDir);
state.baseBranch = env.baseBranch;

const preview = (overrides) => ({ role: "preview", state: "not-built", proc: null, buildError: "", buildLog: "", commit: undefined, port: 45998, dataDir: env.dataDir, ...overrides });

test("a preview build tells base to reconcile its branch — the branch only — even when the build fails", { timeout: 60_000 }, async () => {
  git(env.repo, ["branch", "bos/testfixture-notice"]);
  const wt = await addWorktreeForBranch("bos/testfixture-notice");
  writeFileSync(join(wt, "edit.txt"), "the change\n");
  const v = preview({ worktree: wt, branch: "bos/testfixture-notice" });
  const waiting = nextArrival;
  assert.equal(await buildAndStart(v), "failed", "the fixture's build fails");
  await waiting;
  const last = received.at(-1);
  assert.equal(last.path, "/api/specs/reconcile");
  assert.deepEqual(last.body, { branch: "bos/testfixture-notice" });
  // Base reads the head from refs/heads/<branch>: the candidate is committed there first.
  assert.equal(git(env.repo, ["rev-parse", "refs/heads/bos/testfixture-notice"]), v.commit, "the branch's head is the committed candidate");
});

test("only a preview of a bos/* branch is noticed", () => {
  assert.deepEqual(noticeFor(preview({ branch: "bos/testfixture-notice", commit: "c" })), { branch: "bos/testfixture-notice" });
  assert.equal(noticeFor(preview({ branch: env.baseBranch, role: "base" })), undefined);
  assert.equal(noticeFor(preview({ branch: "prj/testfixture-x" })), undefined);
});

test("base refusing, or down, is logged — never a failed build", async () => {
  answer = 500;
  const v = preview({ branch: "bos/testfixture-notice", commit: "c", worktree: env.repo });
  const out = await notifySpecReconciliation(v);
  assert.equal(out.ok, false);
  assert.match(out.error, /500|refused/);
  answer = 200;
});
