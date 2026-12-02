import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { execFile as exec } from "@/lib/process";
import { logger } from "@/lib/logging";
import { pathExists } from "@/os/path-exists";
import { listWritableMarketplaces, marketplaceOfItem, type WritableMarketplace } from "@/lib/marketplace/writable";
import type { AppCapability } from "@/os/types";
import { readCapabilities, writeCapabilities } from "./capabilities";

// THE move of an item between the user's own marketplaces (071, FR-100–FR-105).
//
// A lifecycle operation beside uninstall and purge, not a file operation —
// for the same reason purge is not "delete the folder": moving an item has
// invariants no file tool can hold. An id names ONE item across the user's
// marketplaces (FR-011), so the target receives it before the source loses it;
// it is uninstalled and installed again so its link, plugin and service follow
// it (its app's grants, which the uninstall removes, are carried across); each
// repository gets one commit touching only the item and its manifest.
//
// It runs directly on the LIVE repositories — no feature branch, preview or
// promote. That is the one documented exception to "everything lands on a
// feature branch" (Clarify Q4c): that rule protects changes to code, and a move
// changes none.
//
// A step that fails stops the move and is reported with every step before it.
// Nothing is rolled back: the order guarantees the item is never in neither
// marketplace, and a silent undo would hide what happened (FR-104).

const COMPONENT = "items.move";
const GIT_ID = ["-c", "user.name=BrowserOS", "-c", "user.email=bos@local"];

export type MoveStepName = "check" | "uninstall" | "copy" | "commit-target" | "remove-source" | "commit-source" | "install" | "relink-clones" | "push";

export interface MoveStep {
  step: MoveStepName;
  ok: boolean;
  detail?: string;
}

export interface MoveResult {
  ok: boolean;
  itemId: string;
  from?: string;
  to: string;
  steps: MoveStep[];
  failedAt?: MoveStepName;
  /** Where the item is when the move ended — said, never left to be inferred. */
  state?: { inSource: boolean; inTarget: boolean; installed: boolean };
}

class Refused extends Error {}

/** A commit that touches ONLY `paths` — never `add -A` of the whole checkout:
 *  the live repository can hold the user's own unrelated, uncommitted edits. */
async function commitPaths(root: string, paths: string[], message: string): Promise<void> {
  await exec("git", ["add", "-A", "--", ...paths], { cwd: root });
  const { stdout } = await exec("git", ["status", "--porcelain", "--", ...paths], { cwd: root });
  if (!stdout.trim()) return;
  await exec("git", [...GIT_ID, "commit", "-q", "-m", message, "--", ...paths], { cwd: root });
}

/** The catalog entry, carried VERBATIM — curated fields (tags, icons,
 *  descriptions, manifest-only facets) exist only there and must not be
 *  regenerated (034 FR-003). Raw JSON in and out, so nothing BOS does not
 *  understand is dropped on the way. */
async function readManifest(root: string): Promise<{ raw: Record<string, unknown> & { items?: Array<Record<string, unknown>> } } | null> {
  const file = path.join(root, "marketplace.json");
  let text: string;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  return { raw: JSON.parse(text) };
}

async function writeManifest(root: string, raw: Record<string, unknown>): Promise<void> {
  const { writeFileAtomic } = await import("@/os/atomic-write");
  await writeFileAtomic(path.join(root, "marketplace.json"), JSON.stringify(raw, null, 2) + "\n");
}

async function carryEntry(source: WritableMarketplace, target: WritableMarketplace, itemId: string): Promise<void> {
  const from = await readManifest(source.root);
  const entry = from?.raw.items?.find((i) => i.id === itemId);
  if (!entry) return; // never catalogued: the target's own reconciliation will scan it
  const to = (await readManifest(target.root))?.raw ?? { id: target.id, name: target.label, version: "1.0.0", items: [] };
  const items = Array.isArray(to.items) ? (to.items as Array<Record<string, unknown>>).filter((i) => i.id !== itemId) : [];
  await writeManifest(target.root, { ...to, items: [...items, entry] });
}

async function pruneEntry(source: WritableMarketplace, itemId: string): Promise<void> {
  const from = await readManifest(source.root);
  if (!from?.raw.items?.some((i) => i.id === itemId)) return;
  await writeManifest(source.root, { ...from.raw, items: from.raw.items.filter((i) => i.id !== itemId) });
}

async function check(itemId: string, to: string): Promise<{ source: WritableMarketplace; target: WritableMarketplace }> {
  const source = await marketplaceOfItem(itemId);
  if (!source) throw new Refused(`"${itemId}" is not in any of your marketplaces — only your own items can be moved.`);
  const all = (await listWritableMarketplaces()).filter((m) => m.isRepo);
  const target = all.find((m) => m.id === to);
  if (!target) throw new Refused(`"${to}" is not one of your marketplaces. You have: ${all.map((m) => m.id).join(", ") || "(none)"}.`);
  if (target.id === source.id) throw new Refused(`"${itemId}" already lives in ${source.label} (${source.id}).`);
  if (await pathExists(path.join(target.root, "items", itemId))) {
    throw new Refused(`${target.label} (${target.id}) already has an items/${itemId} folder; "${itemId}" cannot be moved over it.`);
  }
  // A branch scoped to the item would bring it back — or conflict — when it
  // promotes: its change was made against the source.
  const { listBranchScopes } = await import("@/lib/specs/branch-scope");
  const open = Object.entries(await listBranchScopes())
    .filter(([, s]) => s.kind === "marketplace-item" && s.itemId === itemId)
    .map(([b]) => b);
  if (open.length) {
    throw new Refused(`"${itemId}" has an open feature branch (${open.join(", ")}). Promote or discard it first — a move now would be undone or conflict when it promotes.`);
  }
  return { source, target };
}

export async function moveItem(itemId: string, to: string): Promise<MoveResult> {
  const steps: MoveStep[] = [];
  const result: MoveResult = { ok: false, itemId, to, steps };
  let source: WritableMarketplace | undefined;
  let target: WritableMarketplace | undefined;
  let wasInstalled = false;
  /** The app's grants as the user left them: the uninstall removes them and
   *  the install decides them again, but a move is not a reinstall the user
   *  asked for — they go with the item, like its data. */
  let grants: AppCapability[] | undefined;

  /** Run one step; on failure, record it and stop. */
  const run = async (step: MoveStepName, fn: () => Promise<string | void>): Promise<boolean> => {
    try {
      const detail = await fn();
      steps.push({ step, ok: true, ...(detail ? { detail } : {}) });
      return true;
    } catch (err) {
      steps.push({ step, ok: false, detail: (err as Error).message });
      result.failedAt = step;
      if (!(err instanceof Refused)) logger().error(COMPONENT, `moving ${itemId} stopped at ${step}`, err, { itemId, to });
      return false;
    }
  };

  const finish = async (): Promise<MoveResult> => {
    if (source && target) {
      const { isItemInstalled } = await import("./installed");
      result.state = {
        inSource: await pathExists(path.join(source.root, "items", itemId)),
        inTarget: await pathExists(path.join(target.root, "items", itemId)),
        installed: await isItemInstalled(itemId),
      };
    }
    return result;
  };

  if (!(await run("check", async () => {
    ({ source, target } = await check(itemId, to));
    result.from = source.id;
  }))) return finish();
  const src = path.join(source!.root, "items", itemId);
  const dst = path.join(target!.root, "items", itemId);

  if (!(await run("uninstall", async () => {
    const { isItemInstalled } = await import("./installed");
    wasInstalled = await isItemInstalled(itemId);
    if (!wasInstalled) return "not installed";
    // Read first: a damaged grants file stops the move here, before anything
    // changed, instead of being lost to the uninstall.
    grants = await readCapabilities(itemId);
    const { uninstallItem } = await import("./uninstall");
    const { warnings } = await uninstallItem(itemId); // its data is kept: deleteData off
    return warnings.length ? warnings.join("; ") : undefined;
  }))) return finish();

  if (!(await run("copy", async () => {
    // Byte for byte — dist/ and dot-files included. An item holds no links
    // (an install refuses them), so none is followed.
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.cp(src, dst, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true });
    await carryEntry(source!, target!, itemId);
  }))) return finish();

  if (!(await run("commit-target", () => commitPaths(target!.root, [`items/${itemId}`, "marketplace.json"], `move ${itemId} here from ${source!.id}`)))) return finish();

  if (!(await run("remove-source", async () => {
    await fs.rm(src, { recursive: true });
    await pruneEntry(source!, itemId);
  }))) return finish();

  if (!(await run("commit-source", () => commitPaths(source!.root, [`items/${itemId}`, "marketplace.json"], `move ${itemId} to ${target!.id}`)))) return finish();

  if (!(await run("install", async () => {
    if (!wasInstalled) return "was not installed";
    const { installMarketplaceItem } = await import("@/lib/marketplace/client");
    await installMarketplaceItem(target!.id, itemId);
    if (grants) await writeCapabilities(itemId, grants);
  }))) return finish();

  if (!(await run("relink-clones", async () => {
    const { supervisorEnabled, supervisorRelinkItem } = await import("@/lib/devharness/supervisor");
    if (!supervisorEnabled()) return "no Supervisor, so no data clones";
    const n = await supervisorRelinkItem(src, dst);
    return `${n} link(s) in data clones`;
  }))) return finish();

  if (!(await run("push", async () => {
    const { executeAutoPush } = await import("@/lib/gitops/auto-push");
    const said: string[] = [];
    for (const mk of [target!, source!]) {
      const pushed = await executeAutoPush(mk.root, mk.id, await checkedOutBranch(mk.root));
      const failed = pushed.filter((p) => p.status === "failed");
      if (failed.length) throw new Error(`${mk.id}: ${failed.map((f) => `${f.remoteName}: ${f.error?.message}`).join("; ")}`);
      said.push(pushed.length ? `${mk.id} pushed to ${pushed.map((p) => p.remoteName).join(", ")}` : `${mk.id} not pushed (no auto-push remote)`);
    }
    return said.join("; ");
  }))) return finish();

  result.ok = true;
  logger().info(COMPONENT, "item moved", { itemId, from: source!.id, to: target!.id });
  return finish();
}

export interface MoveSide {
  id: string;
  label: string;
  /** The branch the live checkout is on — where the move's commit lands. */
  branch: string;
}

export type MoveDescription =
  | { itemId: string; from: MoveSide; to: MoveSide; pushes: { source: boolean; target: boolean } }
  | { itemId: string; refused: string };

/** The branch a live checkout is on — what a move commits to. */
async function checkedOutBranch(root: string): Promise<string> {
  const { stdout } = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root });
  return stdout.trim();
}

/** What a move WOULD do — for the confirmation card and the Move dialog
 *  (FR-106): from, to, the branch each commit lands on, and whether a push
 *  follows. A move that would be refused says so here, so it is never offered
 *  as Move. Changes nothing. */
export async function describeMove(itemId: string, to: string): Promise<MoveDescription> {
  try {
    const { source, target } = await check(itemId, to);
    const { getAutoPushRemotes } = await import("@/lib/gitops/auto-push");
    return {
      itemId,
      from: { id: source.id, label: source.label, branch: await checkedOutBranch(source.root) },
      to: { id: target.id, label: target.label, branch: await checkedOutBranch(target.root) },
      pushes: { source: getAutoPushRemotes(source.id).length > 0, target: getAutoPushRemotes(target.id).length > 0 },
    };
  } catch (err) {
    if (err instanceof Refused) return { itemId, refused: err.message };
    throw err;
  }
}
