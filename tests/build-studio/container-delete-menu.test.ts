// 052 — which tree rows get a Delete…, and when it is pre-disabled (D2, ADR-4).
//
// REPRODUCTION: `renderNode` gated the container menu on ONE node type —
//
//     onContextMenu={node.type === "project" ? (e) => openProjectMenu(e, node) : undefined}
//
// so a plain `dir` and a `feature` folder had no right-click menu at all and
// "right-click a folder → Delete" was unreachable (spec.md US2). The decision
// is pure — it reads the tree and the active branch, nothing else — so it lives
// in tree-helpers.ts and is tested here rather than through the DOM. Written
// BEFORE the index.tsx change that consumes it (TDD).
//   npm run test:unit -- tests/build-studio/container-delete-menu.test.ts
import { test, expect } from "@playwright/test";
import type { SpecTreeNode } from "../../src/lib/specs/types";
import { containerMenuKind, offBranchHint } from "../../src/apps/build-studio/tree-helpers";

const BRANCH = "bos/testfixture-container-menu";

/** user-specs on the active branch: a Project, a plain folder under it, a
 *  feature leaf, and a file — the shape specTree() produces. */
const USER_SPECS: SpecTreeNode = {
  type: "group",
  name: "user-specs",
  path: "user-specs",
  owner: "user",
  writable: true,
  projectUnit: "folders",
  liveBranch: BRANCH,
  children: [
    {
      type: "project",
      name: "build-studio",
      path: "user-specs/build-studio",
      children: [
        { type: "dir", name: "old-drafts", path: "user-specs/build-studio/old-drafts", children: [] },
        {
          type: "feature",
          name: "052-spec-tree-delete",
          path: "user-specs/build-studio/052-spec-tree-delete",
          children: [{ type: "file", name: "spec.md", path: "user-specs/build-studio/052-spec-tree-delete/spec.md" }],
        },
      ],
    },
  ],
};

/** bos-system-specs: BOS's own specs, never writable. */
const SYSTEM: SpecTreeNode = {
  type: "group",
  name: "bos-system-specs",
  path: "bos-system-specs",
  owner: "system",
  writable: false,
  projectUnit: "folders",
  children: [{ type: "dir", name: "core-platform", path: "bos-system-specs/core-platform", children: [] }],
};

/** An item store: its group is flattened away in the sidebar and its synthetic
 *  `feature` row IS the app — path === store id. */
const ITEM: SpecTreeNode = {
  type: "group",
  name: "item-follow-the-money",
  path: "item-follow-the-money",
  owner: "item",
  writable: true,
  projectUnit: "items",
  liveBranch: BRANCH,
  children: [
    {
      type: "feature",
      name: "Follow the Money",
      path: "item-follow-the-money",
      owner: "item",
      writable: true,
      children: [{ type: "dir", name: "research", path: "item-follow-the-money/research", children: [] }],
    },
  ],
};

const TREE = [USER_SPECS, SYSTEM, ITEM];

function nodeAt(path: string): SpecTreeNode {
  const walk = (nodes: SpecTreeNode[]): SpecTreeNode | undefined => {
    for (const n of nodes) {
      if (n.path === path && n.type !== "group") return n;
      const hit = n.children && walk(n.children);
      if (hit) return hit;
    }
    return undefined;
  };
  const found = walk(TREE);
  if (!found) throw new Error(`fixture has no node at ${path}`);
  return found;
}

test("FR-004 — every writable container gets a menu, not only a Project row", () => {
  expect(containerMenuKind(TREE, nodeAt("user-specs/build-studio"))).toBe("project");
  expect(containerMenuKind(TREE, nodeAt("user-specs/build-studio/old-drafts")), "a plain dir — the reported gap").toBe("folder");
  expect(containerMenuKind(TREE, nodeAt("user-specs/build-studio/052-spec-tree-delete")), "a feature folder").toBe("folder");
  expect(containerMenuKind(TREE, nodeAt("item-follow-the-money/research")), "a folder inside an item's spec").toBe("folder");
});

test("FR-009 — no menu for a file, a read-only store, or a marketplace item row", () => {
  expect(
    containerMenuKind(TREE, nodeAt("user-specs/build-studio/052-spec-tree-delete/spec.md")),
    "files have their own menu (openFileMenu)",
  ).toBe(null);
  expect(containerMenuKind(TREE, nodeAt("bos-system-specs/core-platform")), "read-only store").toBe(null);
  expect(
    containerMenuKind(TREE, nodeAt("item-follow-the-money")),
    "the item's own row: deleting it is an uninstall, not a folder delete",
  ).toBe(null);
  expect(containerMenuKind(TREE, USER_SPECS), "a store header has its own menu").toBe(null);
  expect(containerMenuKind(TREE, { type: "dir", name: "x", path: "no-such-store/x" }), "a node whose store is not in the tree").toBe(null);
});

test("ADR-4 — Delete is pre-disabled when the active branch does not cover the store", () => {
  // The refusal is already knowable from the tree (`group.liveBranch`), so
  // sending a request we know will be refused is what trapped the user in the
  // first place.
  const off: SpecTreeNode = { ...USER_SPECS, liveBranch: undefined };
  const hint = offBranchHint(off, BRANCH);
  expect(hint, "disabled, with the reason").toContain(BRANCH);
  expect(hint).toContain("user-specs");

  expect(offBranchHint(USER_SPECS, BRANCH), "on the branch — enabled").toBe("");
  expect(
    offBranchHint(off, ""),
    "no branch at ALL is the branch-elicitation flow's job (FR-010), not a disabled action",
  ).toBe("");
});
