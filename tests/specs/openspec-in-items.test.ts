// A method whose specs live in their own folder, in a marketplace item (087).
//
//   npm run test:unit -- tests/specs/openspec-in-items.test.ts
//
// REPRODUCTION (Alex, 2026-11-25): "I tried creating a marketplace item and
// assigning OpenSpec, but I get an error saying that it can only be bound to
// registered repositories." 083 refused it on purpose: BOS kept every item's
// specs in `items/<id>/spec/` — hard-coded in the scanner, the facet rule, the
// branch resolution and item creation — where OpenSpec's CLI, which walks up to
// the nearest `openspec/`, cannot find them. And an item was ONE spec, while
// OpenSpec's work is many units (each change, each capability).
//
// Now: an item's spec folder is the one holding its `spec-store.json` (else
// `spec/`); a method names the folder new items get (`itemStoreRoot`); and an
// item under a method whose sections are all named lists its units in them, as
// a registered repository does — on the branch the item is on.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { NextRequest } from "next/server";
import { useTestDataDir } from "../services/_test-env";
import { writeMethodPack, installPack } from "../../e2e/_fixtures/method-pack";
import { installMethodPack } from "../../src/lib/specs/method/install";
import { __resetMethodsForTest, getMethod } from "../../src/lib/specs/method/registry";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { setBranchScope } from "../../src/lib/specs/branch-scope";
import { createProjectIn } from "../../src/lib/specs/lifecycle";
import { createItemSpec } from "../../src/lib/specs/create";
import { listSpecifications, methodForStore, specTree } from "../../src/lib/specs/pipeline";
import { listStores } from "../../src/lib/specs/stores";
import { setMethodBinding } from "../../src/lib/specs/method/binding";
import { validateDescriptor } from "../../src/lib/specs/method/validate";
import { readItemFacets } from "../../src/system/items/installed";
import { makeMarketplace } from "../fixtures/user-marketplaces.mjs";
import { registerClone } from "../fixtures/registered-marketplace";
import { adoptSpec } from "../../src/lib/marketplace/client";
import { itemSpecTools } from "../../src/lib/assistant/tools/server/specs";
import { saveConversationMessages, setConversationActiveFeatureBranch } from "../../src/lib/assistant/conversation-store";
import type { ToolContext } from "../../src/lib/assistant/tools";
import { __resetBeginMemoForTest } from "../../src/lib/devharness/supervisor";
import { GET as listWorkflowsRoute } from "../../src/app/api/workflows/route";
import { canBindTo } from "../../src/lib/specs/method/types";
import { featureIdOf } from "../../src/apps/build-studio/tree-helpers";
import type { SpecTreeNode } from "../../src/lib/specs/types";

const BRANCH = "bos/testfixture-openspec-items";
const MARKETPLACE = "own";
let env: ReturnType<typeof useTestDataDir>;
let marketplace: string;

test.beforeEach(async () => {
  env = useTestDataDir("openspec-in-items");
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
  marketplace = makeMarketplace(env.dir, MARKETPLACE);
  await setBranchScope(BRANCH, { kind: "marketplace-item", marketplaceId: MARKETPLACE });
});
test.afterEach(async () => {
  __resetPackAgentRootsForTest();
  await env.cleanup();
});

const git = (cwd: string, args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

/** An OpenSpec-shaped method: its specs in `openspec/`, units in `changes/`,
 *  a runtime marked by `config.yaml`, bindable to repositories and items. */
async function install(): Promise<void> {
  const pack = writeMethodPack(env.dir, { packId: "fx", storeRoot: "openspec", projectRuntime: true });
  const file = join(pack.itemPath, "method", "method.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  d.sections = [{ rel: "changes", kind: "active", leafMarker: "spec.md", numbering: "none" }];
  d.itemStoreRoot = "openspec";
  d.storeKinds = ["arbitrary", "item"];
  d.projectRuntime = { dir: "openspec", from: "runtime", preserve: ["config.yaml"], marker: "config.yaml" };
  d.stateLabels = { ...d.stateLabels, pending: "Available" };
  writeFileSync(file, JSON.stringify(d, null, 2));
  writeFileSync(join(pack.itemPath, "method", "runtime", "config.yaml"), "schema: spec-driven\n");
  installPack(env.dir, "fx");
  await installMethodPack({ itemId: "fx", itemPath: pack.itemPath, facets: { plugin: false }, origin: "local" });
}

const flatten = (nodes: SpecTreeNode[]): SpecTreeNode[] => nodes.flatMap((n) => [n, ...flatten(n.children ?? [])]);

test("an app created under the method gets the method's folder, its binding and its runtime — no spec/", async () => {
  await install();
  const out = await createProjectIn(MARKETPLACE, "Shop App", { branch: BRANCH, workflow: "fx" });
  const item = join(marketplace, "items", out.id);
  expect(existsSync(join(item, "spec")), "no spec/ folder").toBe(false);
  expect(JSON.parse(readFileSync(join(item, "openspec", "spec-store.json"), "utf8")).workflow).toMatch(/fx/);
  expect(readFileSync(join(item, "openspec", "config.yaml"), "utf8"), "the runtime, installed on create").toBe("schema: spec-driven\n");
  const store = (await listStores()).find((s) => s.id === `item-${out.id}`)!;
  expect(store.root).toBe(join(item, "openspec"));
  expect(store.repoOffset).toBe(join("items", out.id, "openspec"));
  expect((await methodForStore(`item-${out.id}`)).id).toBe("fx");
  expect((await readItemFacets(item)).spec, "its specs are a facet").toBe(true);
});

test("its units are found in the method's sections, with their phases, and drawn in the tree", async () => {
  await install();
  const out = await createProjectIn(MARKETPLACE, "Shop App", { branch: BRANCH, workflow: "fx" });
  const change = join(marketplace, "items", out.id, "openspec", "changes", "add-search");
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, "spec.md"), "# Add search\n");
  git(marketplace, ["add", "-A"]);
  git(marketplace, ["commit", "-qm", "a change"]);

  const specs = (await listSpecifications()).filter((s) => s.store === `item-${out.id}`);
  expect(specs.map((s) => s.path), "the change is a unit; the item itself is not one empty spec").toEqual([`item-${out.id}/changes/add-search`]);
  expect(specs[0].title).toBe("Add search");
  expect(specs[0].phases.find((p) => p.id === "specify")?.state).toBe("done");

  const group = (await specTree()).find((g) => g.path === `item-${out.id}`)!;
  const nodes = flatten(group.children ?? []);
  expect(nodes.find((n) => n.path === `item-${out.id}/changes`)?.type).toBe("dir");
  expect(nodes.find((n) => n.path === `item-${out.id}/changes/add-search`)?.type).toBe("feature");
});

test("an app under the default method keeps its own folder, not this method's: spec-kit · BOS's specs/, a project (092)", async () => {
  await install();
  const out = await createItemSpec({ name: "Plain", specBody: "# Plain\n", branch: BRANCH });
  expect(existsSync(join(marketplace, "items", out.id, "specs", `001-${out.id}`, "spec.md"))).toBe(true);
  expect(existsSync(join(marketplace, "items", out.id, "openspec"))).toBe(false);
  expect((await listSpecifications()).filter((s) => s.store === `item-${out.id}`).map((s) => s.path)).toEqual([`item-${out.id}/001-${out.id}`]);
});

test("a single spec body has no place under a method whose work is in sections, and nothing is written", async () => {
  await install();
  await expect(createItemSpec({ name: "Bodied", specBody: "# Bodied\n", workflow: "fx", branch: BRANCH })).rejects.toThrow(/sections/);
  expect(existsSync(join(marketplace, "items", "bodied"))).toBe(false);
});

test("an app whose specs are in spec/ is not rebound in place to a method that keeps them elsewhere", async () => {
  await install();
  const out = await createItemSpec({ name: "Plain", specBody: "# Plain\n", branch: BRANCH });
  await expect(setMethodBinding({ storeId: `item-${out.id}`, methodId: "fx", branch: BRANCH, force: true })).rejects.toThrow(/openspec\/.*specs\//s);
});

test("a method's item folder is one plain folder name, and never a facet's", async () => {
  await install();
  const d = getMethod("fx")!;
  for (const bad of ["app", "plugin", "../x", "a/b", "", "."]) {
    expect(validateDescriptor({ ...d, itemStoreRoot: bad }).map((p) => p.code), bad).toContain("invalid-item-store-root");
  }
  expect(validateDescriptor({ ...d, itemStoreRoot: "openspec" })).toEqual([]);
});

test("adopting an item whose specs are in its method's folder keeps that folder and that method", async () => {
  await install();
  // A registered marketplace's item, laid out as an OpenSpec app is.
  const root = join(env.dir, "marketplace", "testfixture-market");
  const source = join(root, "items", "tracker", "openspec");
  mkdirSync(join(source, "changes", "add-export"), { recursive: true });
  writeFileSync(join(source, "spec-store.json"), JSON.stringify({ workflow: "fx" }));
  writeFileSync(join(source, "changes", "add-export", "spec.md"), "# Add export\n");
  writeFileSync(
    join(root, "marketplace.json"),
    JSON.stringify({ id: "testfixture-market", name: "Fixture Market", version: "0.1.0", items: [{ id: "tracker", name: "Tracker", spec: { path: "items/tracker/openspec", version: "0.0.0" } }] }),
  );
  registerClone(env.dir, "testfixture-market");
  const { id } = await adoptSpec("testfixture-market", "tracker", { branch: BRANCH });
  const item = join(marketplace, "items", id);
  expect(existsSync(join(item, "spec")), "not poured into spec/").toBe(false);
  expect(readFileSync(join(item, "openspec", "changes", "add-export", "spec.md"), "utf8")).toBe("# Add export\n");
  expect((await methodForStore(`item-${id}`)).id).toBe("fx");
});

test("the assistant creates an app under the method the same way: no spec body, the method's folder", async () => {
  await install();
  await saveConversationMessages("c-openspec-app", "a", []);
  await setConversationActiveFeatureBranch("c-openspec-app", BRANCH);
  const ctx: ToolContext = {
    signal: new AbortController().signal,
    conversationId: "c-openspec-app",
    agentId: "test-agent",
    onEvent: () => {},
    elicit: async () => "",
    delegationDepth: 0,
    runId: "r",
  };
  const out = String(await itemSpecTools().app_spec_create.execute({ name: "Tracker", workflow: "fx" }, ctx));
  expect(out).toMatch(/Created item "tracker"/);
  expect(existsSync(join(marketplace, "items", "tracker", "openspec", "spec-store.json"))).toBe(true);
  expect(existsSync(join(marketplace, "items", "tracker", "spec"))).toBe(false);
});

test("on the branch an app was created on, its units are found there — where its files are", async () => {
  await install();
  // The Supervisor's preview data clone: the same marketplace, on the branch,
  // holding an OpenSpec-shaped app that base has never seen.
  const cloneRoot = join(env.dir, "preview-data");
  const clone = join(cloneRoot, "user-marketplaces", MARKETPLACE);
  mkdirSync(join(cloneRoot, "user-marketplaces"), { recursive: true });
  execFileSync("git", ["clone", "-q", marketplace, clone]);
  git(clone, ["checkout", "-q", "-b", BRANCH]);
  const folder = join(clone, "items", "tracker", "openspec");
  mkdirSync(join(folder, "changes", "add-export"), { recursive: true });
  writeFileSync(join(folder, "spec-store.json"), JSON.stringify({ workflow: "fx" }));
  writeFileSync(join(folder, "changes", "add-export", "spec.md"), "# Add export\n");
  git(clone, ["add", "-A"]);
  git(clone, ["commit", "-qm", "new app"]);
  const worktree = join(env.dir, "preview-worktree");
  mkdirSync(join(worktree, "specs"), { recursive: true });

  const prevUrl = process.env.BOS_SUPERVISOR_URL;
  const realFetch = global.fetch;
  process.env.BOS_SUPERVISOR_URL = "http://fake-supervisor.invalid";
  __resetBeginMemoForTest();
  global.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("/__supervisor/begin")) {
      return new Response(JSON.stringify({ ok: true, branch: BRANCH, worktree, dataDir: cloneRoot }), { status: 200 });
    }
    throw new Error(`unexpected fetch in test: ${String(input)}`);
  }) as typeof fetch;
  try {
    const unit = (await listSpecifications(BRANCH)).find((s) => s.path === "item-tracker/changes/add-export");
    expect(unit?.title).toBe("Add export");
    expect(unit?.phases.find((p) => p.id === "specify")?.state).toBe("done");
    const group = (await specTree(BRANCH)).find((g) => g.path === "item-tracker")!;
    expect(flatten(group.children ?? []).find((n) => n.path === "item-tracker/changes/add-export")?.type).toBe("feature");
    expect((await specTree()).some((g) => g.path === "item-tracker"), "off the branch it does not exist").toBe(false);
  } finally {
    if (prevUrl === undefined) delete process.env.BOS_SUPERVISOR_URL;
    else process.env.BOS_SUPERVISOR_URL = prevUrl;
    global.fetch = realFetch;
    __resetBeginMemoForTest();
  }
});

test("the New app dialog's list says where each method can be bound", async () => {
  // The dialog offered every method — 083 filtered the method picker, not this
  // list — so OpenSpec was offered for an app and then refused. It filters the
  // rows /api/workflows hands it, by the rule the binding gate refuses by.
  await install();
  const { workflows } = (await (await listWorkflowsRoute(new NextRequest("http://bos.test/api/workflows"))).json()) as {
    workflows: { id: string; storeKinds?: ("arbitrary" | "item")[] }[];
  };
  const fx = workflows.find((w) => w.id === "fx")!;
  expect(fx.storeKinds).toEqual(["arbitrary", "item"]);
  expect(canBindTo(fx, "item")).toBe(true);
  expect(canBindTo({ storeKinds: ["arbitrary"] }, "item")).toBe(false);
});

test("a file opened in an app whose units are in sections belongs to its unit, not to the app (the phase strip)", async () => {
  // Found 2026-11-27: Build Studio showed no phases for an OpenSpec app's
  // change. featureIdOf took every file in an item store as the item's ONE
  // spec (`if (group?.owner === "item") return storeId`) — true until 087 —
  // so the open file resolved to `item-<id>`, which has no specification, and
  // the strip had nothing to draw.
  await install();
  const out = await createProjectIn(MARKETPLACE, "Shop App", { branch: BRANCH, workflow: "fx" });
  const change = join(marketplace, "items", out.id, "openspec", "changes", "add-search");
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, "spec.md"), "# Add search\n");
  git(marketplace, ["add", "-A"]);
  git(marketplace, ["commit", "-qm", "a change"]);
  const plain = await createItemSpec({ name: "Plain", specBody: "# Plain\n", branch: BRANCH });
  // An app that is one spec (another method's, or a fork made before 092).
  mkdirSync(join(marketplace, "items", "lander", "spec"), { recursive: true });
  writeFileSync(join(marketplace, "items", "lander", "spec", "spec.md"), "# Lander\n");

  const tree = await specTree();
  const specs = new Set((await listSpecifications()).map((s) => s.path));
  const unit = featureIdOf(`item-${out.id}/changes/add-search/spec.md`, tree);
  expect(unit).toBe(`item-${out.id}/changes/add-search`);
  expect(specs.has(unit), "the strip finds a specification for it").toBe(true);
  // An app of features (092): a file belongs to its feature.
  const feature = `item-${plain.id}/001-${plain.id}`;
  expect(featureIdOf(`${feature}/spec.md`, tree)).toBe(feature);
  expect(specs.has(feature)).toBe(true);
  // A one-spec app is unchanged: any file in it belongs to the app's spec.
  expect(featureIdOf("item-lander/spec.md", tree)).toBe("item-lander");
  expect(specs.has("item-lander")).toBe(true);
});

test("each unit carries its own method's state names, not the default method's", async () => {
  // Found 2026-11-27: the phase strip named states with ONE method's labels —
  // user-specs' (spec-kit) — whatever method the open unit was under, so an
  // OpenSpec change read "Pending" where OpenSpec says "Available".
  await install(); // fx names `pending` "Available" (below)
  const out = await createProjectIn(MARKETPLACE, "Shop App", { branch: BRANCH, workflow: "fx" });
  const change = join(marketplace, "items", out.id, "openspec", "changes", "add-search");
  mkdirSync(change, { recursive: true });
  writeFileSync(join(change, "spec.md"), "# Add search\n");
  git(marketplace, ["add", "-A"]);
  git(marketplace, ["commit", "-qm", "a change"]);
  const plain = await createItemSpec({ name: "Plain", specBody: "# Plain\n", branch: BRANCH });
  const specs = await listSpecifications();
  const unit = specs.find((s) => s.path === `item-${out.id}/changes/add-search`)!;
  expect(unit.stateLabels?.pending).toBe("Available");
  expect(specs.find((s) => s.path === `item-${plain.id}/001-${plain.id}`)!.stateLabels?.pending, "spec-kit's own").toBe("Pending");
});
