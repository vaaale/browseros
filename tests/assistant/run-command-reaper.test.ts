// The docker backend's idle reaper never removes a sandbox container a command
// is running in, and a command that arrives while it removes one waits for it.
//
//   npm run test:unit -- tests/assistant/run-command-reaper.test.ts
//
// User report (2026-11-10): "The agent keeps claiming that jobs get killed,
// even though the idle timeout etc. is set to more than one hour." The chats
// held 20+ results like
//
//   {"ok":false,"exitCode":137,"durationMs":945538,"timedOut":false,"idleTimedOut":false,"backend":"docker"}
//
// — SIGKILLed after 903–956 s, with neither watchdog fired, under
// idleTimeoutSec = maxTimeoutSec = 3600. A container's `lastUsed` was stamped
// only when a command STARTED, and the reaper (every 60 s) removed any
// container whose last command started more than CONTAINER_TTL_MS (15 min)
// ago:
//
//   if (now - c.lastUsed > CONTAINER_TTL_MS) { … docker rm -f c.name … }
//
// — the running one included. `docker rm -f` takes its `docker exec` with it.
//
// And the reaper dropped the registry entry before its `docker rm -f` had
// finished, so a command arriving meanwhile ran its own `docker rm -f` on the
// same name and failed: "Failed to start sandbox container: … removal of
// container bos-rc-… is already in progress" (same chats).
//
// The fake `docker` below models both: `rm -f` SIGKILLs what was exec'd in the
// container, and is in progress for `rm-delay` seconds, during which a second
// `rm` of the name is refused as docker refuses it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { runCommand, NAMESPACE, _reapIdleContainersForTests } from "../../src/lib/system/run-command";

test.describe.configure({ mode: "serial" });

const HOUR = 60 * 60_000;

/** The sandbox container's name for a session — run-command.ts containerName(). */
const nameFor = (sessionKey: string) => "bos-rc-" + createHash("sha1").update(sessionKey).digest("hex").slice(0, 16);

/** A docker that keeps its containers as files under `state`, and logs every call. */
function fakeDocker(dir: string): { log: string; state: string; restore: () => void } {
  const bin = join(dir, "bin");
  const state = join(dir, "docker-state");
  const log = join(dir, "docker.log");
  mkdirSync(bin, { recursive: true });
  mkdirSync(state, { recursive: true });
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
S=${JSON.stringify(state)}
echo "$*" >> ${JSON.stringify(log)}
case "$1" in
  version) echo 27.0.0 ;;
  inspect) if [ -f "$S/$4" ]; then echo true; else echo "Error: No such object: $4" >&2; exit 1; fi ;;
  run) touch "$S/$4"; echo 0123456789ab ;;
  rm)
    n="$3"
    if [ -f "$S/$n.removing" ]; then echo "Error response from daemon: removal of container $n is already in progress" >&2; exit 1; fi
    if [ ! -f "$S/$n" ]; then echo "Error response from daemon: No such container: $n" >&2; exit 1; fi
    touch "$S/$n.removing"
    [ -f "$S/$n.pids" ] && kill -9 $(cat "$S/$n.pids") 2>/dev/null
    sleep "$(cat "$S/rm-delay" 2>/dev/null || echo 0)"
    rm -f "$S/$n" "$S/$n.removing" "$S/$n.pids"
    echo "$n" ;;
  exec)
    n="$3"; shift 3
    if [ ! -f "$S/$n" ]; then echo "Error response from daemon: No such container: $n" >&2; exit 1; fi
    echo $$ >> "$S/$n.pids"
    exec "$@" ;;
esac
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`; // read at call time
  return { log, state, restore: () => (process.env.PATH = path) };
}

async function dockerBackend(): Promise<void> {
  await writeNamespace(NAMESPACE, {
    enabled: true,
    backend: "docker",
    idleTimeoutSec: 3600,
    maxTimeoutSec: 3600,
    vfsMounts: [{ vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true }],
  });
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** How often the session's own container was removed. The registry is the
 *  process's, so a reap also visits other tests' containers. */
const removals = (log: string, sessionKey: string) =>
  readFileSync(log, "utf8").split("\n").filter((l) => l === `rm -f ${nameFor(sessionKey)}`).length;

test("a container is not reaped while a command runs in it, however long ago that command started", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-reaper-busy");
  const docker = fakeDocker(dir);
  try {
    await dockerBackend();
    const started = join(dir, "started");
    // `exec`, so the pid the fake records is the sleep's own.
    const running = runCommand({ command: `touch ${started}; exec sleep 2`, sessionKey: "reaper:busy" });
    await until(() => existsSync(started), "the command to start");
    const before = removals(docker.log, "reaper:busy");

    // As the reaper would see it an hour after the command started.
    await _reapIdleContainersForTests(Date.now() + HOUR);

    const result = await running;
    expect(removals(docker.log, "reaper:busy"), "the reaper removed the container under its command").toBe(before);
    expect(result).toMatchObject({ ok: true, exitCode: 0, backend: "docker" });
  } finally {
    docker.restore();
    await cleanup();
  }
});

test("a container's idle time counts from when its last command ENDED", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-reaper-ended");
  const docker = fakeDocker(dir);
  try {
    await dockerBackend();
    const started = Date.now();
    expect(await runCommand({ command: "sleep 2", sessionKey: "reaper:ended" })).toMatchObject({ ok: true });
    const ended = Date.now();
    const before = removals(docker.log, "reaper:ended");

    // 15 min after the command STARTED, but not yet after it ended.
    await _reapIdleContainersForTests(started + 15 * 60_000 + 500);
    expect(removals(docker.log, "reaper:ended"), "idle time was counted from the command's start").toBe(before);

    await _reapIdleContainersForTests(ended + 16 * 60_000);
    expect(removals(docker.log, "reaper:ended"), "reaped once idle 15 min after it ended").toBe(before + 1);
  } finally {
    docker.restore();
    await cleanup();
  }
});

test("a command that arrives while the reaper removes its session's container waits, then gets a new one", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-reaper-race");
  const docker = fakeDocker(dir);
  try {
    await dockerBackend();
    expect(await runCommand({ command: "true", sessionKey: "reaper:race" })).toMatchObject({ ok: true });
    writeFileSync(join(docker.state, "rm-delay"), "1");

    const reaping = _reapIdleContainersForTests(Date.now() + HOUR);
    await until(() => existsSync(join(docker.state, `${nameFor("reaper:race")}.removing`)), "the reaper's removal to start");

    const result = await runCommand({ command: "echo again", sessionKey: "reaper:race" });
    await reaping;
    expect(result.output).toBe("again\n");
    expect(result).toMatchObject({ ok: true, exitCode: 0 });
  } finally {
    docker.restore();
    await cleanup();
  }
});
