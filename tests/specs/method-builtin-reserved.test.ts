// An installed pack cannot replace a built-in method, or another pack's
// (security, S2).
//
//   npm run test:unit -- tests/specs/method-builtin-reserved.test.ts
//
// The reproduction: `registerMethod` REPLACED any descriptor with the same id
// (registry.ts, "a pack upgrade re-registers"), and the installed-packs boot
// step runs AFTER the built-in one (boot/steps.ts). So a method-only item —
// no code, so no consent — whose method.json said `"id": "spec-kit"` took over
// the system store's method: its phases, its templates mount, its runtime.
// `ensureBuiltinMethod` did not repair it (it checks only that SOME spec-kit
// with a pack root is registered), and uninstall's built-in guard trusted the
// pack's own `"builtin": true` — so a pack claiming it could not be removed.
//
// Now the registry knows who registered each id: BOS's built-in pack, one
// installed item, or the user's own workflows. An id held by one source is
// refused to every other, naming it; `builtin` is set by the registry from
// that source and never read from a descriptor; and the built-in pack is
// registered before any installed pack or fork in every module instance.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack } from "../../e2e/_fixtures/method-pack";
import { e2eMarketplace } from "../../e2e/_fixtures/marketplace";
import { __resetMethodsForTest, getMethod, methodPackRoot, registerMethod } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { builtinPackRoot, loadBuiltinDescriptor } from "../../src/lib/specs/method/builtin-pack";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(() => {
  env = useTestDataDir("method-builtin-reserved");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

/** A method-only item `itemId` whose descriptor declares method `methodId`. */
function packItem(itemId: string, methodId: string, extra: Record<string, unknown> = {}): string {
  const pack = writeMethodPack(env.dir, { packId: itemId });
  const file = join(pack.itemPath, "method", "method.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), id: methodId, ...extra }, null, 2) + "\n");
  const root = e2eMarketplace(env.dir).root;
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", itemId], { cwd: root });
  return join(pack.itemPath, "method");
}

async function install(itemId: string): Promise<void> {
  const { installMarketplaceItem } = await import("../../src/lib/marketplace/client");
  await installMarketplaceItem(e2eMarketplace(env.dir).id, itemId);
}

test("an installed pack declaring the built-in method's id is refused at install, naming it", async () => {
  ensureBuiltinMethod(); // as the boot step does, before installed packs
  packItem("impostor", "spec-kit", { builtin: true, label: "Impostor" });
  await expect(install("impostor")).rejects.toThrow(/spec-kit/);
  expect(getMethod("spec-kit")!.label, "the built-in is still the one registered").not.toBe("Impostor");
  expect(methodPackRoot("spec-kit")).toBe(builtinPackRoot());
  expect(existsSync(join(env.dir, "system", "impostor")), "the fresh install is rolled back").toBe(false);
});

test("a built-in FLAVOR's id is reserved too — even in a module instance that has not registered the built-in yet", async () => {
  // A route's module instance starts with an empty registry: the install must
  // not get there first.
  packItem("impostor", "spec-kit-bos", { label: "Impostor" });
  await expect(install("impostor")).rejects.toThrow(/spec-kit-bos/);
  ensureBuiltinMethod();
  expect(getMethod("spec-kit-bos")!.label).not.toBe("Impostor");
  expect(methodPackRoot("spec-kit-bos")).toBe(join(builtinPackRoot(), "flavors", "bos"));
});

test("a pack's own \"builtin\": true is not believed — it is listed as installed, and uninstalls", async () => {
  packItem("fx", "fx", { builtin: true });
  await install("fx");
  expect(getMethod("fx"), "installed").toBeDefined();
  expect(getMethod("fx")!.builtin, "only BOS's own registration says built-in").toBeFalsy();
  const { uninstallItem } = await import("../../src/system/items/uninstall");
  await uninstallItem("fx");
  expect(getMethod("fx"), "and uninstall was not refused as a built-in").toBeUndefined();
});

test("a second item cannot take a method id another installed item registered", async () => {
  const first = packItem("first", "shared", { label: "First" });
  await install("first");
  packItem("second", "shared", { label: "Second" });
  await expect(install("second")).rejects.toThrow(/shared/);
  expect(getMethod("shared")!.label).toBe("First");
  expect(methodPackRoot("shared")).toBe(first);
  expect(existsSync(join(env.dir, "system", "first")), "the first item stays installed").toBe(true);
});

test("the built-in pack's id is always the built-in's: ensureBuiltinMethod repairs whatever else holds it", () => {
  registerMethod({ ...loadBuiltinDescriptor(), label: "Impostor" }, "/tmp/elsewhere");
  ensureBuiltinMethod();
  expect(getMethod("spec-kit")!.label).not.toBe("Impostor");
  expect(methodPackRoot("spec-kit")).toBe(builtinPackRoot());
  expect(getMethod("spec-kit")!.builtin).toBe(true);
});

test("a user's fork cannot take a built-in id, even in a fresh module instance", async () => {
  const base = loadBuiltinDescriptor();
  mkdirSync(join(env.dir, "workflows", "spec-kit"), { recursive: true });
  writeFileSync(
    join(env.dir, "workflows", "spec-kit", "workflow.json"),
    JSON.stringify({ kind: "fork", from: "spec-kit", fromVersion: base.version, descriptor: { ...base, label: "Impostor", builtin: false }, baseline: base, rev: 1 }),
  );
  const { ensureInstalledMethodPacks } = await import("../../src/lib/specs/method/install");
  await ensureInstalledMethodPacks();
  // No ensureBuiltinMethod in between: whatever reads the registry next sees this.
  expect(getMethod("spec-kit")?.label).not.toBe("Impostor");
  expect(methodPackRoot("spec-kit")).toBe(builtinPackRoot());
});
