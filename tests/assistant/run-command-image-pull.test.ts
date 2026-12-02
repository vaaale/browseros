// The default sandbox image is built locally — it must never be pulled.
//
//   npm run test:unit -- tests/assistant/run-command-image-pull.test.ts
//
// `browseros/run-command:latest` is built from docker/run-command/Dockerfile;
// nothing publishes it. But `docker run` pulls a missing image from Docker Hub
// by default, so on a host that never built it, the first run_command would
// pull — and run, with the user's /workspace mounted — whatever is published
// under that name by anyone. Found 2026-11-05 on a local BOS that had never
// built the image, as the Docker backend became reachable there again
// (tests/services/behind-bastion.test.ts).
//
// The contract: the default image runs with `--pull never`, and its absence is
// an error that says how to build it. An image the user names in Settings is
// theirs to fetch from wherever they keep it, so it is left to docker's default.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { runCommand, NAMESPACE } from "../../src/lib/system/run-command";

test.describe.configure({ mode: "serial" });

const MOUNTS = [{ vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true }];

/** A `docker` with no images at all: `run` fails the way docker does, and
 *  every call is recorded. Nothing starts, so nothing is left to clean up. */
async function withImagelessDocker(dir: string, fn: (calls: () => string[]) => Promise<void>): Promise<void> {
  const bin = join(dir, "bin");
  const log = join(dir, "docker.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "$*" >> ${JSON.stringify(log)}
case "$1" in
  version) echo 27.0.0 ;;
  rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;;
  run) echo "docker: Error response from daemon: No such image" >&2; exit 125 ;;
esac
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  try {
    await fn(() => readFileSync(log, "utf8").split("\n").filter(Boolean));
  } finally {
    process.env.PATH = path;
  }
}

test("the default image is never pulled, and its absence says how to build it", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-default-image");
  try {
    await writeNamespace(NAMESPACE, { enabled: true, backend: "docker", vfsMounts: MOUNTS });
    await withImagelessDocker(dir, async (calls) => {
      const result = await runCommand({ command: "echo hi", sessionKey: "t:default-image" });

      const run = calls().find((c) => c.startsWith("run "));
      expect(run).toContain("--pull never");
      expect(result.ok).toBe(false);
      expect(result.output).toContain("docker build -t browseros/run-command:latest docker/run-command");
    });
  } finally {
    await cleanup();
  }
});

test("an image named in Settings is left to docker's own pull policy", async () => {
  const { dir, cleanup } = useTestDataDir("run-command-custom-image");
  try {
    await writeNamespace(NAMESPACE, { enabled: true, backend: "docker", dockerImage: "registry.example/me/sandbox:1", vfsMounts: MOUNTS });
    await withImagelessDocker(dir, async (calls) => {
      await runCommand({ command: "echo hi", sessionKey: "t:custom-image" });

      const run = calls().find((c) => c.startsWith("run "));
      expect(run).toContain("registry.example/me/sandbox:1");
      expect(run).not.toContain("--pull");
    });
  } finally {
    await cleanup();
  }
});
