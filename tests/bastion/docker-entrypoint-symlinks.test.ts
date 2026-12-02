// docker-entrypoint.sh runs as root over a data mount the user owns, so no
// root-run chown/mkdir there may follow a symlink the user planted.
//
//   npm run test:unit -- tests/bastion/docker-entrypoint-symlinks.test.ts
//
// Reproduction (a user becomes root in their own container): BOS runs as
// "user", which owns /app/data, so anything BOS runs — an agent's
// run_command included — can do
//
//   rm -rf /app/data/vfs && ln -s /etc /app/data/vfs
//
// and restart the instance. The entrypoint, still root, then ran
//
//   mkdir -p "$BOS_DATA_DIR/vfs"
//   chown user:user "$BOS_DATA_DIR" "$BOS_DATA_DIR/vfs"     # follows the link
//   mkdir -p "$BOS_DATA_DIR/vfs/$_dir"                      # creates /etc/workspace
//   chown -R user:user "$BOS_DATA_DIR/vfs/$_dir"
//
// and a plain `chown` follows a symlink: /etc became the user's, and with it
// /etc/sudoers.d and /etc/passwd. `chown -R` does not follow a link named on
// its command line (GNU coreutils, the image's — `-P` is the default), but it
// does resolve every directory ABOVE that name, so a symlinked vfs/ carried
// the recursive chown out of the data mount too.
//
// The test runs the real script under `sh` with the privileged commands
// replaced by shims on PATH (the suite has no root and must not chown
// anything). The chown shim models GNU's semantics exactly — a plain chown
// follows its target, `-h` or `-R` (without -L/-H) acts on the name itself —
// and records the object each chown would really have changed. The "victim"
// directory stands in for /etc.

import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ENTRYPOINT = path.join(REPO_ROOT, "docker-entrypoint.sh");

async function writeShim(binDir: string, name: string, body: string): Promise<void> {
  await fs.writeFile(path.join(binDir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}

/** chown as GNU coreutils resolves it, recording the object it would change. */
const CHOWN_SHIM = [
  "deref=1",
  'owner=""',
  'for a in "$@"; do',
  '  case "$a" in',
  // -R without -L/-H is -P: the named link itself, never its target.
  '    -*) case "$a" in *h*|*R*) deref=0;; esac; case "$a" in *L*|*H*) deref=1;; esac; continue;;',
  "  esac",
  '  if [ -z "$owner" ]; then owner="$a"; continue; fi',
  '  if [ ! -e "$a" ] && [ ! -L "$a" ]; then echo "chown-missing $a" >> "$SHIM_LOG"; continue; fi',
  '  if [ "$deref" = 1 ]; then obj=$(realpath "$a");',
  '  else obj="$(cd "$(dirname "$a")" && pwd -P)/$(basename "$a")"; fi',
  '  echo "chown $obj" >> "$SHIM_LOG"',
  "done",
  "exit 0",
].join("\n");

let tmp: string;
let dataDir: string;
let victim: string;
let logFile: string;
let binDir: string;

test.beforeEach(async () => {
  tmp = path.join(os.tmpdir(), `bos-entrypoint-links-${randomBytes(6).toString("hex")}`);
  binDir = path.join(tmp, "bin");
  dataDir = path.join(tmp, "data");
  victim = path.join(tmp, "victim"); // stands in for /etc
  logFile = path.join(tmp, "shim.log");
  await fs.mkdir(binDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });
  await fs.mkdir(victim, { recursive: true });
  await fs.writeFile(path.join(victim, "passwd"), "root:x:0:0\n");
  await fs.writeFile(logFile, "");

  await writeShim(binDir, "chown", CHOWN_SHIM);
  // The account exists (a plain restart); stat reports root so every
  // conditional chown is taken; gosu, npm and ln must not run for real.
  await writeShim(binDir, "getent", "exit 0");
  await writeShim(binDir, "id", "exit 0");
  await writeShim(binDir, "stat", 'echo "0"');
  await writeShim(binDir, "gosu", "exit 0");
  await writeShim(binDir, "npm", "exit 0");
  await writeShim(binDir, "ln", "exit 0");
});

test.afterEach(async () => {
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Run the entrypoint; returns its exit status and stderr. */
function runEntrypoint(): { status: number; stderr: string } {
  try {
    execFileSync("sh", [ENTRYPOINT], {
      cwd: tmp,
      env: {
        ...process.env,
        PATH: `${binDir}:${process.env.PATH}`,
        SHIM_LOG: logFile,
        BOS_DATA_DIR: dataDir,
        BOS_VFS_LINK_CONF: path.join(binDir, "bos-vfs-link.conf"),
      },
      stdio: "pipe",
    });
    return { status: 0, stderr: "" };
  } catch (err) {
    const e = err as { status?: number; stderr?: Buffer };
    if (typeof e.status !== "number") throw err;
    return { status: e.status, stderr: String(e.stderr ?? "") };
  }
}

async function chownedObjects(): Promise<string[]> {
  return (await fs.readFile(logFile, "utf8"))
    .split("\n")
    .filter((l) => l.startsWith("chown "))
    .map((l) => l.slice("chown ".length));
}

test("a vfs/ that is a symlink out of the data mount is refused — nothing outside is created or chowned", async () => {
  await fs.symlink(victim, path.join(dataDir, "vfs"));
  const realVictim = await fs.realpath(victim);

  const { status, stderr } = runEntrypoint();

  // Guard the guard: the shim really stood in for the script's chowns (the
  // first, of /app, names a path this machine does not have).
  expect(await fs.readFile(logFile, "utf8")).toContain("chown-missing /app\n");

  const escaped = (await chownedObjects()).filter((o) => o === realVictim || o.startsWith(`${realVictim}/`));
  expect(escaped, "root chowned the link's target — the user now owns it").toEqual([]);
  expect((await fs.readdir(victim)).sort(), "root created directories through the link").toEqual(["passwd"]);
  // Refused out loud, naming the link — a container that came up anyway would
  // hide that its VFS is not the one BOS thinks it is.
  expect(status).not.toBe(0);
  expect(stderr).toContain(path.join(dataDir, "vfs"));
  expect(stderr).toMatch(/symbolic link/i);
});

test("a VFS leaf (vfs/Documents) that is a symlink is refused, and its target is never chowned", async () => {
  await fs.mkdir(path.join(dataDir, "vfs"));
  await fs.symlink(victim, path.join(dataDir, "vfs", "Documents"));
  const realVictim = await fs.realpath(victim);

  const { status, stderr } = runEntrypoint();

  const escaped = (await chownedObjects()).filter((o) => o === realVictim || o.startsWith(`${realVictim}/`));
  expect(escaped).toEqual([]);
  expect((await fs.readdir(victim)).sort()).toEqual(["passwd"]);
  expect(status).not.toBe(0);
  expect(stderr).toContain(path.join(dataDir, "vfs", "Documents"));
});

test("a normal data mount still starts, and the VFS root and leaves are handed to user", async () => {
  const { status } = runEntrypoint();
  expect(status).toBe(0);
  const objs = await chownedObjects();
  const realData = await fs.realpath(dataDir);
  expect(objs).toContain(path.join(realData, "vfs"));
  expect(objs).toContain(path.join(realData, "vfs", "workspace"));
  expect(objs).toContain(path.join(realData, "vfs", "Documents"));
});
