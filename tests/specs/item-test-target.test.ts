// BOS has no supported way to run an installed item's e2e — so an agent built
// one by hand, in the live checkout.
//
// `POST /api/specs/run-tests` refuses outright for an item store
// (run-tests/route.ts): "Store … has no test root. Its content lives inside the
// item, not in BOS's checkout, so BOS cannot run its tests". The refusal is
// correct as far as it goes — running them from BOS's cwd would execute BOS's
// own suite and report that as the item's result — but it leaves no path
// forward at all.
//
// What an agent does with no supported path and a `run_command` that can write
// anywhere: it writes `okf-item-pw.config.ts` into /app, points `testDir` at
// the item's e2e folder, and runs Playwright by hand. That untracked file then
// blocked a promote hours later. It is not even novel — `playwright.wfitem.config.ts`
// is TRACKED in the repo root doing the same thing for a different item, so the
// pattern has been improvised at least twice.
//
// AGENTS.md §3 already states the destination: "A marketplace item's e2e
// belongs in that item's own repo, under items/<id>/e2e/ with its own
// playwright.config.ts". Nothing created or ran one. This resolves where an
// item's tests live so the route can run them in place — config and spec both
// inside the item, nothing written to BOS's checkout, ever.
//
//   npm run test:unit -- tests/specs/item-test-target.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { resolveTestTarget } from "../../src/lib/specs/test-target";
import type { SpecStore } from "../../src/lib/specs/stores";

const TEMPLATE = "e2e/<unit-id>.spec.ts";

function itemStore(id = "okf-knowledge-base"): SpecStore {
  return {
    id: `item-${id}`,
    root: `/app/data/user-apps/items/${id}/spec`,
    repoRoot: "/app/data/user-apps",
    repoOffset: `items/${id}/spec`,
    label: id,
    owner: "item",
    writable: true,
    requiresPromote: false,
  } as unknown as SpecStore;
}

function repoStore(): SpecStore {
  return {
    id: "user-specs",
    root: "/specs/user-specs",
    repoRoot: "/specs/user-specs",
    repoOffset: "",
    label: "User Specs",
    owner: "user",
    writable: true,
    requiresPromote: true,
    testRoot: "repo",
  } as unknown as SpecStore;
}

test("a repo-rooted store still runs from BOS's checkout, unchanged", () => {
  const target = resolveTestTarget(repoStore(), "007-gitfs", TEMPLATE, repoStore().root);
  expect(target.kind).toBe("repo");
  if (target.kind !== "repo") throw new Error("unreachable");
  expect(target.specFileRel).toBe("e2e/007-gitfs.spec.ts");
});

test("an item store resolves to the item's OWN config and spec, in place", () => {
  const target = resolveTestTarget(itemStore(), undefined, TEMPLATE, itemStore().root);
  expect(target.kind).toBe("item");
  if (target.kind !== "item") throw new Error("unreachable");
  // Everything inside the item. Nothing in BOS's checkout — that is the whole
  // point, and the reason the hand-rolled config was a problem rather than a
  // shortcut.
  expect(target.itemDir).toBe("/app/data/user-apps/items/okf-knowledge-base");
  expect(target.configPath).toBe("/app/data/user-apps/items/okf-knowledge-base/playwright.config.ts");
  expect(target.specRel).toBe("e2e/okf-knowledge-base.spec.ts");
  for (const p of [target.itemDir, target.configPath, target.specRel]) {
    expect(p.startsWith("/app/") || !p.startsWith("/"), `${p} must not escape the item`).toBeTruthy();
  }
});

test("the item's unit id is its own id, not a feature folder name", () => {
  // An item's spec is flat (`item-<id>/spec.md`), so `featurePath` has no
  // trailing feature segment to take an id from — the previous rule
  // ("last path segment") yields nothing here. The real item's test file is
  // `e2e/okf-knowledge-base.spec.ts`, named for the item.
  const target = resolveTestTarget(itemStore("follow-the-money"), undefined, TEMPLATE, itemStore("follow-the-money").root);
  if (target.kind !== "item") throw new Error("unreachable");
  expect(target.specRel).toBe("e2e/follow-the-money.spec.ts");
});

test("a store that is neither is refused with a reason, not silently run", () => {
  const odd = { ...repoStore(), testRoot: undefined, owner: "marketplace" } as unknown as SpecStore;
  const target = resolveTestTarget(odd, "001-x", TEMPLATE, odd.root);
  expect(target.kind).toBe("unsupported");
  if (target.kind !== "unsupported") throw new Error("unreachable");
  expect(target.error).toContain("marketplace");
});

test("a repo store with no feature id is refused rather than guessed", () => {
  const target = resolveTestTarget(repoStore(), undefined, TEMPLATE, repoStore().root);
  expect(target.kind).toBe("unsupported");
});

// A registered PROJECT (053) is the fourth implementation shape, and the only
// one BOS does not host: no preview, no port, no build — "a claim that a project
// works must come from the project's own commands, run by the agent".
//
// It fell into the generic refusal, which says BOS "has no way to locate its
// tests". That is both wrong and unhelpful: BOS knows exactly where they are
// (the repository it has a worktree of), and the reason it will not run them is
// a design decision, not a lookup failure. An agent told "cannot locate" goes
// looking for a path to supply. One told "run them yourself with run_command"
// does the thing that works.
test("a registered project is refused as a PROJECT, not as a store BOS cannot find", () => {
  const project = {
    ...repoStore(),
    id: "fpsoffice",
    kind: "arbitrary",
    testRoot: undefined,
    owner: "user",
  } as unknown as SpecStore;

  const target = resolveTestTarget(project, "001-x", TEMPLATE, project.root);
  expect(target.kind).toBe("unsupported");
  if (target.kind !== "unsupported") throw new Error("unreachable");
  expect(target.error, "name it for what it is").toMatch(/project/i);
  expect(target.error, "and say who runs the tests instead").toMatch(/run_command|its own/i);
  expect(target.error, "'BOS cannot find them' is not true and sends the agent hunting").not.toMatch(/no way to locate/i);
});
