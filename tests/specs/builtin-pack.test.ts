// 046 T005 — the built-in pack registers like any other, and refuses uninstall
// (FR-001, FR-008, FR-009, SC-004, SC-005).
//   npm run test:unit -- tests/specs/builtin-pack.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { useTestDataDir } from "../services/_test-env";
import { registerBuiltinPack, builtinPackRoot, loadBuiltinDescriptor } from "../../src/lib/specs/method/builtin-pack";
import { loadSpeckitBos, SPEC_KIT_BOS_ROOT } from "./_speckit-bos";
import { getMethod, methodPackRoot, __resetMethodsForTest } from "../../src/lib/specs/method/registry";
import { uninstallMethodPack, BuiltinMethodUninstallError } from "../../src/lib/specs/method/install";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { __resetPackAgentRootsForTest, agentRoots } from "../../src/lib/agent/subagents/roots";
import { listSubAgents } from "../../src/lib/agent/subagents/store";

test("SC-005 — the pack reaches registration through the SAME sequence a marketplace pack does", async () => {
  // Asserted by FOLLOWING the sequence, not by grepping for `builtin` — FR-001
  // makes `builtin` a legitimate descriptor field, so its presence proves
  // nothing either way. What matters is that registration records a pack root
  // and an agent root exactly as installMethodPack does.
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();

  const manifest = await registerBuiltinPack();

  expect(getMethod("spec-kit")?.id).toBe("spec-kit");
  expect(methodPackRoot("spec-kit"), "pack-relative paths resolve against the pack, not BOS's tree").toBe(builtinPackRoot());
  // Since 089 the pack ships no agents (BOS's design roles are core), so the
  // same sequence registers no agent root for it — an absence, not a failure.
  expect(agentRoots().some((r) => r.packId === "spec-kit"), "a pack with no agents/ contributes no agent root").toBe(false);
  expect(manifest.templates, "templates are pack-relative, like any pack's").toBe("runtime/templates");
  // Its BOS flavor (090) registers in the same pass, rooted at its own folder.
  expect(getMethod("spec-kit-bos")?.flavor?.of).toBe("spec-kit");
  expect(methodPackRoot("spec-kit-bos")).toBe(SPEC_KIT_BOS_ROOT);
});

test("SC-004 — a builtin pack refuses uninstall, naming its dependant", async () => {
  __resetMethodsForTest();
  await registerBuiltinPack();

  let err: Error | undefined;
  try {
    await uninstallMethodPack("spec-kit");
  } catch (e) {
    err = e as Error;
  }
  expect(err).toBeInstanceOf(BuiltinMethodUninstallError);
  expect(err!.message, "names bos-system-specs as the dependant").toContain("bos-system-specs");
  expect(getMethod("spec-kit"), "and nothing is unregistered").toBeDefined();
});

test("registration happens BEFORE the first store read (ensureStoresOnce has several entry points)", () => {
  // The Edge Case in the spec. A store read that races registration renders an
  // EMPTY store, which reads as data loss rather than as a boot-order bug —
  // so resolution self-heals rather than depending on instrumentation order.
  __resetMethodsForTest();
  expect(getMethod("spec-kit")).toBeUndefined();
  ensureBuiltinMethod();
  expect(getMethod("spec-kit"), "any resolution path registers the pack on demand").toBeDefined();
});

test("the descriptor is the pack's method.json — no TS module survives as a fallback", () => {
  // T006. A surviving fallback would move the two-code-paths problem rather
  // than remove it: it is what gets read whenever the pack fails to load,
  // which is exactly when the failure should be heard.
  expect(existsSync("src/lib/specs/method/spec-kit.ts"), "the TS descriptor must be gone").toBe(false);
  expect(existsSync(join(builtinPackRoot(), "method.json"))).toBe(true);

  const onDisk = JSON.parse(readFileSync(join(builtinPackRoot(), "method.json"), "utf8"));
  expect(loadBuiltinDescriptor().id).toBe(onDisk.id);
  expect(loadBuiltinDescriptor().phases, "vanilla: upstream's nine commands (090)").toHaveLength(9);
  // BOS's pipeline is the flavor since 090; 045's invariants hold there.
  const loaded = loadSpeckitBos();
  expect(loaded.phases).toHaveLength(13); // upstream's nine and BOS's four: ui-design, design, review, test (091)
  // The invariants 045's parity depends on, re-asserted against the RELOCATED
  // descriptor: any edge makes `blocked` reachable and flips 120 live features.
  expect(loaded.phases.filter((p) => p.requires.length > 0)).toEqual([]);
  expect(loaded.artifactOrder).not.toContain("design.md");
  expect(loaded.constitutionRoot, "moving the pack must not move the constitution").toBe("system");
  expect(loaded.constitution).toBe(".specify/memory/constitution.md");
});

test("BOS's design roles are core agents, not the pack's (089)", async () => {
  // They were the pack's (046 T007) and named spec-kit's files, so no other
  // method could use them. Now they are seeded like every BOS agent, the pack
  // contributes none, and the retired Devil's Advocate resolves nowhere.
  const { cleanup } = useTestDataDir("builtin-pack-agents");
  try {
    __resetMethodsForTest();
    __resetPackAgentRootsForTest();
    await registerBuiltinPack();
    const agents = await listSubAgents();
    for (const id of ["architect", "architect-reviewer", "ui-designer"]) {
      const agent = agents.find((a) => a.id === id);
      expect(agent, `${id} resolves`).toBeDefined();
      expect(agent?.packId, `${id} belongs to no pack`).toBeUndefined();
    }
    expect(agents.map((a) => a.id)).not.toContain("devil-s-advocate");
  } finally {
    __resetPackAgentRootsForTest();
    await cleanup();
  }
});
