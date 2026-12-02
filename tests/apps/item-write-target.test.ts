// An item write lands in the marketplace its branch was created for — and an
// item id names ONE item across all the user's marketplaces (071, FR-011,
// FR-023, FR-024).
//
//   npm run test:unit -- tests/apps/item-write-target.test.ts
//
// installItem (src/lib/apps/store.ts) wrote every item into the one
// `user-apps` repo:
//
//     const root = userAppsDir(dataRoot);
//     await ensureRepo(root);
//
// With several marketplaces the branch scope says which (FR-023): no write
// tool takes a marketplace argument. And because an existing item's marketplace
// is derived from WHERE it lives, an id may exist in only one of them — a
// second `pomodoro` in another marketplace would make "where does pomodoro
// live" unanswerable.
//
// Driven through POST /api/apps, the route app_install calls.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { withStubSupervisor } from "./_stub-supervisor";
import { POST as installPost } from "../../src/app/api/apps/route";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { saveConversationMessages, setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";

const BRANCH = "bos/testfixture-write-target";
const CONV = "c-write-target";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("item-write-target");
  await saveConversationMessages(CONV, "a", []);
  await setConversationActiveFeatureBranch(CONV, BRANCH);
});
test.afterEach(() => env.cleanup());

async function install(name: string, id?: string) {
  const res = await installPost(
    new NextRequest("http://bos.test/api/apps", {
      method: "POST",
      body: JSON.stringify({ name, ...(id ? { id } : {}), files: { "app/index.html": "<p>x</p>" }, conversationId: CONV }),
    }),
  );
  return { status: res.status, body: (await res.json()) as { error?: string } };
}

const lastCommitFiles = (repo: string) =>
  execFileSync("git", ["-C", repo, "show", "--name-only", "--format=", "HEAD"], { encoding: "utf8" }).trim().split("\n");

test("a new app lands in the marketplace its branch is scoped to, committed there", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "team-apps" });
  const r = await install("Recipe Box");
  expect(r.body.error).toBeUndefined();
  expect(existsSync(path.join(team, "items", "recipe-box", "app", "index.html"))).toBe(true);
  expect(existsSync(path.join(alex, "items", "recipe-box"))).toBe(false);
  expect(lastCommitFiles(team)).toContain("items/recipe-box/app/index.html");
});

test("an id that already lives in ANOTHER of the user's marketplaces is refused, naming it, before anything is written", async () => {
  const { team } = buildUserMarketplaces(env.dir);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "team-apps" });
  const r = await install("Pomodoro", "pomodoro");
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/pomodoro.*alex-apps/);
  expect(existsSync(path.join(team, "items", "pomodoro"))).toBe(false);
});

test("a branch tied to no marketplace cannot create an item, and says so", async () => {
  buildUserMarketplaces(env.dir);
  await setBranchScope(BRANCH, { kind: "bos-core" });
  const r = await install("Recipe Box");
  expect(r.status).toBe(400);
  expect(r.body.error).toMatch(/not tied to a marketplace/);
});

test("on base, a branch's write goes to its data clone's mount of THAT marketplace — and is refused, never redirected live, when it is not mounted", async () => {
  buildUserMarketplaces(env.dir);
  const clone = env.sibling("clone");
  buildUserMarketplaces(clone); // the clone's copy: team-apps stands in for the branch's mount
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "team-apps" });
  await withStubSupervisor(
    clone,
    async () => {
      const r = await install("Recipe Box");
      expect(r.body.error).toBeUndefined();
      expect(existsSync(path.join(clone, "user-marketplaces", "team-apps", "items", "recipe-box"))).toBe(true);
      expect(existsSync(path.join(env.dir, "user-marketplaces", "team-apps", "items", "recipe-box"))).toBe(false);
    },
    BRANCH,
  );

  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "absent-here" });
  await withStubSupervisor(
    clone,
    async () => {
      const r = await install("Other App");
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/absent-here/);
      expect(existsSync(path.join(env.dir, "user-marketplaces", "absent-here"))).toBe(false);
    },
    BRANCH,
  );
});

// FR-040: with no branch to read a choice from and nobody to ask (a headless
// run), a NEW item with several marketplaces is refused, listing them — never
// put in one of them by guess. With exactly one there is nothing to choose.
test("an unbranded new item with several marketplaces is refused listing them; with one, it goes there", async () => {
  const { installItem } = await import("../../src/lib/apps/store");
  buildUserMarketplaces(env.dir);
  await expect(installItem({ name: "Guess", files: { "app/index.html": "<p>x</p>" } })).rejects.toThrow(/alex-apps.*team-apps/);

  const solo = env.sibling("solo");
  execFileSync("mkdir", ["-p", path.join(solo, "user-marketplaces", "only")]);
  execFileSync("git", ["init", "-q"], { cwd: path.join(solo, "user-marketplaces", "only") });
  const prev = process.env.BOS_DATA_DIR;
  process.env.BOS_DATA_DIR = solo;
  try {
    await installItem({ name: "Lone", files: { "app/index.html": "<p>x</p>" } });
    expect(existsSync(path.join(solo, "user-marketplaces", "only", "items", "lone"))).toBe(true);
  } finally {
    process.env.BOS_DATA_DIR = prev;
  }
});
