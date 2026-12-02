// App Target, read from a unit and checked against where the work lands (089 FR-006).
//
//   npm run test:unit -- tests/specs/app-target.test.ts
//
// A unit's requirements say which kind of thing it builds — `**App Target**:
// bos-core | builtin-app | marketplace-item | project`. Nothing checked it, so
// an app's spec written into user-specs, or a BOS change specified on a branch
// made for an app, was found only when the wrong repository had been changed.
// One pure function compares it with the unit's home and its branch's scope;
// Build Studio shows the answer, and reconciliation will reuse it.

import { test, expect } from "@playwright/test";
import { appTargetMismatch, appTargetOf } from "../../src/lib/specs/app-target";

test("the App Target line is read; none, n/a and an unfilled template line are no target", () => {
  expect(appTargetOf("# X\n\n**App Target**: builtin-app\n")).toBe("builtin-app");
  expect(appTargetOf("**App Target**: bos-core (+ the `openspec` item)")).toBe("bos-core");
  expect(appTargetOf("**app target**:   Marketplace-Item")).toBe("marketplace-item");
  expect(appTargetOf("**App Target**: n/a")).toBeUndefined();
  expect(appTargetOf("**App Target**: [bos-core | builtin-app | marketplace-item | n/a — …]")).toBeUndefined();
  expect(appTargetOf("# no line here")).toBeUndefined();
  expect(appTargetOf("**App Target**: something-else")).toBeUndefined();
});

const bos = { kind: "bos" as const, store: "user-specs" };
const app = { kind: "item" as const, itemId: "movie-studio" };

test("an app's spec in BOS's own store disagrees; BOS targets there agree", () => {
  const m = appTargetMismatch("marketplace-item", { home: bos });
  expect(m?.short).toMatch(/marketplace-item/);
  expect(m?.why).toMatch(/user-specs/);
  expect(appTargetMismatch("bos-core", { home: bos })).toBeUndefined();
  expect(appTargetMismatch("builtin-app", { home: bos })).toBeUndefined();
  expect(appTargetMismatch("project", { home: bos })?.why).toMatch(/repositor/);
});

test("a BOS target in an app's own spec store disagrees", () => {
  const m = appTargetMismatch("bos-core", { home: app });
  expect(m?.why).toMatch(/movie-studio/);
  expect(appTargetMismatch("marketplace-item", { home: app })).toBeUndefined();
});

test("a repository's or another store's units are not checked: App Target is a BOS-flavor field", () => {
  expect(appTargetMismatch("marketplace-item", { home: { kind: "other" } })).toBeUndefined();
});

test("the branch: a BOS-core branch expects a BOS target, an app's branch expects that app", () => {
  const core = { name: "bos/testfixture-search", scope: { kind: "bos-core" as const } };
  const forApp = { name: "bos/testfixture-movie-search", scope: { kind: "marketplace-item" as const, itemId: "movie-studio" } };
  const forOtherApp = { name: "bos/testfixture-notes-sync", scope: { kind: "marketplace-item" as const, itemId: "notes" } };

  expect(appTargetMismatch("bos-core", { home: bos, branch: core })).toBeUndefined();
  const appOnCore = appTargetMismatch("marketplace-item", { home: app, branch: core });
  expect(appOnCore?.why).toMatch(/bos\/testfixture-search/);

  expect(appTargetMismatch("marketplace-item", { home: app, branch: forApp })).toBeUndefined();
  const coreOnApp = appTargetMismatch("bos-core", { home: bos, branch: forApp });
  expect(coreOnApp?.why).toMatch(/bos\/testfixture-movie-search/);
  expect(coreOnApp?.why).toMatch(/movie-studio/);

  const otherApp = appTargetMismatch("marketplace-item", { home: app, branch: forOtherApp });
  expect(otherApp?.why).toMatch(/notes/);
  expect(otherApp?.why).toMatch(/movie-studio/);
  // An app branch that records no item cannot say which app: not a mismatch.
  expect(appTargetMismatch("marketplace-item", { home: app, branch: { name: "bos/testfixture-x", scope: { kind: "marketplace-item" } } })).toBeUndefined();
  // A registered repository's branch says nothing about BOS's units.
  expect(appTargetMismatch("bos-core", { home: bos, branch: { name: "prj/testfixture-x", scope: { kind: "repository" } } })).toBeUndefined();
});

test("the home is reported before the branch: one disagreement at a time", () => {
  const m = appTargetMismatch("marketplace-item", { home: bos, branch: { name: "bos/testfixture-search", scope: { kind: "bos-core" } } });
  expect(m?.why).toMatch(/user-specs/);
  expect(m?.why).not.toMatch(/bos\/testfixture-search/);
});
