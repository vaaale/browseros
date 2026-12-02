import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { isSafeItemId } from "@/os/item-id";
import { orAbsent, pathExists } from "@/os/path-exists";
import { readJsonFile } from "@/os/json-file";

// The user's own marketplaces — every one they can write to (071).
//
// THE rule: a writable marketplace is a directory under
// `<dataRoot>/user-marketplaces/`, and the directory IS the registration. There
// is no list beside it (050's "the folder is the registry"): a second list is
// the shape of every "my repository vanished" report.
//
// This replaces the one hardcoded local marketplace, which every consumer used to
// reach by its own hardcoded path. Nothing may special-case a marketplace id
// or path any more (FR-003); ask this module.
//
// The Supervisor cannot import BOS source, so it carries its own copy of the
// discovery rule (tools/supervisor/lib/marketplaces.mjs). Both are held to one
// fixture (tests/fixtures/user-marketplaces.mjs) by their own contract tests —
// change the rule here and the twin's test is where you find out.

export const WRITABLE_DIR = "user-marketplaces";

export interface WritableMarketplace {
  /** The folder name. Fixed for the marketplace's life (FR-075): it is also the
   *  GitFS id, the remote-config tag and a branch scope's `marketplaceId`. */
  id: string;
  /** `<dataRoot>/user-marketplaces/<id>` */
  root: string;
  /** `marketplace.json`'s name, or the id when there is none to read. */
  label: string;
  /** Has a `.git` — only a repository can hold items, since nothing else in it
   *  could be committed, branched or pushed. */
  isRepo: boolean;
  /** `marketplace.json`'s own id: the content's identity, which travels with
   *  the repository (a fork has the same one) — never BOS's local identity. */
  manifestId?: string;
  /** Why it is not fully usable. Listed rather than hidden: a marketplace that
   *  silently disappeared from every list would read as data loss. */
  error?: string;
}

/** `<dataRoot>/user-marketplaces` */
export function writableRoot(dataRoot: string = dataDir()): string {
  return path.join(dataRoot, WRITABLE_DIR);
}

/** One safe path segment: the item-id rule (os/item-id.ts) — letters, digits,
 *  `.`, `_`, `-`, never leading with a dot. */
export function isSafeMarketplaceId(id: string): boolean {
  return isSafeItemId(id);
}

async function readOne(root: string, id: string, linkTarget?: string): Promise<WritableMarketplace> {
  if (linkTarget !== undefined && !(await pathExists(root))) {
    return { id, root, label: id, isRepo: false, error: `${id} is a link to ${linkTarget}, which does not exist` };
  }
  const mk: WritableMarketplace = { id, root, label: id, isRepo: await pathExists(path.join(root, ".git")) };
  if (!mk.isRepo) {
    mk.error = `${id} is not a git repository, so nothing in it can be committed, branched or pushed`;
    return mk;
  }
  let manifest: unknown;
  try {
    manifest = await readJsonFile(path.join(root, "marketplace.json"), `${id}/marketplace.json`);
  } catch (err) {
    // The manifest is the user's curated content and is reported, never
    // rewritten (034): the marketplace stays usable, its name falls back to
    // the id, and the reason travels with it.
    mk.error = (err as Error).message;
    return mk;
  }
  if (manifest && typeof manifest === "object") {
    const m = manifest as { id?: unknown; name?: unknown };
    if (typeof m.name === "string" && m.name.trim()) mk.label = m.name.trim();
    if (typeof m.id === "string" && m.id.trim()) mk.manifestId = m.id.trim();
  }
  return mk;
}

/** Every directory under `user-marketplaces/`, sorted by id — usable or not.
 *
 *  A LINK counts: a user who develops their items in a checkout of their own
 *  links it in (a checkout outside the data dir, `-> ../../bos-marketplace`), and a
 *  listing of real directories only made that whole marketplace vanish. A link
 *  that leads nowhere is listed with the reason, never dropped. */
export async function listWritableMarketplaces(dataRoot?: string): Promise<WritableMarketplace[]> {
  const base = writableRoot(dataRoot);
  let entries: import("node:fs").Dirent[];
  try {
    entries = await fs.readdir(base, { withFileTypes: true });
  } catch (err) {
    // No folder yet is no marketplaces. Anything else — a FILE in its place
    // (ENOTDIR), no permission — is not "none": reading it as none made every
    // one of the user's marketplaces vanish without a word.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`${base} cannot be read as the folder of your marketplaces: ${(err as Error).message}`, { cause: err });
  }
  const found = entries.filter((e) => (e.isDirectory() || e.isSymbolicLink()) && isSafeMarketplaceId(e.name)).sort((a, b) => a.name.localeCompare(b.name));
  const out: WritableMarketplace[] = [];
  for (const e of found) {
    const root = path.join(base, e.name);
    if (!e.isSymbolicLink()) {
      out.push(await readOne(root, e.name));
      continue;
    }
    const target = path.resolve(base, await fs.readlink(root));
    // A link to a FILE is not a marketplace; one to nothing is reported.
    const st = await orAbsent(fs.stat(root));
    if (st && !st.isDirectory()) continue;
    out.push(await readOne(root, e.name, target));
  }
  return out;
}

/** The marketplace with this id, or an error naming the ones that exist. */
export async function getWritableMarketplace(id: string, dataRoot?: string): Promise<WritableMarketplace> {
  const all = await listWritableMarketplaces(dataRoot);
  const hit = all.find((m) => m.id === id);
  if (!hit) {
    throw new Error(`"${id}" is not one of your marketplaces. You have: ${all.map((m) => m.id).join(", ") || "(none)"}.`);
  }
  return hit;
}

/** The repository marketplace holding `items/<itemId>`, or null. Item ids are
 *  unique across writable marketplaces (FR-011), so this is the item's ONE
 *  marketplace — the answer every "which marketplace?" for an existing item
 *  gets, instead of a parameter. */
export async function marketplaceOfItem(itemId: string, dataRoot?: string): Promise<WritableMarketplace | null> {
  if (!isSafeItemId(itemId)) return null;
  for (const mk of await listWritableMarketplaces(dataRoot)) {
    if (mk.isRepo && (await pathExists(path.join(mk.root, "items", itemId)))) return mk;
  }
  return null;
}

/** The marketplaces a NEW item can be created in — the repositories — as the
 *  choices the branch card and Build Studio's dialog offer (071, FR-031). */
export async function marketplaceChoices(dataRoot?: string): Promise<Array<{ id: string; label: string; itemCount: number }>> {
  const out: Array<{ id: string; label: string; itemCount: number }> = [];
  for (const mk of await listWritableMarketplaces(dataRoot)) {
    if (!mk.isRepo) continue;
    const items = (await orAbsent(fs.readdir(path.join(mk.root, "items"), { withFileTypes: true }))) ?? [];
    out.push({ id: mk.id, label: mk.label, itemCount: items.filter((e) => e.isDirectory()).length });
  }
  return out;
}
