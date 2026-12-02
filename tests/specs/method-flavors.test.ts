// A method's vanilla workflow and its BOS flavor, chosen by where the work lands (090 FR-006).
//
//   npm run test:unit -- tests/specs/method-flavors.test.ts
//
// Alex, 2026-11-27: every pack has a vanilla workflow (software used elsewhere,
// as upstream ships it) and a BOS flavor (things that run in BOS); the flavor is
// chosen by where the work lands, and a project may choose the other. spec-kit
// is the first: `spec-kit` is upstream v1.4.5; `spec-kit-bos` is today's
// pipeline, unchanged until slice 2 rebuilds it.
//
// A pack's named workflows share ONE descriptor (049), so a flavor with other
// phases is a descriptor of its own, registered from `flavors/<id>/` with its
// own root — its skills are not the vanilla method's.
//
// D7: `bos-system-specs` followed the global default, so making BMAD the
// default turned BOS's own specs into BMAD. The system store binds nowhere.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { specsRoot } from "../../src/os/specs-dir";
import { ensureStores } from "../../src/lib/specs/seed";
import { methodForStore } from "../../src/lib/specs/pipeline";
import { __resetMethodsForTest, getMethod, registerMethod } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { registerRepository } from "../../src/lib/specs/repositories";
import { releaseStatus } from "../../src/lib/specs/method/releases";
import { listMethodSkills } from "../../src/lib/agent/skills/method-skills";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("method-flavors");
  __resetMethodsForTest();
  await ensureStores();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

function bindStore(storeId: string, binding: Record<string, string>): void {
  const f = join(specsRoot(), storeId, "spec-store.json");
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), ...binding }, null, 2));
}

test("the built-in pack registers the vanilla method and its BOS flavor, each with its own root", () => {
  ensureBuiltinMethod();
  expect(getMethod("spec-kit")?.flavor).toBeUndefined();
  expect(getMethod("spec-kit-bos")?.flavor?.of).toBe("spec-kit");
});

test("BOS's own stores get the BOS flavor; unbound, or bound to the method by name", async () => {
  expect((await methodForStore("user-specs")).id).toBe("spec-kit-bos");
  bindStore("user-specs", { method: "spec-kit" });
  __resetMethodsForTest();
  expect((await methodForStore("user-specs")).id).toBe("spec-kit-bos");
});

test("a registered repository gets vanilla", async () => {
  await registerRepository({ id: "shop", kind: "arbitrary", workflow: "spec-kit" });
  expect((await methodForStore("shop")).id).toBe("spec-kit");
});

test("a repository may choose the BOS flavor by its id; vanilla binds to repositories only, for now", async () => {
  await registerRepository({ id: "shop", kind: "arbitrary", workflow: "spec-kit-bos" });
  expect((await methodForStore("shop")).id, "the BOS flavor in a repository, chosen").toBe("spec-kit-bos");
  // Upstream's layout (specs/ and .specify/ at a project's root) does not fit
  // BOS's stores or apps yet; slice 2 brings apps that shape.
  const { canBindTo } = await import("../../src/lib/specs/method/types");
  ensureBuiltinMethod();
  expect(canBindTo(getMethod("spec-kit")!, "arbitrary")).toBe(true);
  expect(canBindTo(getMethod("spec-kit")!, "user-specs")).toBe(false);
  expect(canBindTo(getMethod("spec-kit")!, "item")).toBe(false);
});

test("the system store binds nowhere: the global default does not reach it (D7)", async () => {
  const { writeNamespace } = await import("../../src/lib/config/store");
  ensureBuiltinMethod();
  registerMethod({ ...getMethod("spec-kit")!, id: "other", label: "Other" });
  await writeNamespace("build-studio", { defaultMethod: "other" });
  const system = (await import("../../src/lib/specs/stores")).listStores;
  const sys = (await system()).find((s) => s.owner === "system")!;
  expect((await methodForStore(sys.id)).id).toBe("spec-kit-bos");
  expect((await methodForStore("user-specs")).id, "the default still reaches the user's store").toBe("other");
});

test("each has its own skills: upstream's commands rendered for its homes, and its adapter (091)", async () => {
  ensureBuiltinMethod();
  const vanilla = await listMethodSkills("spec-kit");
  const flavor = await listMethodSkills("spec-kit-bos");
  const ids = (l: typeof vanilla) => l.map((s) => s.id);
  expect(ids(vanilla)).toEqual(expect.arrayContaining(["speckit-plan", "speckit-bos"]));
  expect(ids(vanilla)).not.toContain("speckit-bos-flavor");
  expect(ids(flavor)).toEqual(expect.arrayContaining(["speckit-plan", "speckit-bos-flavor", "speckit-bos-design", "speckit-bos-review", "speckit-bos-ui-design", "speckit-bos-test"]));
  expect(ids(flavor)).not.toContain("speckit-bos");
  const plan = (l: typeof vanilla) => l.find((s) => s.id === "speckit-plan")!.content;
  expect(plan(flavor), "the flavor's speckit-plan is its own render, not vanilla's").toContain("speckit_script setup-plan");
  expect(plan(vanilla)).not.toContain("speckit_script");
});

test("vanilla updates from upstream, and its flavor with it (091): one pack's releases", async () => {
  ensureBuiltinMethod();
  expect((await releaseStatus("spec-kit")).updatable).toBe(true);
  expect(await releaseStatus("spec-kit-bos")).toEqual(await releaseStatus("spec-kit"));
});

test("an app's spec store gets the BOS flavor", async () => {
  const root = makeMarketplace(env.dir, "own");
  const item = join(root, "items", "notes");
  mkdirSync(join(item, "spec"), { recursive: true });
  writeFileSync(join(item, "spec", "spec.md"), "# Notes\n");
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", "notes"));
  expect((await methodForStore("item-notes")).id).toBe("spec-kit-bos");
});

test("two flavors of one method cannot claim the same kind of home: which one would be order, not choice", () => {
  ensureBuiltinMethod();
  const bos = getMethod("spec-kit-bos")!;
  expect(() => registerMethod({ ...bos, id: "spec-kit-other", label: "Other" })).toThrow(/spec-kit-bos.*spec-kit-other|spec-kit-other.*spec-kit-bos/);
  expect(getMethod("spec-kit-other"), "and it is not registered").toBeUndefined();
  // Re-registering the same flavor is an upgrade, not a second claim — by the
  // built-in pack, the one source that holds it (S2).
  expect(() => registerMethod(bos, undefined, "spec-kit", "builtin")).not.toThrow();
});
