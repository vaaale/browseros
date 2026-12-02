// Every one of the user's marketplaces is its own git repository in Settings →
// Repositories — Pull, Push and its remotes — with its folder name as its id
// (071, FR-070).
//
//   npm run test:unit -- tests/gitops/marketplace-gitfs.test.ts
//
// filesystems.ts listed exactly one, by name:
//
//     const userApps = path.join(dataDir(), "user-apps");
//     await ensureRepo(userApps);
//     instances.push({ id: "user-apps", label: "User Apps", vfsPath: "/user-apps", root: userApps });
//
// — and CREATED it when absent. With several marketplaces, the second and
// later ones would have had no Pull/Push at all, and BOS would have kept
// recreating a `user-apps` nobody asked for. The id is what remote configs are
// tagged with (remote-config.ts), so it must be the marketplace's fixed id.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { getAvailableGitFsInstances } from "../../src/lib/gitops/filesystems";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("marketplace-gitfs");
});
test.afterEach(() => env.cleanup());

test("each marketplace repository is a git repository of its own, by its id; a folder that is not one is not offered Pull/Push", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  const byId = Object.fromEntries((await getAvailableGitFsInstances()).map((i) => [i.id, i]));
  expect(byId["alex-apps"]).toMatchObject({ root: alex, label: "Alex's apps", vfsPath: "/user-marketplaces/alex-apps" });
  expect(byId["team-apps"]).toMatchObject({ root: team, label: "Team apps" });
  expect(byId["not-a-repo"]).toBeUndefined();
  expect(byId["user-apps"]).toBeUndefined();
});

test("BOS never creates a marketplace nobody asked for", async () => {
  await getAvailableGitFsInstances();
  expect(existsSync(join(env.dir, "user-apps"))).toBe(false);
  expect(existsSync(join(env.dir, "user-marketplaces"))).toBe(false);
});
