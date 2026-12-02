// A method's skills are not library skills (073 US1, FR-001, FR-003, SC-001).
//
//   npm run test:unit -- tests/agent/method-skills-out-of-library.test.ts
//
// Before 073 every method pack's skills were linked (an installed pack) or
// copied (the built-in spec-kit) into the one global library, `data/skills/`,
// because skill resolution had one root — `skills/store.ts` said so:
//
//     Skills are COPIED where agents are DISCOVERED … skill resolution has a
//     single root today, so a pack skill has to land in it to be loadable at all.
//
// On the development box that put 38 method skills — 36 of them BMAD's —
// beside the user's own, in Settings → Skills and in every agent's skill grid.
// Driven through the real install (`installMethodPack`) and the real library
// read (`listSkills`), which is where reconciliation runs.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { listSkills } from "../../src/lib/agent/skills/store";
import { assetContentHash } from "../../src/system/marketplace/install/bundledAssets";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-skills-out");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

async function installFixture(): Promise<string> {
  const pack = writeMethodPack(env.dir, { packId: "fx", skills: ["fx-driver", "fx-step"], driverSkill: "fx-driver" });
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
  return pack.itemPath;
}

test("installing a method pack adds nothing to the skill library", async () => {
  await installFixture();
  const ids = (await listSkills()).map((s) => s.id);
  expect(ids).not.toContain("fx-driver");
  expect(ids).not.toContain("fx-step");
  expect(existsSync(join(env.dir, "skills", "fx-driver"))).toBe(false);
});

test("the built-in method's skills are not in the library either", async () => {
  const ids = (await listSkills()).map((s) => s.id);
  for (const id of ["speckit-plan", "speckit-bos", "speckit-bos-flavor"]) {
    expect(ids).not.toContain(id);
    expect(existsSync(join(env.dir, "skills", id))).toBe(false);
  }
});

test("reconciliation removes what earlier BOS put there, and keeps what the user edited", async () => {
  await installFixture();
  const skills = join(env.dir, "skills");
  mkdirSync(skills, { recursive: true });
  // An earlier BOS linked an installed pack's skill …
  symlinkSync(join("..", "system", "fx", "method", "skills", "fx-step"), join(skills, "fx-step"));
  // … and copied the built-in pack's, with provenance.
  const copy = join(skills, "spec-kit-driver");
  mkdirSync(copy, { recursive: true });
  writeFileSync(join(copy, "SKILL.md"), "---\nname: spec-kit-driver\ndescription: shipped\n---\nShipped body.\n");
  writeFileSync(join(copy, ".installed-from.json"), JSON.stringify({ itemId: "spec-kit", version: "1.0.0", contentHash: await assetContentHash(copy) }));
  // A copy of another pack skill the user then edited: theirs now.
  const edited = join(skills, "fx-driver");
  mkdirSync(edited, { recursive: true });
  writeFileSync(join(edited, "SKILL.md"), "---\nname: fx-driver\ndescription: shipped\n---\nShipped body.\n");
  writeFileSync(join(edited, ".installed-from.json"), JSON.stringify({ itemId: "fx", version: "1.0.0", contentHash: await assetContentHash(edited) }));
  writeFileSync(join(edited, "SKILL.md"), "---\nname: fx-driver\ndescription: mine\n---\nMy edited body.\n");

  const ids = (await listSkills()).map((s) => s.id);

  expect(() => lstatSync(join(skills, "fx-step")), "BOS's own link is gone").toThrow();
  expect(existsSync(copy), "an untouched copy is gone").toBe(false);
  expect(ids, "an edited copy stays, as the user's library skill").toContain("fx-driver");
  expect(ids).not.toContain("fx-step");
  expect(ids).not.toContain("spec-kit-driver");
});
