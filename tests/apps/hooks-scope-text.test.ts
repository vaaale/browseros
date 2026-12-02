// What Settings → Hooks says about where a hook set applies (spec 057 FR-006,
// FR-010; design §3.11 screens 1–2, scope-text.ts).
//
//   npm run test:unit -- tests/apps/hooks-scope-text.test.ts
//
// One pure function turns a set's resolved scope into the list row's scope line,
// the detail's "Applies to" chips and its note — so the row and the detail can
// never describe the same set two ways.

import { test, expect } from "@playwright/test";
import { scopeText } from "../../src/components/apps/settings/hooks/scope-text";
import type { PluginStatus } from "../../src/lib/plugins/types";

function status(p: Partial<PluginStatus>): PluginStatus {
  return {
    id: "x",
    manifest: { id: "x", name: "X", version: "1.0.0", type: "server-plugin", provides: [] },
    active: true,
    config: {},
    source: { kind: "builtin" },
    hookPoints: ["afterRun"],
    scope: { owners: ["bos"], runKinds: ["chat"] },
    ownerNames: {},
    ...p,
  };
}

test("an item's set for its own conversations, in chat and named delegations", () => {
  const t = scopeText(
    status({
      source: { kind: "item", itemId: "role-play", itemName: "Role Play" },
      scope: { owners: [{ item: "role-play" }], runKinds: ["chat", "named-delegation"] },
      ownerNames: { "role-play": "Role Play" },
    }),
  );
  expect(t.line).toBe("Role Play's own · Chat, Named");
  expect(t.conversations).toEqual(["Role Play's own"]);
  expect(t.runs).toEqual(["Chat", "Named delegation"]);
  expect(t.note).toBe(
    "Declared by the item. Never runs in BOS's own conversations, in another item's, in ephemeral or surface delegations, or in headless runs. Switch the set on or off with its badge in the list.",
  );
});

test("a built-in gives its own reason", () => {
  const t = scopeText(status({ hookPoints: ["afterToolCall", "onError"], scope: { owners: ["bos"], runKinds: ["chat"], reason: "Never in headless runs." } }));
  expect(t.line).toBe("BOS · Chat");
  expect(t.conversations).toEqual(["BOS's own"]);
  expect(t.runs).toEqual(["Chat"]);
  expect(t.note).toBe("Never in headless runs.");
});

test("a built-in without a reason says what it never reaches", () => {
  expect(scopeText(status({ scope: { owners: ["bos"], runKinds: ["chat", "headless"] } })).note).toBe(
    "Built into BOS. Never runs in an item's conversations, or in named, ephemeral or surface delegations.",
  );
});

test("any conversation, every run kind: nothing is excluded", () => {
  const t = scopeText(
    status({
      source: { kind: "item", itemId: "kb", itemName: "Knowledge Base" },
      scope: { owners: "any", runKinds: ["chat", "named-delegation", "ephemeral-delegation", "surface-delegation", "headless"] },
    }),
  );
  expect(t.line).toBe("Any conversation · Chat, Named, Ephemeral, Surface, Headless");
  expect(t.conversations).toEqual(["Any"]);
  expect(t.note).toBe("Declared by the item. Runs in every conversation and every kind of run. Switch the set on or off with its badge in the list.");
});

test("BOS's and an item's conversations both, by the names the page was given", () => {
  const t = scopeText(
    status({
      source: { kind: "item", itemId: "role-play", itemName: "Role Play" },
      scope: { owners: ["bos", { item: "role-play" }], runKinds: ["chat"] },
      ownerNames: { "role-play": "Role Play" },
    }),
  );
  expect(t.line).toBe("BOS, Role Play's own · Chat");
  expect(t.conversations).toEqual(["BOS's own", "Role Play's own"]);
});

test("a set with no run hooks is settings and background work only", () => {
  const t = scopeText(status({ hookPoints: [] }));
  expect(t.line).toBe("No run hooks · settings and background work only");
  expect(t.conversations).toEqual([]);
  expect(t.runs).toEqual([]);
  expect(t.note).toBe("It has no run hooks: switching it on or off starts or stops its settings and background work.");
});

// ── 067 §4.3: a declared prepareTurn budget, in words ───────────────────────
// Settings → Hooks shows why a run may prepare for minutes: the set's
// Prepares chip reads "prepareTurn · up to 5 min".

test("a budget reads as the longest a preparation may take", async () => {
  const { budgetText } = await import("../../src/components/apps/settings/hooks/scope-text");
  expect(budgetText(300_000)).toBe("up to 5 min");
  expect(budgetText(45_000)).toBe("up to 45 s");
  expect(budgetText(600_000)).toBe("up to 10 min");
  expect(budgetText(90_000)).toBe("up to 1 min 30 s");
  expect(budgetText(1_500)).toBe("up to 1.5 s");
});
