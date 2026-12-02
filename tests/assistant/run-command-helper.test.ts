// run_command runs its children through the process helper (spec 058, design
// §8 rows 16 and 10).
//
//   npm run test:unit -- tests/assistant/run-command-helper.test.ts
//
// `runChild` spawned from the server and folded every failure into nothing:
//
//   child.on("error", () => finish(null));
//
// so a child that could not run — or, through the helper, a helper that died
// under it — came back as `{ ok: false, exitCode: null, output: "" }`: a
// failure with no cause. Its sandbox containers were removed by a SIGTERM hook
// that fired `docker rm` and let the server exit before it ran, and by nothing
// at all on a crash; they are now exit commands the helper runs (§3.5).

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { runCommand, NAMESPACE, _reapIdleContainersForTests } from "../../src/lib/system/run-command";
import { _exitCommandKeysForTests, _helperPidForTests, _inFlightPidsForTests } from "../../src/lib/process";

test.describe.configure({ mode: "serial" });

/** The local backend, with no mount that would need `sudo bos-vfs-link`. */
async function localBackend(dir: string, extra: Record<string, unknown> = {}): Promise<void> {
  await writeNamespace(NAMESPACE, {
    enabled: true,
    backend: "local",
    vfsMounts: [{ vfsPath: "/workspace", containerPath: join(dir, "no-link"), mode: "rw", enabled: false }],
    ...extra,
  });
}

test("a command's output comes back, and an idle one is killed by the watchdog", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-helper-idle");
  try {
    await localBackend(dir, { idleTimeoutSec: 1 });
    const ok = await runCommand({ command: "echo hello", sessionKey: "t:a" });
    expect(ok).toMatchObject({ ok: true, exitCode: 0, backend: "local" });
    expect(ok.output).toBe("hello\n");

    const idle = await runCommand({ command: "echo a; sleep 30", sessionKey: "t:a" });
    expect(idle.idleTimedOut).toBe(true);
    expect(idle.ok).toBe(false);
    expect(idle.output).toContain("a");
    expect(idle.durationMs).toBeLessThan(10_000);
  } finally {
    await cleanup();
  }
});

test("a helper that dies under a command is named in its output, not an empty failure", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-helper-lost");
  try {
    await localBackend(dir);
    // Wait for the COMMAND, not for any call in flight: runCommand runs git
    // through the helper before it starts the command.
    const started = join(dir, "started");
    const running = runCommand({ command: `touch ${started}; sleep 30`, sessionKey: "t:b" });
    const deadline = Date.now() + 10_000;
    while (!existsSync(started) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(_inFlightPidsForTests().length, "the command is running under the helper").toBeGreaterThan(0);
    process.kill(_helperPidForTests()!, "SIGKILL");
    const result = await running;
    expect(result.ok).toBe(false);
    expect(result.output).toMatch(/process helper exited/);
  } finally {
    await cleanup();
  }
});

test("a sandbox container registers its removal for server exit; the reaper's removal cancels it", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-helper-docker");
  const path = process.env.PATH;
  try {
    // A `docker` that answers what run-command asks and records every call.
    const bin = join(dir, "bin");
    const log = join(dir, "docker.log");
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "docker"),
      `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$1" in
  version) echo 27.0.0 ;;
  inspect) echo "Error: No such object: $4" >&2; exit 1 ;;
  rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;;
  run) echo 0123456789ab ;;
  exec) shift 3; exec "$@" ;;
esac
`,
    );
    chmodSync(join(bin, "docker"), 0o755);
    process.env.PATH = `${bin}:${path}`; // read at call time (FR-004)
    await writeNamespace(NAMESPACE, { enabled: true, backend: "docker", vfsMounts: [{ vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true }] });

    const result = await runCommand({ command: "echo in-sandbox", sessionKey: "t:docker" });
    expect(result).toMatchObject({ ok: true, backend: "docker" });
    expect(result.output).toBe("in-sandbox\n");
    const keys = _exitCommandKeysForTests().filter((k) => k.startsWith("run-command:bos-rc-"));
    expect(keys, "the container's removal is registered").toHaveLength(1);

    // The reaper's rm finds the container.
    writeFileSync(
      join(bin, "docker"),
      readFileSync(join(bin, "docker"), "utf8").replace(/ {2}rm\) .*\n/, "  rm) echo \"$3\" ;;\n"),
    );
    await _reapIdleContainersForTests(Date.now() + 60 * 60_000);
    expect(readFileSync(log, "utf8")).toMatch(/^rm -f bos-rc-/m);
    expect(_exitCommandKeysForTests().filter((k) => k.startsWith("run-command:bos-rc-")), "removed, so nothing left to remove at exit").toHaveLength(0);
  } finally {
    process.env.PATH = path;
    await cleanup();
  }
});
