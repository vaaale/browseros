// The actual Supervisor waits for Next health. Next's boot hook needs the
// Supervisor's restored preview registry before it can offer that health.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { git, makeSupervisorEnv } from "./_data-helpers.mjs";

test("a booting base can read restored previews before its health check, without opening mutation routes", { timeout: 20_000 }, async () => {
  const env = makeSupervisorEnv("boot-control-state-");
  const probes = Array.from({ length: 2 }, () => net.createServer().listen(0, "127.0.0.1"));
  await Promise.all(probes.map((probe) => once(probe, "listening")));
  const [publicPort, basePort] = probes.map((probe) => probe.address().port);
  await Promise.all(probes.map((probe) => new Promise((resolve) => probe.close(resolve))));
  const branch = "bos/testfixture-boot-state";
  git(env.repo, ["checkout", "-qb", branch]);
  git(env.repo, ["commit", "--allow-empty", "-qm", "keep an unmerged preview across restart"]);
  git(env.repo, ["checkout", "-q", env.baseBranch]);
  const script = `
    import { createServer } from "node:http";
    import assert from "node:assert/strict";
    try {
      const url = process.env.BOS_SUPERVISOR_URL;
      const registry = await (await fetch(url + "/__supervisor/state")).json();
      assert.ok(registry.previews.some((p) => p.branch === ${JSON.stringify(branch)} && p.state === "not-built"));
      assert.equal((await fetch(url + "/__supervisor/branches")).status, 200);
      assert.equal((await fetch(url + "/__supervisor/promote", { method: "POST", body: "{}" })).status, 503);
      assert.equal((await fetch(url + "/api/health")).status, 503);
      createServer((_req, res) => res.end(JSON.stringify({ ok: true }))).listen(Number(process.env.PORT), "127.0.0.1");
    } catch (err) {
      console.log("BOOT_PROBE_FAILED", err);
      process.exitCode = 1;
    }
  `;
  writeFileSync(join(env.repo, "boot-probe.mjs"), script);
  const bin = join(env.repo, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "npx"), `#!/bin/sh\nexec node "${join(env.repo, "boot-probe.mjs")}" "$@"\n`, { mode: 0o755 });
  git(env.repo, ["add", "--", "boot-probe.mjs", "bin/npx"]);
  git(env.repo, ["commit", "-qm", "install the fake booting base"]);

  const child = spawn(process.execPath, [fileURLToPath(new URL("../../tools/supervisor/supervisor.mjs", import.meta.url))], {
    cwd: env.repo,
    env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}`, BOS_BASE_DEV: "0", BOS_ACTIVE_REUSE_PORT: "", BOS_PUBLIC_PORT: String(publicPort), BOS_PORT_BASE: String(basePort), BOS_PORT_POOL_SIZE: "0", BOS_HEALTH_TIMEOUT_MS: "5000" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  let output = "";
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(output || "Supervisor never completed startup")), 12_000);
      function finish(err) { clearTimeout(timer); if (err) reject(err); else resolve(); }
      const consume = (buf) => {
        output += buf.toString();
        if (output.includes("BOOT_PROBE_FAILED")) finish(new Error(output));
        else if (output.includes(`listening on :${publicPort}`)) finish();
      };
      child.stdout.on("data", consume);
      child.stderr.on("data", consume);
      child.once("exit", () => finish(new Error(output || "Supervisor exited early")));
    });
    const healthy = await fetch(`http://127.0.0.1:${publicPort}/api/health`);
    assert.equal(healthy.status, 200);
    assert.deepEqual(await healthy.json(), { ok: true });
  } finally {
    child.kill("SIGTERM");
    await exited;
    env.cleanup();
  }
});
