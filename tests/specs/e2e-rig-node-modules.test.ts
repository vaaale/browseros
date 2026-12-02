import { test, expect } from "@playwright/test";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { copyNodeModules } from "../../e2e/rig/rig.mjs";

// The rig clones the checkout and copies its node_modules into the clone
// (e2e/rig/rig.mjs `provisionRepo`). A git WORKTREE commonly links its
// node_modules to the main checkout's (`node_modules -> ../browseros/
// node_modules`), and `cp -a` copies the LINK: the clone's node_modules then
// points outside the clone, Turbopack refuses to compile files outside its
// root — "Could not find the Next.js package (next/package.json)" — and the
// rig never becomes healthy (found starting the rig from the 069 worktree,
// 2026-10-24: every route answered the pages-router error, `build-manifest.json`
// ENOENT, and the start timed out after 180 s).
//
// What is copied is what node_modules IS, so the clone's is a directory inside
// its root; the links INSIDE it (.bin) stay links, as a plain `cp -a` keeps them.
//
//   npm run test:unit -- tests/specs/e2e-rig-node-modules.test.ts

let root: string;
test.beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "rig-node-modules-"));
});
test.afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function realModules(): Promise<string> {
  const real = path.join(root, "main", "node_modules");
  await fs.mkdir(path.join(real, "next"), { recursive: true });
  await fs.writeFile(path.join(real, "next", "package.json"), '{"name":"next"}');
  await fs.mkdir(path.join(real, ".bin"));
  await fs.symlink("../next/package.json", path.join(real, ".bin", "next"));
  return real;
}

test("a worktree's linked node_modules is copied as a directory inside the clone, its inner links kept", async () => {
  const real = await realModules();
  const worktree = path.join(root, "worktree");
  await fs.mkdir(worktree);
  await fs.symlink(real, path.join(worktree, "node_modules"));
  const clone = path.join(root, "clone");
  await fs.mkdir(clone);

  await copyNodeModules(path.join(worktree, "node_modules"), path.join(clone, "node_modules"));

  const copied = await fs.lstat(path.join(clone, "node_modules"));
  expect(copied.isSymbolicLink(), "the clone's node_modules is not a link out of the clone").toBe(false);
  expect(copied.isDirectory()).toBe(true);
  expect(await fs.readFile(path.join(clone, "node_modules", "next", "package.json"), "utf8")).toBe('{"name":"next"}');
  expect((await fs.lstat(path.join(clone, "node_modules", ".bin", "next"))).isSymbolicLink()).toBe(true);
});

test("a checkout's own node_modules directory is copied as before", async () => {
  const real = await realModules();
  const clone = path.join(root, "clone");
  await fs.mkdir(clone);
  await copyNodeModules(real, path.join(clone, "node_modules"));
  expect((await fs.lstat(path.join(clone, "node_modules"))).isDirectory()).toBe(true);
  expect(await fs.readFile(path.join(clone, "node_modules", "next", "package.json"), "utf8")).toBe('{"name":"next"}');
});
