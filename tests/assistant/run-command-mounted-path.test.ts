// run_command reports a Files mount it cannot give, instead of binding a stub.
//
// Reproduction: `hostPath()` (src/os/vfs.ts) answered the LOCAL directory for
// any VFS path and never asked the mount table:
//
//   export function hostPath(vfsPath: string): string {
//     return resolveSafe(vfsPath);
//   }
//
// so a Command Execution mount of `/Specs/user-specs` — Settings offers every
// top-level VFS folder, `/Specs`, `/Docs`, `/Methods` and `/Projects`
// included — bound `data/vfs/Specs/user-specs`, the EMPTY stub directory that
// exists only so the folder lists, not the spec store the VFS serves there.
// The command saw an empty folder, and whatever it wrote there was never in
// the store. Now hostPath refuses a path served by a mount (or holding one
// below it, or in a branch-scoped namespace), naming it, and run_command
// reports that rather than mounting the stub.
//
//   npm run test:unit -- tests/assistant/run-command-mounted-path.test.ts

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeNamespace } from "../../src/lib/config/store";
import { NAMESPACE, runCommand } from "../../src/lib/system/run-command";
import * as vfs from "../../src/os/vfs";

test.describe.configure({ mode: "serial" });

let env: ReturnType<typeof useTestDataDir>;
let restorePath: () => void;
let log: string;

test.beforeEach(() => {
  env = useTestDataDir("run-command-mounted-path");
  // A docker and a sudo that run nothing but record every call.
  const bin = join(env.dir, "bin");
  log = join(env.dir, "calls.log");
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/sh
echo "docker $*" >> ${JSON.stringify(log)}
case "$1" in
  version) echo 27.0.0 ;;
  rm) echo "Error response from daemon: No such container: $3" >&2; exit 1 ;;
  run) echo cafe ;;
  inspect) echo true ;;
  exec) echo ran ;;
esac
`,
  );
  writeFileSync(join(bin, "sudo"), `#!/bin/sh\necho "sudo $*" >> ${JSON.stringify(log)}\n`);
  chmodSync(join(bin, "docker"), 0o755);
  chmodSync(join(bin, "sudo"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${bin}:${path}`;
  restorePath = () => {
    process.env.PATH = path;
  };
});
test.afterEach(async () => {
  restorePath();
  await env.cleanup();
});

test("hostPath() refuses a path a mount serves, one that holds a mount, and a branch-scoped namespace — naming it", async () => {
  // Which reason is named (the store's mount, or the /Specs namespace it is
  // in) depends on what this worker has mounted; that it is refused by name
  // does not.
  await expect(vfs.hostPath("/Specs/user-specs")).rejects.toThrow(/^\/Specs\/user-specs has no folder on disk/);
  await expect(vfs.hostPath("/Specs/user-specs/some-project")).rejects.toThrow(/^\/Specs\/user-specs\/some-project has no folder on disk/);
  await expect(vfs.hostPath("/Specs")).rejects.toThrow(/^\/Specs has no folder on disk/);
  await expect(vfs.hostPath("/Projects/anything")).rejects.toThrow(/^\/Projects\/anything has no folder on disk/);
  // A plain folder is still answered.
  expect(await vfs.hostPath("/Documents/x.txt")).toBe(join(env.dir, "vfs", "Documents", "x.txt"));
});

test("the docker backend refuses a mounted Files path by name and binds no stub", async () => {
  await writeNamespace(NAMESPACE, {
    enabled: true,
    backend: "docker",
    vfsMounts: [
      { vfsPath: "/workspace", containerPath: "/workspace", mode: "rw", enabled: true },
      { vfsPath: "/Specs/user-specs", containerPath: "/specs", mode: "rw", enabled: true },
    ],
  });
  const res = await runCommand({ command: "ls /specs", sessionKey: "mounted-path:docker" });
  expect(res.ok).toBe(false);
  expect(res.output).toMatch(/the Files mount \/Specs\/user-specs → \/specs cannot be given to a command/);
  expect(readFileSync(log, "utf8")).not.toMatch(/vfs\/Specs\/user-specs:\/specs/);
  expect(readFileSync(log, "utf8")).not.toContain("docker exec");
});

test("the local backend reports a mounted Files path in the command's output and links no stub", async () => {
  const link = join(env.dir, "specs-link");
  await writeNamespace(NAMESPACE, {
    enabled: true,
    backend: "local",
    vfsMounts: [
      { vfsPath: "/workspace", containerPath: join(env.dir, "no-link"), mode: "rw", enabled: false },
      { vfsPath: "/Specs/user-specs", containerPath: link, mode: "rw", enabled: true },
    ],
  });
  const res = await runCommand({ command: "echo ran", sessionKey: "mounted-path:local" });
  expect(res.output).toMatch(/\/Specs\/user-specs/);
  expect(res.output).toContain("ran");
  expect(readFileSync(log, "utf8")).not.toContain(link);
});
