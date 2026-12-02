// An app is a spec-kit project with many features (092).
//
//   npm run test:unit -- tests/specs/speckit-apps.test.ts
//
// Before 092 an app under spec-kit was ONE spec (087): its spec folder was its
// only unit, because the method has a root section. Its second feature had
// nowhere to go — edited into the first spec, or written into user-specs, the
// wrong home. Upstream's model is a project of numbered features
// (`specs/NNN-feature/`); spec-kit · BOS (091) runs upstream's commands, whose
// `specify` makes a new feature folder for every request.
//
// The method says how a NEW app is laid out (`itemUnits`, `itemStoreRoot`);
// the data says how an existing one is read — an app's spec folder holding its
// leaf marker directly is one spec (another method's app, an older fork's),
// otherwise its units are the feature folders inside it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTestDataDir } from "../services/_test-env";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { ensureBuiltinMethod } from "../../src/lib/specs/method/resolve";
import { validateDescriptor } from "../../src/lib/specs/method/validate";
import { SPEC_KIT_BOS_ROOT } from "./_speckit-bos";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { getSpecification, listSpecifications, specTree } from "../../src/lib/specs/pipeline";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { createProjectIn } from "../../src/lib/specs/lifecycle";
import { createItemSpec } from "../../src/lib/specs/create";
import { itemSpecTools } from "../../src/lib/assistant/tools/server/specs";
import { saveConversationMessages, setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import type { ToolContext } from "../../src/lib/assistant/tools";

let env: ReturnType<typeof useTestDataDir>;
test.beforeEach(async () => {
  env = useTestDataDir("speckit-apps");
  __resetMethodsForTest();
  await ensureBuiltinMethod();
});
test.afterEach(async () => {
  __resetMethodsForTest();
  await env.cleanup();
});

test("spec-kit · BOS lays a new app out as upstream's project: specs/, numbered features", () => {
  const d = JSON.parse(readFileSync(join(SPEC_KIT_BOS_ROOT, "method.json"), "utf8"));
  expect(d.itemUnits).toBe("features");
  expect(d.itemStoreRoot).toBe("specs");
  expect(validateDescriptor(getMethod("spec-kit-bos")!)).toEqual([]);
});

test("itemUnits is one or features, and features needs a root section to number them in", () => {
  const d = getMethod("spec-kit-bos")!;
  expect(validateDescriptor({ ...d, itemUnits: "many" as never }).map((p) => p.code)).toContain("invalid-item-units");
  const sectioned = { ...d, sections: [{ rel: "changes", kind: "active" as const, leafMarker: "proposal.md", numbering: "none" as const }] };
  expect(validateDescriptor({ ...sectioned, itemUnits: "features" }).map((p) => p.code)).toContain("invalid-item-units");
  expect(validateDescriptor({ ...d, itemUnits: "one" }).map((p) => p.code)).not.toContain("invalid-item-units");
});

// --- Reading: the data decides (T002) ---------------------------------------

/** An app in the user's own marketplace, installed, with `files` under it. */
function app(id: string, files: Record<string, string>): void {
  const root = join(env.dir, "user-marketplaces", "own");
  if (!existsSync(root)) makeMarketplace(env.dir, "own");
  const item = join(root, "items", id);
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(item, rel, ".."), { recursive: true });
    writeFileSync(join(item, rel), body);
  }
  mkdirSync(join(env.dir, "system"), { recursive: true });
  symlinkSync(item, join(env.dir, "system", id));
}

const PROJECT_APP = {
  "specs/spec-store.json": JSON.stringify({ workflow: "spec-kit-bos" }),
  "specs/001-board/spec.md": "# Board\n\n**App Target**: marketplace-item\n",
  "specs/001-board/plan.md": "# Plan\n",
  "specs/002-scores/spec.md": "# Scores\n\n**App Target**: marketplace-item\n",
};

test("an app of features lists each feature as a unit, with its own phases", async () => {
  app("blocks", PROJECT_APP);
  const units = (await listSpecifications()).filter((s) => s.store === "item-blocks");
  expect(units.map((u) => u.path).sort()).toEqual(["item-blocks/001-board", "item-blocks/002-scores"]);
  const phase = (u: (typeof units)[number], id: string) => u.phases.find((p) => p.id === id)?.state;
  expect(phase(units.find((u) => u.id === "001-board")!, "plan")).toBe("done");
  expect(phase(units.find((u) => u.id === "002-scores")!, "plan")).toBe("pending");
  expect(units.every((u) => u.title !== "item-blocks"), "titled from their own spec").toBe(true);
});

test("its row in the tree holds its features, and a feature is found by its path", async () => {
  app("blocks", PROJECT_APP);
  const group = (await specTree()).find((g) => g.name === "item-blocks")!;
  const row = group.children![0];
  expect(row.children!.filter((c) => c.type === "feature").map((c) => c.path).sort()).toEqual(["item-blocks/001-board", "item-blocks/002-scores"]);
  const spec = await getSpecification("item-blocks/002-scores");
  expect(spec?.title).toBe("Scores");
});

test("a loose file at an app's root stays visible in its row, beside its features", async () => {
  app("blocks", { ...PROJECT_APP, "specs/notes.md": "notes\n" });
  const row = (await specTree()).find((g) => g.name === "item-blocks")!.children![0];
  expect(row.children!.filter((c) => c.type === "file").map((c) => c.path)).toContain("item-blocks/notes.md");
});

test("an app whose spec folder holds its spec directly is one spec — another method's, or an older fork's", async () => {
  app("lander", { "spec/spec.md": "# Lander\n", "spec/plan.md": "# Plan\n" });
  const units = (await listSpecifications()).filter((s) => s.store === "item-lander");
  expect(units.map((u) => u.path)).toEqual(["item-lander"]);
});

// --- Creation: one path (T003) ---------------------------------------------

const BRANCH = "bos/testfixture-speckit-apps";
const own = () => join(env.dir, "user-marketplaces", "own");

async function marketplace(): Promise<void> {
  makeMarketplace(env.dir, "own");
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: "own" });
}

test("a new app is created with its first feature, from Build Studio's New app", async () => {
  await marketplace();
  const out = await createProjectIn("own", "Falling Blocks", { branch: BRANCH });
  expect(out.path).toBe("item-falling-blocks/001-falling-blocks/spec.md");
  expect(readFileSync(join(own(), "items", "falling-blocks", "specs", "001-falling-blocks", "spec.md"), "utf8")).toBe("# Falling Blocks\n");
  expect(JSON.parse(readFileSync(join(own(), "items", "falling-blocks", "specs", "spec-store.json"), "utf8")), "found by its manifest, bound to nothing: it follows the default").toEqual({});
  expect(existsSync(join(own(), "items", "falling-blocks", "spec")), "no one-spec folder beside it").toBe(false);
  expect((await listSpecifications(BRANCH)).filter((s) => s.store === "item-falling-blocks").map((s) => s.path)).toEqual(["item-falling-blocks/001-falling-blocks"]);
});

test("the agent asks for an existing app's next feature with the same tool, numbered past every numbered folder", async () => {
  await marketplace();
  await createItemSpec({ name: "Falling Blocks", branch: BRANCH });
  // A feature being written by someone else: numbered, no spec yet. Not reused.
  mkdirSync(join(own(), "items", "falling-blocks", "specs", "002-wip"), { recursive: true });
  await saveConversationMessages("c-speckit-apps", "a", []);
  await setConversationActiveFeatureBranch("c-speckit-apps", BRANCH);
  const ctx: ToolContext = { signal: new AbortController().signal, conversationId: "c-speckit-apps", agentId: "t", onEvent: () => {}, elicit: async () => "", delegationDepth: 0, runId: "r" };
  const out = String(await itemSpecTools().app_spec_create.execute({ id: "falling-blocks", name: "High scores", specBody: "# High scores\n" }, ctx));
  expect(out).toBe("Created a feature of item \"falling-blocks\" at item-falling-blocks/003-high-scores/spec.md");
  expect(readFileSync(join(own(), "items", "falling-blocks", "specs", "003-high-scores", "spec.md"), "utf8")).toBe("# High scores\n");
});

test("an app that is one spec keeps the refusal: its spec is edited, not added to", async () => {
  await marketplace();
  app("lander", { "spec/spec.md": "# Lander\n" });
  await expect(createItemSpec({ id: "lander", name: "Thrust", branch: BRANCH })).rejects.toThrow(/already has a spec/);
});

test("an adopted one-spec folder becomes the first feature; an adopted project keeps its features", async () => {
  await marketplace();
  const one = await createItemSpec({ name: "Lunar", specFiles: { "spec.md": "# Lunar\n", "plan.md": "# Plan\n" }, branch: BRANCH });
  expect(one.path).toBe("item-lunar/001-lunar/spec.md");
  expect(readFileSync(join(own(), "items", "lunar", "specs", "001-lunar", "plan.md"), "utf8")).toBe("# Plan\n");
  const many = await createItemSpec({
    name: "Atlas",
    specFiles: { "spec-store.json": JSON.stringify({ workflow: "spec-kit-bos" }), "001-map/spec.md": "# Map\n", "002-pins/spec.md": "# Pins\n" },
    branch: BRANCH,
  });
  expect(many.path).toBe("item-atlas/001-map/spec.md");
  expect(existsSync(join(own(), "items", "atlas", "specs", "002-pins", "spec.md"))).toBe(true);
  expect(existsSync(join(own(), "items", "atlas", "specs", "001-atlas")), "not wrapped again").toBe(false);
});
