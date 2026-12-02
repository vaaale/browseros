// An item's provenance follows WHERE it lives — now that the user can have
// several marketplaces of their own (071, FR-010).
//
//   npm run test:unit -- tests/apps/item-origin.test.ts
//
// `deriveItemOrigin` (src/system/items/installed.ts) called an item the
// user's own only under the one hardcoded `dataDir()/user-apps/`:
//
//     const userApps = path.join(dataDir(), "user-apps") + path.sep;
//     if (resolved.startsWith(userApps)) return { origin: "local" };
//
// Under 071 that folder no longer exists, so every item of the user's own
// would have read as third-party: its plugin and service refused without
// consent, its app sandboxed. And a local item carried no marketplace id, so
// nothing could say WHICH of the user's marketplaces it came from.
//
// A preview's data clone keeps its base's absolute install links for every
// marketplace the branch does not couple, so a link into CANONICAL data is
// read from a preview too — it must still be the user's own.
//
// Driven through listInstalledItems, the one scanner every consumer reads.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, symlinkSync, writeFileSync } from "fs";
import path from "path";
import { useTestDataDir } from "../services/_test-env";
import { buildUserMarketplaces } from "../fixtures/user-marketplaces.mjs";
import { listInstalledItems } from "../../src/system/items/installed";
import { requiresOriginOptIn } from "../../src/system/items/origin-opt-in";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("item-origin");
});
test.afterEach(() => env.cleanup());

function link(dataRoot: string, id: string, target: string) {
  mkdirSync(path.join(dataRoot, "system"), { recursive: true });
  symlinkSync(target, path.join(dataRoot, "system", id), "dir");
}

test("an item in any of the user's marketplaces is theirs, and says which one", async () => {
  const { alex, team } = buildUserMarketplaces(env.dir);
  link(env.dir, "pomodoro", path.join(alex, "items", "pomodoro"));
  link(env.dir, "notes", path.join(team, "items", "notes"));

  const items = await listInstalledItems();
  const byId = Object.fromEntries(items.map((i) => [i.id, i]));
  expect(byId.pomodoro).toMatchObject({ origin: "local", marketplaceId: "alex-apps" });
  expect(byId.notes).toMatchObject({ origin: "local", marketplaceId: "team-apps" });
  expect(requiresOriginOptIn({ plugin: true, service: false }, byId.notes.origin)).toBe(false);
});

test("a registered read-only marketplace's item is still third-party", async () => {
  const clone = path.join(env.dir, "marketplace", "bos-marketplace", "items", "lunar");
  mkdirSync(path.join(clone, "app"), { recursive: true });
  writeFileSync(path.join(clone, "app", "index.html"), "<p>x</p>");
  link(env.dir, "lunar", clone);

  const [lunar] = await listInstalledItems();
  expect(lunar).toMatchObject({ origin: "marketplace", marketplaceId: "bos-marketplace" });
  expect(requiresOriginOptIn({ plugin: true, service: false }, lunar.origin)).toBe(true);
});

test("from a preview, a link into CANONICAL data's marketplace is still the user's own", async () => {
  const { team } = buildUserMarketplaces(env.dir);
  const clone = env.sibling("clone");
  mkdirSync(clone, { recursive: true });
  link(clone, "notes", path.join(team, "items", "notes"));

  // A preview: its data dir is the clone, canonical data is the base's.
  const prev = process.env.BOS_DATA_DIR;
  process.env.BOS_DATA_DIR = clone;
  try {
    const [notes] = await listInstalledItems();
    expect(notes).toMatchObject({ origin: "local", marketplaceId: "team-apps" });
  } finally {
    process.env.BOS_DATA_DIR = prev;
  }
});
