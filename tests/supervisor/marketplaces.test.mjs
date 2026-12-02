// Which writable marketplaces exist — the Supervisor's half of the contract
// (071, FR-002). The Supervisor cannot import BOS source, so it carries its own
// copy of the discovery rule; this holds it to the SAME fixture BOS's half is
// held to (tests/apps/writable-contract.test.ts). If the two ever answer
// differently, a branch couples a marketplace BOS does not know, or BOS writes
// into one the Supervisor never mounts.
//
//   node --test tests/supervisor/marketplaces.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildUserMarketplaces, EXPECTED } from "../fixtures/user-marketplaces.mjs";
import { listWritableMarketplaces, marketplaceOfItem } from "../../tools/supervisor/lib/marketplaces.mjs";

test("the Supervisor lists exactly what BOS lists, usable or not", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "supervisor-marketplaces-"));
  try {
    buildUserMarketplaces(dataDir);
    const all = await listWritableMarketplaces(dataDir);
    assert.deepEqual(all.map((m) => m.id), EXPECTED.ids);
    assert.deepEqual(all.filter((m) => m.isRepo).map((m) => m.id), EXPECTED.usable);
    for (const m of all) assert.equal(m.root, join(dataDir, "user-marketplaces", m.id));
    for (const [item, mk] of Object.entries(EXPECTED.items)) {
      assert.equal((await marketplaceOfItem(dataDir, item))?.id, mk, item);
    }
    assert.equal(await marketplaceOfItem(dataDir, "stray"), null, "a non-repository cannot hold an item");
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

test("no folder is no marketplaces", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "supervisor-marketplaces-"));
  try {
    assert.deepEqual(await listWritableMarketplaces(dataDir), []);
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
  }
});

// A marketplace that is a SYMLINK to a checkout elsewhere (`data/user-apps ->
// ../../bos-marketplace` before 071) is one of the user's marketplaces to the
// Supervisor too — it couples it, promotes it and relinks into it. Its listing
// kept `Dirent.isDirectory()` only, false for a link, exactly like BOS's
// (tests/apps/writable-linked-marketplace.test.ts).
test("a marketplace linked in from elsewhere is listed, and holds its items", async () => {
  const root = mkdtempSync(join(tmpdir(), "supervisor-marketplaces-"));
  try {
    const dataDir = join(root, "data");
    const repo = join(root, "own-checkout");
    mkdirSync(join(repo, "items", "recipes"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    mkdirSync(join(dataDir, "user-marketplaces"), { recursive: true });
    symlinkSync(join("..", "..", "own-checkout"), join(dataDir, "user-marketplaces", "mine"));
    assert.deepEqual(await listWritableMarketplaces(dataDir), [{ id: "mine", root: join(dataDir, "user-marketplaces", "mine"), isRepo: true }]);
    assert.equal((await marketplaceOfItem(dataDir, "recipes"))?.id, "mine");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
