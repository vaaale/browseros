// The Supervisor runs the 071 migration at startup — before anything that
// touches a marketplace repository — and names every open branch whose CODE
// predates 071 (071 design, Resolved question 1): such a branch's preview still
// looks for `data/user-apps`, so its apps break until the branch is updated
// from base. Logged, because a preview that silently loses its apps reads as a
// bug in the preview.
//
//   node --test tests/supervisor/data-migrations.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeSupervisorEnv, git } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("data-migrations-");
const { runDataMigrations, MIGRATION_MARKER } = await import("../../tools/supervisor/lib/data-migrations.mjs");
const { initLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);

test("canonical user-apps is migrated, and a branch without the 071 code is named", async () => {
  try {
    const apps = join(env.dataDir, "user-apps");
    mkdirSync(join(apps, "items", "notes"), { recursive: true });
    writeFileSync(join(apps, "items", "notes", "x.txt"), "x");
    git(apps, ["init", "-q", "-b", "main"]);
    git(apps, ["add", "-A"]);
    git(apps, ["commit", "-q", "-m", "init"]);

    // One branch cut before 071 (no marker in its tree), one after.
    git(env.repo, ["branch", "bos/testfixture-old-code"]);
    git(env.repo, ["checkout", "-q", "-b", "bos/testfixture-new-code"]);
    mkdirSync(join(env.repo, "tools", "migrate"), { recursive: true });
    writeFileSync(join(env.repo, MIGRATION_MARKER), "// marker\n");
    git(env.repo, ["add", "-A"]);
    git(env.repo, ["commit", "-q", "-m", "071"]);
    git(env.repo, ["checkout", "-q", "claude"]);

    const r = await runDataMigrations();
    assert.equal(r.changed, true);
    assert.equal(existsSync(join(env.dataDir, "user-marketplaces", "user-apps", "items", "notes")), true);
    assert.deepEqual(r.predating, ["bos/testfixture-old-code"]);

    const again = await runDataMigrations();
    assert.equal(again.changed, false);
    assert.deepEqual(again.predating, [], "named once, when the data moved — not on every boot");
  } finally {
    env.cleanup();
  }
});

// 086: the Supervisor runs the associations migration too — at startup, over
// canonical data, before anything reads the old files it replaces.
test("086: the old file-type selections are migrated at startup", async () => {
  try {
    mkdirSync(join(env.dataDir, "system"), { recursive: true });
    writeFileSync(join(env.dataDir, "system", "file-handlers.json"), JSON.stringify({ "text/markdown": "editor" }));
    const r = await runDataMigrations();
    assert.equal(r.changed, true);
    const assoc = JSON.parse(readFileSync(join(env.dataDir, "config", "app-associations.json"), "utf8"));
    assert.equal(assoc.files["text/markdown"], "editor");
    assert.equal(existsSync(join(env.dataDir, "system", "file-handlers.json")), false);
    assert.equal((await runDataMigrations()).changed, false);
  } finally {
    env.cleanup();
  }
});

test("startup removes retired installed-item skill links before building, in base and in clones", async () => {
  const clone = join(env.clones, "bos", "testfixture-retired-skills");
  try {
    for (const root of [env.dataDir, clone]) {
      const pack = join(root, "user-marketplaces", "fixtures", "items", "fixture-pack");
      mkdirSync(join(pack, "method", "skills", "kept"), { recursive: true });
      mkdirSync(join(root, "system"));
      mkdirSync(join(root, "skills", "local"), { recursive: true });
      symlinkSync(pack, join(root, "system", "fixture-pack"));
      symlinkSync("../system/fixture-pack/method/skills/retired", join(root, "skills", "retired"));
      symlinkSync("../system/fixture-pack/method/skills/kept", join(root, "skills", "kept"));
      symlinkSync("../outside/user-link", join(root, "skills", "user-link"));
    }
    assert.equal((await runDataMigrations()).changed, true);
    for (const root of [env.dataDir, clone]) {
      const skills = join(root, "skills");
      assert.throws(() => lstatSync(join(skills, "retired")), { code: "ENOENT" });
      assert.ok(existsSync(join(skills, "kept")));
      assert.ok(lstatSync(join(skills, "local")).isDirectory());
      assert.ok(lstatSync(join(skills, "user-link")).isSymbolicLink());
    }
    assert.equal((await runDataMigrations()).changed, false);
  } finally {
    env.cleanup();
  }
});
