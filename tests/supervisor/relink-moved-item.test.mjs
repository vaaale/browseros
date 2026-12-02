// After `app_move`, an install link in a data clone that still points at the
// item's OLD canonical path is pointed at its new one (071, FR-107) — the same
// relinking the 071 migration uses, so the two cannot disagree. Paths outside
// the user's marketplaces are refused: this rewrites links, and must not be a
// way to point them anywhere.
//
//   node --test tests/supervisor/relink-moved-item.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readlinkSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("relink-moved-");
const { relinkMovedItem } = await import("../../tools/supervisor/lib/data-migrations.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

test("a clone's link to the item's old canonical path follows it; links elsewhere are left alone", async () => {
  try {
    const from = join(env.dataDir, "user-marketplaces", "alex-apps", "items", "notes");
    const to = join(env.dataDir, "user-marketplaces", "team-apps", "items", "notes");
    mkdirSync(to, { recursive: true });
    const clone = join(env.clones, "bos", "testfixture-other");
    mkdirSync(join(clone, "system"), { recursive: true });
    symlinkSync(from, join(clone, "system", "notes"));
    symlinkSync(join(clone, "user-marketplaces", "alex-apps", "items", "other"), join(clone, "system", "other"));

    assert.equal(await relinkMovedItem(from, to), 1);
    assert.equal(readlinkSync(join(clone, "system", "notes")), to);
    assert.equal(readlinkSync(join(clone, "system", "other")), join(clone, "user-marketplaces", "alex-apps", "items", "other"));

    await assert.rejects(relinkMovedItem("/etc", to), /user-marketplaces/);
  } finally {
    env.cleanup();
  }
});
