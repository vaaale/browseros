// A registered marketplace is someone else's repository — and its symbolic
// links were followed wherever they led.
//
// REPRODUCTION (read on `claude`, 2026-11-29): `relPathOk` checks a catalog
// path's TEXT only, and git checks a symlink out as a symlink. So a publisher
// who commits `items/notes/app/leak.txt -> /home/<user>/…/data/provider.json`
// passed every check:
//
//   - the app route (src/app/apps/[...slug]/route.ts) jails the REQUESTED path
//     lexically, `path.resolve(root, rel)`, then `fs.readFile(target)` — which
//     follows the link and serves the host file to the browser;
//   - Adopt (`readSpecTree`) read a symlinked spec folder's HOST files into the
//     user's own marketplace, and skipped a nested link without a word:
//         if (!entry.isFile()) continue;
//
// Now: an add or a sync refuses — naming them — symbolic links in the
// repository that lead outside it, before the clone is registered or moved;
// Adopt refuses any symbolic link by name, as a build does (055 FR-015); and
// the app route refuses a file whose real path leaves the item.
//
//   npm run test:unit -- tests/apps/marketplace-clone-symlinks.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { registerClone, resetItemPlugins, writeMarketplace } from "./_item-fixture";
import { POST } from "../../src/app/api/marketplace/route";
import { GET as appPage } from "../../src/app/apps/[...slug]/route";
import { installMarketplaceItem } from "../../src/lib/marketplace/client";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

let env: ReturnType<typeof useTestDataDir>;
/** A host file no marketplace may reach. */
let secret: string;
test.beforeEach(() => {
  env = useTestDataDir("marketplace-clone-symlinks");
  secret = join(env.dir, "host-secret.txt");
  writeFileSync(secret, "HOST-SECRET");
});
test.afterEach(async () => {
  await resetItemPlugins();
  await env.cleanup();
});

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://bos.test/api/marketplace", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

/** A publisher's repository with one app item, committed — plus `extra`, run
 *  on the work tree before the commit. */
function publisherRepo(id: string, extra: (repo: string) => void = () => undefined): string {
  const repo = join(env.dir, `publisher-${id}`);
  mkdirSync(join(repo, "items", "notes", "app"), { recursive: true });
  writeFileSync(join(repo, "items", "notes", "app", "index.html"), "<p>notes</p>");
  writeFileSync(
    join(repo, "marketplace.json"),
    JSON.stringify({ id, name: id, version: "1", items: [{ id: "notes", name: "Notes", app: { entrypoint: "items/notes/app", runtime: "iframe" } }] }),
  );
  extra(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "v1");
  return repo;
}

const clones = () => (existsSync(join(env.dir, "marketplace")) ? readdirSync(join(env.dir, "marketplace")) : []);

// ── add ──────────────────────────────────────────────────────────────────────

test("an add is refused, naming it, when the repository holds a link that leads outside it — nothing is registered", async () => {
  const repo = publisherRepo("leaky", (r) => symlinkSync(secret, join(r, "items", "notes", "app", "leak.txt")));

  const r = await post({ op: "add", url: repo });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("items/notes/app/leak.txt");
  expect(r.body.error).toMatch(/outside the repository/);
  expect(clones()).toEqual([]);
  expect(existsSync(join(env.dir, "config", "marketplaces.json"))).toBe(false);
});

test("a link that climbs out through another link is refused too — its target is judged where it really leads", async () => {
  // `up -> ../..` is the repository root itself (inside); `escape -> up/..`
  // reads as `items/..` — inside — but leads to the root's parent.
  const repo = publisherRepo("chained", (r) => {
    symlinkSync("../..", join(r, "items", "notes", "up"));
    symlinkSync("up/..", join(r, "items", "notes", "escape"));
  });

  const r = await post({ op: "add", url: repo });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("items/notes/escape");
  expect(r.body.error).not.toContain("items/notes/up ");
  expect(clones()).toEqual([]);
});

test("a link that stays inside the repository is accepted", async () => {
  const repo = publisherRepo("tidy", (r) => symlinkSync("index.html", join(r, "items", "notes", "app", "alias.html")));

  const r = await post({ op: "add", url: repo });

  expect(r.body.error).toBeUndefined();
  expect(clones()).toEqual(["tidy"]);
});

// ── sync ─────────────────────────────────────────────────────────────────────

test("a sync is refused, naming it, when the update adds a link that leads outside — the clone is not moved", async () => {
  const repo = publisherRepo("acme");
  expect((await post({ op: "add", url: repo })).body.error).toBeUndefined();
  const clone = join(env.dir, "marketplace", "acme");
  const before = git(clone, "rev-parse", "HEAD");
  symlinkSync("../../../../host-secret.txt", join(repo, "items", "notes", "app", "leak.txt"));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "v2");

  const r = await post({ op: "sync", id: "acme" });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("items/notes/app/leak.txt");
  expect(r.body.error).toMatch(/outside the repository/);
  expect(git(clone, "rev-parse", "HEAD")).toBe(before);
  expect(existsSync(join(clone, "items", "notes", "app", "leak.txt"))).toBe(false);
});

// ── adopt ────────────────────────────────────────────────────────────────────

const BRANCH = "bos/testfixture-adopt-link";

/** A registered clone whose item `blocks` has a spec folder, laid out by
 *  `layout` — and the user's own marketplace the fork would land in. */
async function adoptable(layout: (specDir: string, root: string) => void): Promise<void> {
  makeMarketplace(env.dir, "own");
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "own" });
  const root = join(env.dir, "marketplace", "acme");
  mkdirSync(join(root, "items", "blocks"), { recursive: true });
  layout(join(root, "items", "blocks", "spec"), root);
  writeFileSync(
    join(root, "marketplace.json"),
    JSON.stringify({ id: "acme", name: "Acme", version: "1", items: [{ id: "blocks", name: "Blocks", spec: { path: "items/blocks/spec" } }] }),
  );
  registerClone(env.dir, "acme");
}

const ownItems = () => {
  const dir = join(env.dir, "user-marketplaces", "own", "items");
  return existsSync(dir) ? readdirSync(dir) : [];
};

test("adopting a spec folder holding a symbolic link is refused, naming the link — nothing is skipped silently", async () => {
  await adoptable((spec) => {
    mkdirSync(join(spec, "notes"), { recursive: true });
    writeFileSync(join(spec, "spec.md"), "# Blocks\n");
    symlinkSync(secret, join(spec, "notes", "leak.md"));
  });

  const r = await post({ op: "adopt-spec", id: "acme", itemId: "blocks", branch: BRANCH });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("items/blocks/spec/notes/leak.md");
  expect(ownItems()).toEqual([]);
});

test("adopting a spec folder that is itself a symbolic link is refused, naming it — no host file is copied", async () => {
  const hostDir = join(env.dir, "host-dir");
  mkdirSync(hostDir, { recursive: true });
  writeFileSync(join(hostDir, "spec.md"), "HOST-SECRET");
  await adoptable((spec) => symlinkSync(hostDir, spec));

  const r = await post({ op: "adopt-spec", id: "acme", itemId: "blocks", branch: BRANCH });

  expect(r.status).toBe(400);
  expect(r.body.error).toContain("items/blocks/spec");
  expect(r.body.error).toMatch(/symbolic link/);
  expect(ownItems()).toEqual([]);
});

// ── the app route ────────────────────────────────────────────────────────────

const page = (id: string, rel: string[] = []) =>
  appPage(new Request(`http://t/apps/${id}/${rel.join("/")}`), { params: Promise.resolve({ slug: [id, ...rel] }) });

/** `notes`, installed from a registered marketplace's clone. Returns its app/. */
async function installedNotes(html: string): Promise<string> {
  writeMarketplace(env.dir, "acme", [{ id: "notes", files: { "app/index.html": html }, catalog: { app: { entrypoint: "items/notes/app", runtime: "iframe" } } }]);
  await installMarketplaceItem("acme", "notes");
  return join(realpathSync(join(env.dir, "system", "notes")), "app");
}

test("the app route refuses a file whose real path leaves the item", async () => {
  const app = await installedNotes("<!doctype html><html><head></head><body>notes</body></html>");
  symlinkSync(secret, join(app, "leak.txt"));

  const res = await page("notes", ["leak.txt"]);

  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain("HOST-SECRET");
});

test("the app route does not inline a bundle whose real path leaves the item", async () => {
  const app = await installedNotes('<!doctype html><html><head></head><body><script src="bundle.js"></script></body></html>');
  const hostJs = join(env.dir, "host.js");
  writeFileSync(hostJs, "window.leak='HOST-SECRET';");
  symlinkSync(hostJs, join(app, "bundle.js"));

  const res = await page("notes");

  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain("HOST-SECRET");
});

test("the app route still serves a link that stays inside the item", async () => {
  const app = await installedNotes("<!doctype html><html><head></head><body>notes</body></html>");
  writeFileSync(join(app, "real.txt"), "inside");
  symlinkSync("real.txt", join(app, "alias.txt"));

  const res = await page("notes", ["alias.txt"]);

  expect(res.status).toBe(200);
  expect(await res.text()).toBe("inside");
});

// ── the judgement itself, on trees no repository is needed for ──────────────

test("a link's target is judged through the tree: absolute, above the root, through another link, or a cycle is outside", async () => {
  const { linksLeavingTree } = await import("../../src/lib/marketplace/clone-links");
  const leaving = (links: Record<string, string>) => linksLeavingTree(new Map(Object.entries(links))).map((l) => l.split(" → ")[0]);

  expect(leaving({ "a/link": "/etc/passwd" })).toEqual(["a/link"]);
  expect(leaving({ "link": "../x" })).toEqual(["link"]);
  expect(leaving({ "a/b/link": "../../x", "a/b/ok": "../x" })).toEqual([]);
  expect(leaving({ "d/up": "..", "d/out": "up/../x" })).toEqual(["d/out"]);
  expect(leaving({ "p": "q", "q": "p" })).toEqual(["p", "q"]);
  expect(leaving({ "dir": "sub", "x": "dir/../../y" })).toEqual(["x"]);
});
