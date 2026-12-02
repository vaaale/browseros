// Pure tree-walking helpers for the Build Studio spec tree (037-project-layer,
// Phase 4). Framework-free and independently unit-testable — no React, no
// fetch. Replaces the old featureIdOf/findBranchInTree, both of which assumed
// a fixed depth (store -> feature -> file); the tree is now recursive
// (store -> project -> arbitrary plain folders -> feature -> file), except
// for an item-owned group, which keeps its old flat, depth-agnostic shape
// (item-stores.ts has no Projects at all).
import type { SpecTreeNode } from "@/lib/specs/types";

export interface TreeMatch {
  node: SpecTreeNode;
  /** From the top-level group down to (not including) `node` itself. */
  ancestors: SpecTreeNode[];
}

function walk(nodes: SpecTreeNode[], path: string, ancestors: SpecTreeNode[]): TreeMatch | null {
  for (const node of nodes) {
    if (node.path === path) return { node, ancestors };
    if (node.children) {
      const found = walk(node.children, path, [...ancestors, node]);
      if (found) return found;
    }
  }
  return null;
}

/** Find a node anywhere in the tree by its exact path, with its ancestor chain. */
export function findInTree(tree: SpecTreeNode[], path: string): TreeMatch | null {
  for (const group of tree) {
    if (group.path === path) return { node: group, ancestors: [] };
    if (group.children) {
      const found = walk(group.children, path, [group]);
      if (found) return found;
    }
  }
  return null;
}

/** The store id a store-prefixed path belongs to (its first segment). */
export function storeIdOf(path: string): string {
  return path.split("/")[0] ?? "";
}

/** Where work at `path` happens (073): its store, and the Project it is in
 *  when it is inside one — what Build Studio's chat sends with each run start,
 *  so the run gets the method that governs it. Undefined for no selection. */
export function workContextOf(tree: SpecTreeNode[], path: string): { store: string; project?: string } | undefined {
  const store = storeIdOf(path);
  if (!store) return undefined;
  const match = findInTree(tree, path);
  const projectNode = match ? [match.node, ...[...match.ancestors].reverse()].find((n) => n.type === "project") : undefined;
  const project = projectNode?.path.split("/").pop();
  return project && project !== store ? { store, project } : { store };
}

/** The feature (a unit: a directory holding its method's leaf marker) that
 *  owns a given artifact path — the nearest ancestor "feature" node, at any
 *  depth. A one-spec item's row is itself that feature (item-stores.ts); an
 *  item whose method keeps its units in sections (087) has its units below
 *  its row, and they are what a file in one belongs to. */
export function featureIdOf(path: string, tree: SpecTreeNode[]): string {
  const storeId = storeIdOf(path);
  const group = tree.find((g) => g.path === storeId);
  // The NEAREST feature, items included (087): an app whose method keeps its
  // work in sections (OpenSpec's changes) has units inside it, and its row —
  // itself a feature node — is only their container. A one-spec app's files
  // still resolve to the app, its row being their nearest feature.
  const match = findInTree(tree, path);
  if (!match) {
    // A tree not yet refreshed: best effort — an item store's spec, else the
    // first two segments.
    return group?.owner === "item" ? storeId : path.split("/").slice(0, 2).join("/");
  }
  if (match.node.type === "feature") return match.node.path;
  const featureAncestor = [...match.ancestors].reverse().find((a) => a.type === "feature");
  return featureAncestor?.path ?? match.node.path;
}

/** The `bos/*` draft branch a node at `path` lives on, if any (020) — a
 *  generic search at any depth, not a fixed number of levels. */
export function findBranchInTree(tree: SpecTreeNode[], path: string): string {
  return findInTree(tree, path)?.node.branch ?? "";
}


/** 052 — which context menu a CONTAINER row gets, or null for none (FR-004,
 *  FR-009).
 *
 *  The gate used to be `node.type === "project"`, so a plain `dir` and a
 *  `feature` folder had no right-click menu at all and could not be deleted by
 *  any means. Every writable container is menued now; what differs is only
 *  WHICH ops apply:
 *
 *    "project" — Rename… (its `project.json` label) + Delete… via the
 *                project-addressed op that already existed
 *    "folder"  — Delete… via the path-addressed folder op (ADR-3)
 *
 *  Refused (null), each for its own reason rather than one blanket rule:
 *    - a file: it has its own menu (openFileMenu)
 *    - a read-only store: nothing here can be written, so nothing is offered
 *    - a marketplace ITEM's row (`path` IS the store id): deleting an app is an
 *      uninstall plus a repository change, not a folder delete
 *    - a Project in an item store: an item's projects ARE items, same reason */
export function containerMenuKind(tree: SpecTreeNode[], node: SpecTreeNode): "project" | "folder" | null {
  if (node.type !== "project" && node.type !== "dir" && node.type !== "feature") return null;
  const storeId = storeIdOf(node.path);
  const group = tree.find((g) => g.path === storeId);
  if (!group?.writable) return null;
  // A bare store id is the store's own root — an item's synthetic row, or a
  // group. Removing it is not a folder delete in either case.
  if (node.path === storeId) return null;
  if (node.type === "project") return group.projectUnit === "folders" ? "project" : null;
  return "folder";
}

/** Why Delete… is disabled for a node in `group`, or "" when it is allowed
 *  (ADR-4).
 *
 *  The tree already knows which stores the active branch covers
 *  (`group.liveBranch`, computed server-side from the branch's scope), so a
 *  delete against a store it does not cover is a request we know will be
 *  refused — and sending it anyway is what put the user in front of a refusal
 *  dialog in the first place.
 *
 *  No branch at ALL is deliberately NOT disabled: that case routes through the
 *  branch-elicitation flow, which is the only place in the product a feature
 *  branch can be created (FR-010). Greying it out would state the requirement
 *  and offer no way to meet it. */
export function offBranchHint(group: SpecTreeNode | undefined, activeBranch: string): string {
  if (!group || !activeBranch || group.liveBranch) return "";
  return (
    `"${activeBranch}" does not cover "${group.name}" — it was created for different work, so a delete here ` +
    `has no branch to ride. Pick one scoped to this store in the chat's "Active feature branch" dropdown.`
  );
}
