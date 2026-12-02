// D10: the spec-store code that took every failure for "absent" (090 FR-007).
//
//   npm run test:unit -- tests/specs/spec-swallows-d10.test.ts
//
// `constitution.ts`, `preflight.ts` and `seed.ts` read with `.catch(() => "")`
// and `.catch(() => [])`. A file that could not be read was reported as one that
// is not there — the constitution "absent", a Project "empty", a store with no
// units to orphan. The worst of them is preflight's: a unit it could not list
// is one it never reports, so it can call a method change safe that is not.
// Each now treats absence as absence and lets everything else reach the caller.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { reconcileConstitution } from "../../src/lib/specs/method/constitution";
import { preflightMethodChange } from "../../src/lib/specs/method/preflight";
import type { MethodDescriptor } from "../../src/lib/specs/method/types";
import { readFileSync } from "node:fs";

const FLAVOR = JSON.parse(readFileSync(join(process.cwd(), "seed/method-packs/spec-kit/flavors/bos/method.json"), "utf8")) as MethodDescriptor;
const OWN = (rel: string): MethodDescriptor => ({ ...FLAVOR, id: `own-${rel}`, constitutionRoot: "own", constitution: rel });

let env: ReturnType<typeof useTestDataDir>;
const locked: string[] = [];
test.beforeEach(async () => {
  env = useTestDataDir("spec-swallows-d10");
  await ensureStores();
});
test.afterEach(async () => {
  for (const p of locked.splice(0)) chmodSync(p, 0o755);
  await env.cleanup();
});

/** Traversable but not listable: a path inside still opens, a listing fails
 *  (EACCES) — so the listing is the one step that fails. */
function unlistable(p: string): void {
  chmodSync(p, 0o300);
  locked.push(p);
}

test("constitution: an absent file is absent; one that cannot be read is an error, not 'absent'", async () => {
  const userSpecs = join(specsRoot(), "user-specs");
  expect(await reconcileConstitution("user-specs", OWN("a.md"), OWN("b.md"), { isSystemStore: false, apply: false })).toEqual({ kind: "absent", expectedAt: "user-specs/b.md" });
  // A DIRECTORY where the constitution should be: reading it fails (EISDIR).
  mkdirSync(join(userSpecs, "a.md"));
  await expect(reconcileConstitution("user-specs", OWN("a.md"), OWN("b.md"), { isSystemStore: false, apply: false })).rejects.toThrow();
});

test("preflight: a Project it cannot list fails the check rather than reporting nothing to orphan", async () => {
  const userSpecs = join(specsRoot(), "user-specs");
  mkdirSync(join(userSpecs, "alpha", "001-one"), { recursive: true });
  writeFileSync(join(userSpecs, "alpha", "project.json"), JSON.stringify({ label: "Alpha" }));
  writeFileSync(join(userSpecs, "alpha", "001-one", "spec.md"), "# One\n");
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "-A"], { cwd: userSpecs });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "x"], { cwd: userSpecs });
  const other: MethodDescriptor = { ...FLAVOR, id: "other", sections: [{ rel: "", kind: "active", leafMarker: "proposal.md", numbering: "none" }] };
  expect((await preflightMethodChange("user-specs", FLAVOR, other)).wouldOrphan, "readable: the unit is found").toBe(true);
  unlistable(join(userSpecs, "alpha", "001-one"));
  await expect(preflightMethodChange("user-specs", FLAVOR, other)).rejects.toThrow(/EACCES|permission/i);
});

test("seeding: a store it cannot list stops the seeding, rather than being skipped as empty", async () => {
  const userSpecs = join(specsRoot(), "user-specs");
  writeFileSync(join(userSpecs, "loose.md"), "# loose\n");
  unlistable(userSpecs);
  await expect(ensureStores()).rejects.toThrow(/EACCES|permission/i);
});
