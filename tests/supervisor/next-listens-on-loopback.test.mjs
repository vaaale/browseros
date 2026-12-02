// Reproduction (security, S1 — defence in depth): behind the Bastion, the
// container's front door (front-door.mjs) could be walked around.
//
//   node --test tests/supervisor/next-listens-on-loopback.test.mjs
//
// The Supervisor's public port refuses a non-loopback request that does not
// carry the container's Bastion proof — but it spawned every Next server it
// owns with `npx next start -p <port>`, and Next listens on every interface by
// default. So base (:3000) and each preview answered anyone who could reach the
// container directly, without passing the door at all:
//
//   curl 'http://bos-bob:3000/api/fs?op=list&path=/'
//
// The contract: behind the Bastion, the Supervisor's own Next servers listen
// on loopback only (`-H 127.0.0.1`); the Supervisor reaches them there, and
// the public port is the one way in.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSupervisorEnv } from "./_data-helpers.mjs";
import { installFakeNpx } from "./_server-helpers.mjs";

process.env.BOS_BASTION = "1";
process.env.BOS_HEALTH_TIMEOUT_MS = "5000";
const env = makeSupervisorEnv("next-loopback-");
const argvDir = mkdtempSync(join(tmpdir(), "next-loopback-argv-"));
process.env.FAKE_ARGV_FILE = join(argvDir, "argv.json");
const npx = installFakeNpx();

const { startProc, stopProc, waitHealthy } = await import("../../tools/supervisor/lib/proc.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

after(() => {
  npx.restore();
  rmSync(argvDir, { recursive: true, force: true });
});

test("behind the Bastion, a Supervisor-owned Next server listens on loopback only", async () => {
  const port = Number(process.env.BOS_PORT_BASE) + 7;
  const v = { role: "preview", branch: "bos/testfixture-loopback", worktree: env.repo, dataDir: env.dataDir, port, state: "building" };
  startProc(v);
  try {
    assert.equal(await waitHealthy(port, v), true);
    assert.ok(existsSync(process.env.FAKE_ARGV_FILE), "the server never recorded its argv");
    const argv = JSON.parse(readFileSync(process.env.FAKE_ARGV_FILE, "utf8"));
    const h = argv.indexOf("-H");
    assert.ok(h >= 0, `next was started without -H: ${argv.join(" ")}`);
    assert.equal(argv[h + 1], "127.0.0.1");
  } finally {
    await stopProc(v);
  }
});
