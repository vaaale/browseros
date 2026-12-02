// `bos-vfs-link`, the root helper the local run_command backend calls through
// sudo, links only Command Execution mounts — nothing else, anywhere.
//
// Reproduction: the BOS image gives its user passwordless sudo to the helper
// (Dockerfile: `user ALL=(root) NOPASSWD: /usr/local/bin/bos-vfs-link`), and
// the helper checked only that both paths were absolute:
//
//   mkdir -p "$TARGET"
//   ln -sfn "$TARGET" "$LINK"
//   …
//   [ -L "$LINK" ] && rm "$LINK"
//
// So any command the agent ran could, as root, replace `/lib64` (the dynamic
// loader's directory) or `/root/.ssh` with a link to a folder it controls,
// create a directory anywhere, or delete any symbolic link on the system —
// root in the container from any local command.
//
// The contract: `add` links only `<link parent>/<name>` (the shape of every
// mount Settings → Command Execution makes: `/Documents`, `/workspace`), only
// where nothing is or where a link into the VFS already is, only to an
// EXISTING directory whose real location is inside a configured VFS root, and
// creates nothing else; `remove` removes only such a link. Every `..`,
// symlink, nested-path and reserved-name trick is refused.
//
// The helper reads its roots from a root-owned file the entrypoint writes;
// when NOT run as root it may be pointed at another (BOS_VFS_LINK_CONF) —
// which grants nothing, since it then acts with its caller's own rights. That
// is how this test runs it, against a temp root, with no sudo.
//
//   npm run test:unit -- tests/assistant/run-command-vfs-link-helper.test.ts

import { test, expect } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HELPER = join(process.cwd(), "docker", "bos-vfs-link", "bos-vfs-link");

let tmp: string;
let root: string; // stands in for "/"
let vfs: string; // stands in for /app/data/vfs
let clone: string; // stands in for /bos/data-clones/bos/<branch>/vfs
let outside: string;

test.beforeEach(() => {
  test.skip(process.getuid?.() === 0, "as root the helper reads only its installed configuration");
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "bos-vfs-link-")));
  root = join(tmp, "root");
  vfs = join(root, "app", "data", "vfs");
  clone = join(root, "bos", "data-clones", "bos", "feat", "vfs");
  outside = join(tmp, "outside");
  for (const d of [join(vfs, "Documents"), join(vfs, "workspace"), join(clone, "Documents"), join(root, "etc"), join(root, "usr", "lib"), outside]) {
    mkdirSync(d, { recursive: true });
  }
  symlinkSync("usr/lib", join(root, "lib64")); // a system link, as on Debian
  symlinkSync(outside, join(vfs, "evil")); // planted by a command
  writeFileSync(
    join(tmp, "bos-vfs-link.conf"),
    `# test policy\nlink_parent ${root}\nvfs_root ${vfs}\nclone_root ${join(root, "bos", "data-clones", "bos")}\n`,
  );
});
test.afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
});

function helper(...args: string[]): { status: number | null; stderr: string } {
  const r = spawnSync(HELPER, args, {
    env: { PATH: process.env.PATH, BOS_VFS_LINK_CONF: join(tmp, "bos-vfs-link.conf") },
    encoding: "utf8",
  });
  return { status: r.status, stderr: r.stderr };
}

function refused(r: { status: number | null; stderr: string }): void {
  expect(r.status, r.stderr).not.toBe(0);
  expect(r.stderr).toMatch(/^bos-vfs-link: /);
}

test("a mount's link is made, re-pointed into a preview's clone, and removed", () => {
  expect(helper("add", join(root, "Documents"), join(vfs, "Documents")).status).toBe(0);
  expect(readlinkSync(join(root, "Documents"))).toBe(join(vfs, "Documents"));
  expect(helper("add", join(root, "Documents"), join(clone, "Documents")).status).toBe(0);
  expect(readlinkSync(join(root, "Documents"))).toBe(join(clone, "Documents"));
  expect(helper("remove", join(root, "Documents")).status).toBe(0);
  expect(existsSync(join(root, "Documents"))).toBe(false);
});

test("a link anywhere but directly in the link parent is refused", () => {
  refused(helper("add", join(root, "etc", "cron.d"), join(vfs, "Documents")));
  expect(existsSync(join(root, "etc", "cron.d"))).toBe(false);
  refused(helper("add", `${root}/x/../etc/evil`, join(vfs, "Documents")));
  refused(helper("add", "Documents", join(vfs, "Documents")));
  expect(existsSync(join(root, "etc", "evil"))).toBe(false);
});

test("a link over anything that is not already a VFS link is refused — a system directory, a system link, a reserved name", () => {
  refused(helper("add", join(root, "etc"), join(vfs, "Documents")));
  expect(lstatSync(join(root, "etc")).isDirectory()).toBe(true);
  expect(existsSync(join(root, "etc", "Documents"))).toBe(false);

  refused(helper("add", join(root, "lib64"), join(vfs, "Documents")));
  expect(readlinkSync(join(root, "lib64"))).toBe("usr/lib");

  // Not there here, but a name the system owns.
  refused(helper("add", join(root, "lib32"), join(vfs, "Documents")));
  refused(helper("add", join(root, "root"), join(vfs, "Documents")));
  expect(existsSync(join(root, "lib32"))).toBe(false);
  refused(helper("add", join(root, ".ssh"), join(vfs, "Documents")));

  // Names nobody reserved: what is there decides.
  mkdirSync(join(root, "existing-dir"));
  symlinkSync(outside, join(root, "foreign-link"));
  refused(helper("add", join(root, "existing-dir"), join(vfs, "Documents")));
  expect(existsSync(join(root, "existing-dir", "Documents"))).toBe(false);
  refused(helper("add", join(root, "foreign-link"), join(vfs, "Documents")));
  expect(readlinkSync(join(root, "foreign-link"))).toBe(outside);
  refused(helper("remove", join(root, "foreign-link")));
  expect(readlinkSync(join(root, "foreign-link"))).toBe(outside);
});

test("a target outside the VFS roots is refused — directly, through a link, by `..`, or not there yet", () => {
  refused(helper("add", join(root, "Documents"), outside));
  refused(helper("add", join(root, "Documents"), join(vfs, "evil")));
  refused(helper("add", join(root, "Documents"), `${vfs}/../../../../outside`));
  refused(helper("add", join(root, "Documents"), join(vfs, "not-yet")));
  expect(existsSync(join(vfs, "not-yet"))).toBe(false); // it creates nothing
  refused(helper("add", join(root, "Documents"), "relative/dir"));
  // A preview's clone is <clone_root>/<branch>/vfs — one segment, not any depth.
  const deep = join(root, "bos", "data-clones", "bos", "a", "b", "vfs");
  mkdirSync(deep, { recursive: true });
  refused(helper("add", join(root, "Documents"), deep));
  expect(existsSync(join(root, "Documents"))).toBe(false);
});

test("remove removes only a link into the VFS", () => {
  refused(helper("remove", join(root, "lib64")));
  expect(readlinkSync(join(root, "lib64"))).toBe("usr/lib");
  refused(helper("remove", join(root, "etc")));
  expect(lstatSync(join(root, "etc")).isDirectory()).toBe(true);
});

test("with no configuration it refuses everything", () => {
  rmSync(join(tmp, "bos-vfs-link.conf"));
  refused(helper("add", join(root, "Documents"), join(vfs, "Documents")));
  expect(existsSync(join(root, "Documents"))).toBe(false);
});
