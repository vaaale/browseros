// Settings → Repositories → Add → Marketplace creates or clones one of the
// user's marketplaces — and Remove deletes one (071, US1, FR-071, FR-075).
//
//   npm run test:unit -- tests/specs/add-marketplace.test.ts
//
// Kind "marketplace" used to register a SPEC STORE under BOS_SPECS_ROOT with
// `owner: "marketplace"` — a second meaning of "marketplace repository" whose
// items could not be installed, built or branched as items. Now it makes a real
// writable marketplace at `user-marketplaces/<id>/`, and every refusal happens
// before anything is left on disk: a partial add looks like success and blocks
// the retry (050 FR-006).
//
// Removing has no "forget": the folder under user-marketplaces/ IS the
// registration (Clarify Q3). It is refused while anything still depends on the
// marketplace — an installed item, a branch coupled to it — naming them.
//
// Driven through POST /api/repositories, the route the dialog calls.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { GET, POST } from "../../src/app/api/repositories/route";
import { setBranchScope } from "../../src/lib/specs/branch-scope";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

let env: ReturnType<typeof useTestDataDir>;
let upstreams: string[] = [];
test.beforeEach(() => {
  env = useTestDataDir("add-marketplace");
  upstreams = [];
});
test.afterEach(async () => {
  for (const u of upstreams) rmSync(u, { recursive: true, force: true });
  await env.cleanup();
});

async function post(body: Record<string, unknown>) {
  const res = await POST(new NextRequest("http://bos.test/api/repositories", { method: "POST", body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

/** A bare upstream marketplace with these items and this manifest id. */
function upstream(manifestId: string, items: string[]): string {
  const work = mkdtempSync(join(tmpdir(), "mk-upstream-work-"));
  git(work, "init", "-q", "-b", "main");
  writeFileSync(join(work, "marketplace.json"), JSON.stringify({ id: manifestId, name: manifestId, items: [] }));
  for (const i of items) {
    mkdirSync(join(work, "items", i, "app"), { recursive: true });
    writeFileSync(join(work, "items", i, "app", "index.html"), `<p>${i}</p>`);
  }
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", "init");
  const bare = `${work}.git`;
  execFileSync("git", ["clone", "-q", "--bare", work, bare]);
  upstreams.push(work, bare);
  return bare;
}

const leftovers = () => (existsSync(join(env.dir, "user-marketplaces")) ? readdirSync(join(env.dir, "user-marketplaces")) : []);

test("Create new makes a repository with a first commit and a manifest named after it, listed as a removable marketplace", async () => {
  const r = await post({ op: "add", kind: "marketplace", id: "scratch-apps" });
  expect(r.body.error).toBeUndefined();
  const root = join(env.dir, "user-marketplaces", "scratch-apps");
  expect(git(root, "log", "--format=%s", "-1")).toBeTruthy();
  expect(JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8"))).toMatchObject({ id: "scratch-apps", name: "scratch-apps" });
  // A manifest the catalog accepts — it once lacked `version`, so every new
  // empty marketplace was listed with an error, holding no items, and could
  // never be a "Move to…" target (found by e2e/071-multiple-marketplaces).
  const { listCatalog } = await import("../../src/lib/marketplace/client");
  const own = (await listCatalog()).find((m) => m.id === "scratch-apps");
  expect(own).toMatchObject({ writable: true });
  expect(own?.error).toBeUndefined();

  const list = (await (await GET()).json()) as { repositories: Array<{ id: string; kind: string; removable: boolean }> };
  expect(list.repositories.find((x) => x.id === "scratch-apps")).toMatchObject({ kind: "marketplace", removable: true });
  // Not a spec store under BOS_SPECS_ROOT any more.
  expect(existsSync(join(env.dir, "specs", "scratch-apps"))).toBe(false);
});

test("Clone existing clones the whole repository there and records its remote under the marketplace's id", async () => {
  const url = upstream("team-manifest", ["notes"]);
  const r = await post({ op: "add", kind: "marketplace", id: "team-apps", url });
  expect(r.body.error).toBeUndefined();
  expect(existsSync(join(env.dir, "user-marketplaces", "team-apps", "items", "notes", "app", "index.html"))).toBe(true);
  const remotes = JSON.parse(readFileSync(join(env.dir, "config", "git-remotes.json"), "utf8")) as Array<{ filesystem: string; url: string }>;
  expect(remotes).toEqual(expect.arrayContaining([expect.objectContaining({ filesystem: "team-apps", url })]));
});

for (const [why, body, error] of [
  ["an unsafe id", { id: ".hidden" }, /not a valid/],
  ["an id another marketplace has", { id: "alex-apps" }, /alex-apps.*already/],
  ["an id a spec store has", { id: "user-specs" }, /user-specs.*already/],
  ["BrowserOS's own source id", { id: "bos-src" }, /bos-src.*already/],
] as const) {
  test(`refused, leaving nothing: ${why}`, async () => {
    buildUserMarketplaces(env.dir);
    mkdirSync(join(env.dir, "specs", "user-specs"), { recursive: true });
    git(join(env.dir, "specs", "user-specs"), "init", "-q");
    writeFileSync(join(env.dir, "specs", "user-specs", "spec-store.json"), JSON.stringify({ label: "x", owner: "user", writable: true, requiresPromote: false }));
    const before = leftovers();
    const r = await post({ op: "add", kind: "marketplace", ...body });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(error);
    expect(leftovers()).toEqual(before);
  });
}

test("refused, leaving nothing: the same remote twice — however it is spelled", async () => {
  const url = upstream("team-manifest", ["notes"]);
  expect((await post({ op: "add", kind: "marketplace", id: "team-apps", url })).body.error).toBeUndefined();
  const r = await post({ op: "add", kind: "marketplace", id: "team-again", url: `${url}/` });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/team-apps/);
  expect(leftovers()).toEqual(["team-apps"]);
});

test("refused, leaving nothing: a repository whose manifest id another marketplace already has", async () => {
  buildUserMarketplaces(env.dir);
  const r = await post({ op: "add", kind: "marketplace", id: "copy-of-alex", url: upstream("alex-apps", []) });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/alex-apps/);
  expect(leftovers()).not.toContain("copy-of-alex");
});

test("refused, leaving nothing: a repository holding item ids another marketplace has — named (a fork and its upstream)", async () => {
  buildUserMarketplaces(env.dir);
  const r = await post({ op: "add", kind: "marketplace", id: "fork", url: upstream("fork-manifest", ["pomodoro", "fresh"]) });
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/pomodoro/);
  expect(r.body.error).not.toMatch(/fresh/);
  expect(leftovers()).not.toContain("fork");
});

test("remove is refused while an installed item comes from it, or a branch is coupled to it — naming them", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(join(alex, "items", "pomodoro"), join(env.dir, "system", "pomodoro"));
  await setBranchScope("bos/testfixture-team-work", { kind: "marketplace-item", marketplaceId: "team-apps" });

  const a = await post({ op: "remove", id: "alex-apps", mode: "delete" });
  expect(a.status).toBe(400);
  expect(a.body.error).toMatch(/pomodoro/);
  const t = await post({ op: "remove", id: "team-apps", mode: "delete" });
  expect(t.status).toBe(400);
  expect(t.body.error).toMatch(/bos\/testfixture-team-work/);
  expect(existsSync(alex) && existsSync(team)).toBe(true);
});

test("there is no forget for a marketplace; delete removes it and its remotes", async () => {
  const url = upstream("team-manifest", ["notes"]);
  await post({ op: "add", kind: "marketplace", id: "team-apps", url });
  const f = await post({ op: "remove", id: "team-apps", mode: "forget" });
  expect(f.status).toBe(400);
  expect(f.body.error).toMatch(/delete/i);

  const d = await post({ op: "remove", id: "team-apps", mode: "delete" });
  expect(d.body.error).toBeUndefined();
  expect(existsSync(join(env.dir, "user-marketplaces", "team-apps"))).toBe(false);
  const remotes = JSON.parse(readFileSync(join(env.dir, "config", "git-remotes.json"), "utf8")) as Array<{ filesystem: string }>;
  expect(remotes.some((x) => x.filesystem === "team-apps")).toBe(false);
});
