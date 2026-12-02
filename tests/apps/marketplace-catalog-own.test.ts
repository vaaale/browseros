// The Marketplace app lists EVERY marketplace of the user's as theirs — and
// learns which ones are from the server, never from a hardcoded id (071,
// FR-004, FR-072).
//
//   npm run test:unit -- tests/apps/marketplace-catalog-own.test.ts
//
// listCatalog (src/lib/marketplace/client.ts) prepended ONE local entry:
//
//     if (await pathExists(userAppsDir())) { … id: LOCAL_MARKETPLACE_ID … }
//
// and the client compared `mk.id === LOCAL_MARKETPLACE_ID` (a copied constant)
// to decide Rescan-vs-Sync and whether Remove applies. A second marketplace of
// the user's would have been invisible; one named anything but `user-apps`
// would have been offered Sync and Remove as if registered.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { listCatalog, removeMarketplace, syncMarketplace } from "../../src/lib/marketplace/client";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("marketplace-catalog-own");
});
test.afterEach(() => env.cleanup());

test("each of the user's marketplaces is its own catalog entry, flagged writable, named from its manifest, with its items", async () => {
  buildUserMarketplaces(env.dir);
  const catalog = await listCatalog();
  const byId = Object.fromEntries(catalog.map((c) => [c.id, c]));
  expect(byId["alex-apps"].error).toBeUndefined();
  expect(byId["alex-apps"]).toMatchObject({ writable: true, name: "Alex's apps" });
  expect(byId["alex-apps"].items.map((i) => i.id).sort()).toEqual(["pomodoro", "unit-converter"]);
  expect(byId["team-apps"]).toMatchObject({ writable: true, name: "Team apps" });
  expect(byId["team-apps"].items.map((i) => i.id)).toEqual(["notes"]);
  // Listed with its reason, never hidden.
  expect(byId["not-a-repo"]).toMatchObject({ writable: true, items: [] });
  expect(byId["not-a-repo"].error).toMatch(/not a git repository/);
});

test("a marketplace of the user's with no manifest yet gets one named after its id — committed in THAT repository", async () => {
  const root = join(env.dir, "user-marketplaces", "fresh-apps");
  execFileSync("mkdir", ["-p", join(root, "items", "x", "app")]);
  execFileSync("sh", ["-c", `echo '<p>x</p>' > ${join(root, "items", "x", "app", "index.html")}`]);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  await listCatalog();
  expect(JSON.parse(readFileSync(join(root, "marketplace.json"), "utf8"))).toMatchObject({ id: "fresh-apps", name: "fresh-apps" });
  expect(execFileSync("git", ["-C", root, "log", "--format=%s", "-1"], { encoding: "utf8" }).trim()).toBe("initialise marketplace manifest");
});

test("sync is nothing to do for one of the user's marketplaces, and removing one here is refused — it is removed in Settings → Repositories", async () => {
  buildUserMarketplaces(env.dir);
  expect((await syncMarketplace("team-apps")).reloaded).toEqual([]);
  await expect(removeMarketplace("team-apps")).rejects.toThrow(/Settings → Repositories/);
});
