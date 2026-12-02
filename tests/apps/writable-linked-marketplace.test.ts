// A marketplace that is a SYMLINK to a repository elsewhere is still one of the
// user's marketplaces (071).
//
//   npm run test:unit -- tests/apps/writable-linked-marketplace.test.ts
//
// The user develops their items in a checkout of their own, outside BOS's data
// directory, and pointed BOS at it with a link: `data/user-apps ->
// ../../bos-marketplace`. Before 071 every consumer reached `data/user-apps`
// by path, which follows a link, so this simply worked. 071 discovers
// marketplaces by LISTING `user-marketplaces/`, and the listing kept
// `Dirent.isDirectory()` entries only — false for a link — so the user's whole
// marketplace vanished: no apps of theirs, every installed one read as
// third-party. The Supervisor's copy of the listing had the same filter.
//
// A link that leads nowhere is listed too, with the reason — not silently
// dropped, which would read as "you have no such marketplace".
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { execFileSync } from "child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "fs";
import { join, relative } from "path";
import { useTestDataDir } from "../services/_test-env";
import { listWritableMarketplaces, marketplaceOfItem } from "../../src/lib/marketplace/writable";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("writable-linked");
});
test.afterEach(() => env.cleanup());

/** A marketplace repository OUTSIDE the data dir, linked in by a relative link,
 *  as `ln -s ../../bos-marketplace` makes one. */
function linkedMarketplace(): string {
  const repo = env.sibling("own-checkout");
  mkdirSync(join(repo, "items", "recipes"), { recursive: true });
  writeFileSync(join(repo, "marketplace.json"), JSON.stringify({ id: "mine", name: "My checkout", items: [] }));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  mkdirSync(join(env.dir, "user-marketplaces"), { recursive: true });
  symlinkSync(relative(join(env.dir, "user-marketplaces"), repo), join(env.dir, "user-marketplaces", "mine"));
  return repo;
}

test("a marketplace linked in from elsewhere is listed and holds its items", async () => {
  linkedMarketplace();
  const [mine] = await listWritableMarketplaces();
  expect(mine).toMatchObject({ id: "mine", label: "My checkout", isRepo: true, root: join(env.dir, "user-marketplaces", "mine") });
  expect(mine.error).toBeUndefined();
  expect((await marketplaceOfItem("recipes"))?.id).toBe("mine");
});

test("a link that leads nowhere is listed with the reason, never dropped", async () => {
  mkdirSync(join(env.dir, "user-marketplaces"), { recursive: true });
  symlinkSync(join(env.dir, "nowhere"), join(env.dir, "user-marketplaces", "gone"));
  const [gone] = await listWritableMarketplaces();
  expect(gone).toMatchObject({ id: "gone", isRepo: false });
  expect(gone.error).toMatch(/nowhere/);
});
