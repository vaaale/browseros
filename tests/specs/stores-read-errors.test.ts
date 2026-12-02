// Spec-store discovery must tell "there is nothing here" from "I could not look".
//
// listStores() answered every failure to read the specs root as "no stores":
//
//   try {
//     entries = await fs.readdir(root, { withFileTypes: true });
//   } catch {
//     entries = [];
//   }
//
// and isGitRepo / nearestRepoRoot / isDirectoryFollowingLinks did the same one
// level down. So a specs root BOS cannot read (permissions, an ownership change
// after a `docker exec` as root — see the hardlink-clone incident) or a store
// whose `.git` it cannot reach made every store vanish from Build Studio and
// Settings → Repositories without a word. That reads as data loss, and it
// hides the one fact that explains it.
//
// The expected absences stay absences: no specs root yet (first boot), a
// directory with no `.git`, a dangling symlink. Everything else is the error.
//   npm run test:unit -- tests/specs/stores-read-errors.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { execFileSync } from "child_process";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { listStores } from "../../src/lib/specs/stores";

/** Permission bits do not bind root, so the denied-access cases prove nothing there. */
const asRoot = process.getuid?.() === 0;

function store(dir: string, id: string): string {
  const root = join(dir, id);
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "spec-store.json"), JSON.stringify({ label: id, owner: "user", writable: true }));
  execFileSync("git", ["init", "-q"], { cwd: root });
  return root;
}

test("a specs root that does not exist yet is no stores, not an error", async () => {
  const { cleanup } = useTestDataDir("stores-root-absent");
  try {
    rmSync(specsRoot(), { recursive: true, force: true });
    const stores = await listStores();
    expect(stores.filter((s) => s.owner !== "item")).toEqual([]);
  } finally {
    await cleanup();
  }
});

test("a specs root BOS cannot read is an error, not 'no stores'", async () => {
  test.skip(asRoot, "root ignores permission bits");
  const { cleanup } = useTestDataDir("stores-root-unreadable");
  const root = specsRoot();
  mkdirSync(root, { recursive: true });
  store(root, "user-specs");
  chmodSync(root, 0o000);
  try {
    await expect(listStores()).rejects.toThrow(/EACCES/);
  } finally {
    chmodSync(root, 0o755);
    await cleanup();
  }
});

test("a store whose .git BOS cannot reach is an error, not a store that vanished", async () => {
  test.skip(asRoot, "root ignores permission bits");
  const { cleanup } = useTestDataDir("stores-git-unreachable");
  const root = specsRoot();
  mkdirSync(root, { recursive: true });
  const locked = store(root, "user-specs");
  chmodSync(locked, 0o600); // listable from the parent, but nothing inside can be reached
  try {
    await expect(listStores()).rejects.toThrow(/EACCES/);
  } finally {
    chmodSync(locked, 0o755);
    await cleanup();
  }
});

test("a dangling symlink and a directory with no .git are skipped, as before", async () => {
  const { cleanup } = useTestDataDir("stores-expected-absences");
  try {
    const root = specsRoot();
    mkdirSync(root, { recursive: true });
    store(root, "user-specs");
    symlinkSync(join(root, "..", "no-such-store"), join(root, "dangling"));
    mkdirSync(join(root, "not-a-repo"));
    writeFileSync(join(root, "not-a-repo", "spec-store.json"), JSON.stringify({ label: "x", owner: "user" }));

    const ids = (await listStores()).map((s) => s.id);

    expect(ids).toContain("user-specs");
    expect(ids).not.toContain("dangling");
    expect(ids).not.toContain("not-a-repo");
  } finally {
    await cleanup();
  }
});
