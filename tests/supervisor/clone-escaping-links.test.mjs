// Reproduction: a data clone breaks every RELATIVE symlink that leaves the data
// dir — and a broken link anywhere under the checkout fails `next build`.
//
// Found 2026-10-29, from Alex's `npm run build`:
//
//   FATAL: An unexpected Turbopack error occurred.
//   Path browseros/bos-data-clones/bos/agentic-editor-appearance/specs/bos-system-specs
//   could not be resolved because a component does not exist
//
// `provisionClone` copies the data dir with `cp -a` / `cp -al`, which copies a
// symlink's target TEXT byte for byte. A canonical data dir has links that
// leave it on purpose — `specs/bos-system-specs -> ../../../bos-system-specs/`
// (the external spec stores, 018), `user-apps -> ../../bos-marketplace` — and
// relative text means something else one level deeper: in
// `bos-data-clones/bos/<branch>/specs/` it points at
// `bos-data-clones/bos-system-specs`, which does not exist. Turbopack walks
// the whole project root whenever a module calls `fs` with a path it cannot
// resolve at build time (next.config.ts), and a link it cannot resolve there is
// a panic — so every preview branch with a clone broke the production build.
//
// A clone is a faithful copy: a link in it resolves to what it resolved to in
// the source. A relative link that stays inside the data dir already does (it
// points at the clone's OWN copy — isolation); one that leaves it is rewritten
// to the absolute target it had, which is what `cp -a` already does for an
// absolute link. On provision, and on re-provision — so a clone made before
// this is repaired the next time it is used.
//
//   node --test tests/supervisor/clone-escaping-links.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, symlinkSync, readlinkSync, realpathSync, rmSync, mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { makeSupervisorEnv } from "./_data-helpers.mjs";

const env = makeSupervisorEnv("clone-links-");
const { provisionClone } = await import("../../tools/supervisor/lib/worktree.mjs");
const { initLogStore, getLogStore } = await import("../../tools/supervisor/lib/log.mjs");
initLogStore(env.dataDir);
await getLogStore()._ready;

// The external spec stores, beside the data dir — as a developer checkout has them.
const outside = mkdtempSync(join(tmpdir(), "clone-links-stores-"));
mkdirSync(join(outside, "bos-system-specs"), { recursive: true });
writeFileSync(join(outside, "bos-system-specs", "README.md"), "the system store\n");

// specs/bos-system-specs: RELATIVE, and it leaves the data dir.
mkdirSync(join(env.dataDir, "specs"), { recursive: true });
const escaping = relative(join(env.dataDir, "specs"), join(outside, "bos-system-specs"));
symlinkSync(escaping, join(env.dataDir, "specs", "bos-system-specs"));
// skills/x -> ../system/x: relative, INSIDE the data dir.
mkdirSync(join(env.dataDir, "system", "x"), { recursive: true });
writeFileSync(join(env.dataDir, "system", "x", "SKILL.md"), "x\n");
mkdirSync(join(env.dataDir, "skills"), { recursive: true });
symlinkSync("../system/x", join(env.dataDir, "skills", "x"));
// An absolute link — cp -a keeps it, and so does this.
symlinkSync(join(outside, "bos-system-specs"), join(env.dataDir, "abs-link"));

test("a relative link that leaves the data dir resolves in the clone to what it resolved to in the source", async () => {
  const target = join(env.clones, "bos", "testfixture-links");
  mkdirSync(join(env.clones, "bos"), { recursive: true });
  await provisionClone(target);
  const link = join(target, "specs", "bos-system-specs");
  assert.equal(realpathSync(link), realpathSync(join(outside, "bos-system-specs")), "the clone's spec-store link dangles — and with it, the build");
  assert.equal(existsSync(join(link, "README.md")), true);
});

test("a relative link INSIDE the data dir still points at the clone's own copy — isolation is untouched", async () => {
  const target = join(env.clones, "bos", "testfixture-inside");
  await provisionClone(target);
  const link = join(target, "skills", "x");
  assert.equal(readlinkSync(link), "../system/x", "an inside link was rewritten");
  assert.equal(realpathSync(link), realpathSync(join(target, "system", "x")), "an inside link resolves into canonical data — the preview would edit base");
  // And the absolute link is as it was.
  assert.equal(readlinkSync(join(target, "abs-link")), join(outside, "bos-system-specs"));
});

test("a clone made before this — its escaping link broken — is repaired the next time it is provisioned", async () => {
  const target = join(env.clones, "bos", "testfixture-old");
  await provisionClone(target);
  // What the old code left: the source's relative text, one level deeper.
  const link = join(target, "specs", "bos-system-specs");
  rmSync(link);
  symlinkSync(escaping, link);
  assert.throws(() => realpathSync(link), /ENOENT/, "precondition: the link dangles, as on the user's box");
  const again = await provisionClone(target);
  assert.equal(again.method, "existing");
  assert.equal(realpathSync(link), realpathSync(join(outside, "bos-system-specs")));
});
