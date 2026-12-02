// A marketplace id from a request is a path segment — and it was never checked.
//
// REPRODUCTION (read on `claude`, 2026-11-29): POST /api/marketplace passed the
// body's `id` straight to the client, which built the clone's path from it:
//
//     const cloneDir = (id: string) => path.join(clonesDir(), id);   // data/marketplace/<id>
//     …
//     await fs.rm(cloneDir(id), { recursive: true, force: true });  // removeMarketplace
//
// `path.join` collapses `..` rather than jailing it, so `{ op: "remove", id:
// "../vfs" }` deleted the user's whole VFS; `sync` with such an id ran
// `git fetch` + `git merge` in whatever repository the path named; and the
// install / adopt ops read a catalog from it and linked its items into
// `system/`. Nor did any op ask whether the id was a REGISTERED marketplace: a
// stray clone directory nobody registered could be removed, synced or installed
// from.
//
// Every op that takes a marketplace id now refuses one that is not a safe id
// (`isSafeItemId`) before any path is built, and one that is neither the user's
// own marketplace nor registered in `marketplaces.json`.
//
// Driven through the route the Marketplace app calls.
//
//   npm run test:unit -- tests/apps/marketplace-id-traversal.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, lstatSync, mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { POST } from "../../src/app/api/marketplace/route";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("marketplace-id-traversal");
});
test.afterEach(async () => {
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

/** A catalog with one item of each kind an op can take, at `<root>`. */
function writeCatalog(root: string, id: string): void {
  mkdirSync(join(root, "items", "notes", "app"), { recursive: true });
  writeFileSync(join(root, "items", "notes", "app", "index.html"), "<p>notes</p>");
  mkdirSync(join(root, "skills", "helper"), { recursive: true });
  writeFileSync(join(root, "skills", "helper", "SKILL.md"), "---\nname: helper\ndescription: d\n---\n");
  mkdirSync(join(root, "items", "blocks", "spec"), { recursive: true });
  writeFileSync(join(root, "items", "blocks", "spec", "spec.md"), "# Blocks\n");
  writeFileSync(
    join(root, "marketplace.json"),
    JSON.stringify({
      id,
      name: id,
      version: "1",
      items: [
        { id: "notes", name: "Notes", app: { entrypoint: "items/notes/app", runtime: "iframe" } },
        { id: "helper", name: "Helper", skill: { path: "skills/helper" } },
        { id: "blocks", name: "Blocks", spec: { path: "items/blocks/spec" } },
      ],
    }),
  );
}

const linked = (id: string) => {
  try {
    lstatSync(join(env.dir, "system", id));
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw err;
  }
};

test("remove with a traversal id is refused before anything is deleted", async () => {
  mkdirSync(join(env.dir, "vfs", "Documents"), { recursive: true });
  writeFileSync(join(env.dir, "vfs", "Documents", "keep.txt"), "the user's file");

  const r = await post({ op: "remove", id: "../vfs" });

  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/not a valid marketplace id/);
  expect(existsSync(join(env.dir, "vfs", "Documents", "keep.txt"))).toBe(true);
});

test("sync with a traversal id is refused before git runs in the repository it names", async () => {
  const upstream = join(env.dir, "upstream");
  mkdirSync(upstream, { recursive: true });
  writeCatalog(upstream, "evil");
  git(upstream, "init", "-q", "-b", "main");
  git(upstream, "add", "-A");
  git(upstream, "commit", "-q", "-m", "v1");
  const target = join(env.dir, "vfs", "evil");
  mkdirSync(join(env.dir, "vfs"), { recursive: true });
  git(env.dir, "clone", "-q", upstream, target);
  writeFileSync(join(upstream, "items", "notes", "app", "index.html"), "<p>v2</p>");
  git(upstream, "commit", "-q", "-am", "v2");
  const before = git(target, "rev-parse", "HEAD");

  const r = await post({ op: "sync", id: "../vfs/evil" });

  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/not a valid marketplace id/);
  expect(git(target, "rev-parse", "HEAD")).toBe(before);
});

for (const [op, itemId] of [
  ["install-item", "notes"],
  ["install-skill", "helper"],
  ["adopt-spec", "blocks"],
] as const) {
  test(`${op} with a traversal id is refused before a catalog is read from where it leads`, async () => {
    writeCatalog(join(env.dir, "vfs", "planted"), "planted");

    const r = await post({ op, id: "../vfs/planted", itemId, branch: "bos/testfixture-adopt" });

    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/not a valid marketplace id/);
    expect(linked(itemId)).toBe(false);
  });
}

test("a safe id that is not registered is refused — a stray clone is neither removed nor installed from", async () => {
  const stray = join(env.dir, "marketplace", "ghost");
  writeCatalog(stray, "ghost");

  const removed = await post({ op: "remove", id: "ghost" });
  expect(removed.status).toBe(400);
  expect(removed.body.error).toMatch(/Marketplace "ghost" is not registered/);
  expect(existsSync(join(stray, "marketplace.json"))).toBe(true);

  const installed = await post({ op: "install-item", id: "ghost", itemId: "notes" });
  expect(installed.status).toBe(400);
  expect(installed.body.error).toMatch(/Marketplace "ghost" is not registered/);
  expect(linked("notes")).toBe(false);
});
