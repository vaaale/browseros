// REPRODUCTION: "There is no button to control Speak aloud in the Role Play app"
// (Dokploy, 2026-10-21).
//
// The button was there in the source — and in git: the user's BOS said HEAD was
// 254452d8. But base had been built at 47eb5f20 twenty seconds before a
// Settings → Repositories Pull fast-forwarded its checkout, and a production
// base is `next start` — nothing rebuilt it. The served voice broker was the
// old one, which never pushed the output switch the button waits for, so the
// button never rendered. promote moves base and rebuilds it (deployToBase);
// nothing else that moves base's checkout did.
//
// `POST /__supervisor/base/redeploy` is that missing step: bring what base
// SERVES up to the commit its checkout is at, through the same redeploy
// promote uses. A background job, polled like promote — a rebuild takes
// minutes, which a reverse proxy will not hold one request open for.
//   node --test tests/supervisor/base-redeploy.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";
import { installFakeNpx } from "./_server-helpers.mjs";

process.env.BOS_HEALTH_TIMEOUT_MS = "5000";

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

process.env.BOS_PORT_BASE = String(await freePort());
const env = makeSupervisorEnv("base-redeploy-");
mkdirSync(join(env.repo, "node_modules"), { recursive: true });
writeFileSync(join(env.repo, "node_modules", ".keep"), "");

const { handleControl } = await import("../../tools/supervisor/lib/control.mjs");
const { state } = await import("../../tools/supervisor/lib/state.mjs");
const { stopProc } = await import("../../tools/supervisor/lib/proc.mjs");
const { initLogStore, getLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);
await getLogStore()._ready;
state.baseBranch = env.baseBranch;

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  void handleControl(req, res, url.pathname.slice(1));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;

/** The build records the commit it built — what base will then SERVE. */
const BUILT = join(env.repo, "built-at.txt");
function useBuild(script) {
  writeFileSync(join(env.repo, ".gitignore"), "node_modules/\n*.provisioning/\nbuilt-at.txt\n");
  writeFileSync(join(env.repo, "package.json"), JSON.stringify({ name: "fake-bos", scripts: { build: script } }));
  git(env.repo, ["add", "-A"]);
  git(env.repo, ["commit", "-q", "--allow-empty", "-m", `build: ${script}`]);
}

/** A ready production base, built at HEAD. */
async function baseBuiltAtHead() {
  rmSync(BUILT, { force: true });
  state.base = { role: "base", branch: env.baseBranch, worktree: env.repo, dataDir: env.dataDir, port: await freePort(), state: "ready", proc: null, commit: git(env.repo, ["rev-parse", "HEAD"]) };
  return state.base.commit;
}

/** What a Pull does to base's checkout: a new commit lands under it. */
function pullLandsACommit(file = `pulled-${Date.now()}.md`, content = "pulled\n") {
  writeFileSync(join(env.repo, file), content);
  git(env.repo, ["add", "-A"]);
  git(env.repo, ["commit", "-q", "-m", "pulled from origin"]);
  return git(env.repo, ["rev-parse", "HEAD"]);
}

async function redeployAndWait() {
  const started = await fetch(`${origin}/base/redeploy`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  const body = await started.json();
  assert.equal(started.status, 200, JSON.stringify(body));
  assert.ok(body.jobId, "answers at once with a job to poll");
  for (;;) {
    const poll = await (await fetch(`${origin}/promote-status?jobId=${body.jobId}`)).json();
    if (poll.status !== "running") return poll;
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a base whose checkout moved past its build is rebuilt and restarted at the checkout's commit", async () => {
  const { restore } = installFakeNpx();
  useBuild("git rev-parse HEAD > built-at.txt");
  try {
    const builtFrom = await baseBuiltAtHead();
    const pulled = pullLandsACommit();
    assert.notEqual(pulled, builtFrom);

    const job = await redeployAndWait();

    assert.equal(job.status, "done", JSON.stringify(job));
    assert.equal(job.commit, pulled);
    assert.equal(readFileSync(BUILT, "utf8").trim(), pulled, "what base serves is built from the pulled commit");
    assert.equal(state.base.commit, pulled);
    assert.equal(state.base.state, "ready");
  } finally {
    await stopProc(state.base);
    state.base = null;
    restore();
  }
});

test("a base already serving its checkout's commit is not rebuilt", async () => {
  useBuild("git rev-parse HEAD > built-at.txt");
  const builtFrom = await baseBuiltAtHead();
  try {
    const job = await redeployAndWait();
    assert.equal(job.status, "done");
    assert.equal(job.upToDate, true);
    assert.equal(job.commit, builtFrom);
    assert.equal(existsSync(BUILT), false, "no build ran");
  } finally {
    state.base = null;
  }
});

test("a failed rebuild fails the job, names the commit, and leaves base marked failed", async () => {
  useBuild('node -e "process.exit(1)"');
  await baseBuiltAtHead();
  const pulled = pullLandsACommit();
  try {
    const job = await redeployAndWait();
    assert.equal(job.status, "failed");
    assert.match(job.error, new RegExp(`rebuild failed at ${pulled.slice(0, 8)}`));
    assert.match(job.error, /base is DOWN/);
    assert.equal(state.base.state, "failed");
  } finally {
    state.base = null;
  }
});

test("a base the Supervisor does not own (reused) is not rebuilt — a pulled dependency change says a restart is needed", async () => {
  useBuild("git rev-parse HEAD > built-at.txt");
  await baseBuiltAtHead();
  state.base.reused = true;
  pullLandsACommit("package.json", JSON.stringify({ name: "fake-bos", version: "0.0.1", scripts: { build: "git rev-parse HEAD > built-at.txt" } }));
  try {
    const job = await redeployAndWait();
    assert.equal(job.status, "done");
    assert.equal(job.needsRestart, true);
    assert.match(job.message, /restart/i);
    assert.equal(existsSync(BUILT), false);
  } finally {
    state.base = null;
  }
});

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  env.cleanup();
});
