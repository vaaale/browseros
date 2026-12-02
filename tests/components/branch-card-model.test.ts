// The branch card's marketplace decisions (071, FR-031; mockup screen 1) —
// `src/components/agent/v2/branch-card-model.ts`, the framework-free half of
// FeatureBranchCard (the unit suite cannot load a component that imports
// lucide-react; the DOM is proven in e2e/elicitation-cards.spec.ts).
//
//   npm run test:unit -- tests/components/branch-card-model.test.ts
//
// What is pinned: when the user is asked, what the card says will be branched,
// and when "Create & continue" can be pressed — for the six states the mockup
// draws (A–F).
import { test, expect } from "@playwright/test";
import { branchCardModel } from "../../src/components/agent/v2/branch-card-model";

const two = { marketplaces: [{ id: "alex-apps", label: "Alex's apps", itemCount: 9 }, { id: "team-apps", label: "Team apps", itemCount: 5 }] };
const base = { scope: "marketplace-item", scopeId: "recipe-box", named: "", picked: "" };

test("A — a new app, several marketplaces, none named: asked, nothing pre-selected, cannot continue until picked", () => {
  const m = branchCardModel({ ...base, ctx: two });
  expect(m).toMatchObject({ state: "ready", asking: true, canCreate: false });
  expect(m.willBranch).toBe(`BrowserOS's source and the marketplace you choose (for "recipe-box")`);
  expect(branchCardModel({ ...base, ctx: two, picked: "team-apps" })).toMatchObject({ canCreate: true, marketplaceId: "team-apps" });
});

test("B — the user named one: pre-selection is the card's job (picked), and the destination follows it", () => {
  const m = branchCardModel({ ...base, ctx: two, named: "team-apps", picked: "team-apps" });
  expect(m.willBranch).toBe(`BrowserOS's source and Team apps (for "recipe-box")`);
  expect(m.marketplaceId).toBe("team-apps");
});

test("C — exactly one: no question, the destination stated, and nothing sent (the server picks the only one)", () => {
  const m = branchCardModel({ ...base, ctx: { marketplaces: [two.marketplaces[0]] } });
  expect(m).toMatchObject({ state: "ready", asking: false, canCreate: true });
  expect(m.marketplaceId).toBeUndefined();
  expect(m.willBranch).toBe(`BrowserOS's source and Alex's apps (for "recipe-box")`);
});

test("D — none: the no-marketplace state, which cannot continue", () => {
  expect(branchCardModel({ ...base, ctx: { marketplaces: [] } })).toMatchObject({ state: "no-marketplace", canCreate: false });
});

test("E — an existing app: where it lives is stated, never asked", () => {
  const m = branchCardModel({ ...base, scopeId: "notes", ctx: { ...two, home: { id: "team-apps", label: "Team apps" } } });
  expect(m).toMatchObject({ asking: false, canCreate: true });
  expect(m.marketplaceId).toBeUndefined();
  expect(m.willBranch).toBe(`BrowserOS's source and Team apps, where "notes" lives`);
});

test("while the marketplaces load, an item card cannot continue; other scopes never wait", () => {
  expect(branchCardModel({ ...base, ctx: null })).toMatchObject({ state: "loading", canCreate: false });
  expect(branchCardModel({ ...base, scope: "bos-core", ctx: null })).toMatchObject({ state: "ready", canCreate: true });
  expect(branchCardModel({ ...base, scope: "bos-core", ctx: null }).willBranch).toBe("BrowserOS's source and user-specs");
});
