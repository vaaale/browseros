import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { execFile as exec } from "@/lib/process";
import { logger } from "@/lib/logging";
import { orAbsent, pathExists } from "@/os/path-exists";
import { readJsonFile } from "@/os/json-file";
import { cloneWithCredentials, recordOriginRemote } from "@/lib/gitops/clone-repository";
import { isSafeMarketplaceId, listWritableMarketplaces, writableRoot, type WritableMarketplace } from "./writable";

// Adding and removing one of the user's marketplaces (071, FR-071, FR-075) —
// what Settings → Repositories → Add → Marketplace and its Remove call.
//
// Kept apart from writable.ts: that module is the read side every consumer
// imports, and has no business cloning repositories.
//
// The folder under `user-marketplaces/` IS the registration, so adding is
// "make the folder" and removing is "delete it": there is no forget (Clarify
// Q3) — a link out of `data/` to a checkout elsewhere is the shape of a known
// defect (a data clone's copied link made a preview write into the user's real
// repository).

const COMPONENT = "marketplace.writable-admin";
const GIT_ID = ["-c", "user.name=BrowserOS", "-c", "user.email=bos@local"];

export interface AddMarketplaceInput {
  /** The folder name — fixed for the marketplace's life (FR-075). */
  id: string;
  /** Clone this; omitted ⇒ create an empty one. */
  url?: string;
  /** The branch to clone; omitted ⇒ the remote's default. */
  branch?: string;
  provider?: "github" | "gitlab" | "generic";
}

/** Every id one of the user's marketplaces may NOT take: they share one
 *  namespace — the GitFS id, the remote-config tag, the branch scope's
 *  `marketplaceId` — with spec stores, registered marketplaces and BOS's own
 *  source (FR-012). */
async function takenIds(): Promise<Map<string, string>> {
  const taken = new Map<string, string>();
  for (const m of await listWritableMarketplaces()) taken.set(m.id, "one of your marketplaces");
  const { listStores } = await import("@/lib/specs/stores");
  for (const s of await listStores()) if (s.owner !== "item") taken.set(s.id, "a repository in Settings → Repositories");
  const { listRegistered } = await import("./client");
  for (const r of await listRegistered()) taken.set(r.id, "a registered marketplace");
  const { SOURCE_FS_ID } = await import("@/lib/gitops/filesystems");
  taken.set(SOURCE_FS_ID, "BrowserOS's own source");
  return taken;
}

async function itemIdsIn(root: string): Promise<string[]> {
  const entries = (await orAbsent(fs.readdir(path.join(root, "items"), { withFileTypes: true }))) ?? [];
  return entries.filter((e) => e.isDirectory()).map((e) => e.name);
}

/** The checks that need the repository's CONTENT: its manifest id and its
 *  item ids, against every other marketplace of the user's. */
async function assertFits(candidate: string, marketplaces: WritableMarketplace[]): Promise<void> {
  const manifest = (await readJsonFile(path.join(candidate, "marketplace.json"), "marketplace.json")) as { id?: unknown } | undefined;
  const manifestId = typeof manifest?.id === "string" ? manifest.id : undefined;
  if (manifestId) {
    const same = marketplaces.find((m) => m.manifestId === manifestId);
    if (same) throw new Error(`This repository is the marketplace "${manifestId}", which you already have as ${same.label} (${same.id}).`);
    const { listRegistered } = await import("./client");
    if ((await listRegistered()).some((r) => r.id === manifestId)) {
      throw new Error(`This repository is the marketplace "${manifestId}", which is already registered to install from.`);
    }
  }
  // An id names ONE item across all the user's marketplaces (FR-011) — that is
  // what lets an existing item's marketplace be derived instead of asked. A
  // fork and its upstream share most ids, so they cannot both be writable here.
  const mine = new Map<string, string>();
  for (const m of marketplaces) if (m.isRepo) for (const id of await itemIdsIn(m.root)) mine.set(id, m.id);
  const clashes = (await itemIdsIn(candidate)).filter((id) => mine.has(id));
  if (clashes.length) {
    throw new Error(
      `Its items ${clashes.map((id) => `"${id}" (in ${mine.get(id)})`).join(", ")} already exist in your other marketplaces. ` +
        "An item id names one item across all of them — a fork and its upstream cannot both be added here.",
    );
  }
}

/** Create or clone one of the user's marketplaces. Every refusal happens
 *  before anything is left on disk: the content is staged in a hidden folder
 *  (which the scan ignores) and renamed into place only once it fits. */
export async function addWritableMarketplace(input: AddMarketplaceInput): Promise<WritableMarketplace> {
  const id = input.id.trim();
  if (!isSafeMarketplaceId(id)) {
    throw new Error(`"${id}" is not a valid marketplace id: use letters, digits, ".", "_" and "-", not starting with a dot.`);
  }
  const taken = (await takenIds()).get(id);
  if (taken) throw new Error(`"${id}" is already ${taken}. Choose another id.`);
  const marketplaces = await listWritableMarketplaces();
  if (input.url) {
    const { ownerOfRemote } = await import("@/lib/specs/remote-owner");
    const clash = await ownerOfRemote(input.url);
    if (clash) throw new Error(`That repository is already added as "${clash.id}".`);
  }
  const base = writableRoot();
  const target = path.join(base, id);
  if (await pathExists(target)) throw new Error(`${target} already exists. Remove it first, or choose another id.`);

  await fs.mkdir(base, { recursive: true });
  const staging = path.join(base, `.adding-${id}-${Date.now()}`);
  try {
    if (input.url) {
      const { detectProvider } = await import("@/lib/specs/repositories");
      await cloneWithCredentials(input.url, input.provider ?? detectProvider(input.url), staging, input.branch);
    } else {
      await fs.mkdir(staging, { recursive: true });
      await exec("git", ["init", "-q", "-b", "main"], { cwd: staging });
      // Named after the id the user gave it; the name is free to change later
      // (it is the manifest's), the id is not.
      const { emptyOwnManifest } = await import("./client");
      await fs.writeFile(path.join(staging, "marketplace.json"), JSON.stringify(emptyOwnManifest(id), null, 2) + "\n");
      await exec("git", ["add", "-A"], { cwd: staging });
      // An empty repository with no commits is not usable: git operations
      // against an unborn HEAD fail later in ways that look unrelated.
      await exec("git", [...GIT_ID, "commit", "-q", "-m", "Create marketplace"], { cwd: staging });
    }
    await assertFits(staging, marketplaces);
    await fs.rename(staging, target);
  } catch (err) {
    // The add's own failure is what the user needs; a failed cleanup is
    // logged with its cause, never allowed to replace it.
    await fs.rm(staging, { recursive: true, force: true }).catch((rmErr: Error) =>
      logger().error(COMPONENT, "could not clean up after a failed add", undefined, { path: staging, error: rmErr.message }),
    );
    throw err;
  }

  if (input.url) {
    const { detectProvider } = await import("@/lib/specs/repositories");
    try {
      await recordOriginRemote({ filesystem: id, url: input.url, provider: input.provider ?? detectProvider(input.url), repoRoot: target });
    } catch (err) {
      // The clone succeeded; only the credential binding did not. Reported —
      // the user needs to know why the next pull will ask for a password.
      logger().warn(COMPONENT, "added, but could not record the remote's provider", { id, error: (err as Error).message });
    }
  }
  logger().info(COMPONENT, "marketplace added", { id, cloned: !!input.url });
  return (await listWritableMarketplaces()).find((m) => m.id === id)!;
}

/** Delete one of the user's marketplaces — refused, naming them, while an
 *  installed item comes from it or a branch is coupled to it. */
export async function removeWritableMarketplace(id: string): Promise<void> {
  const mk = (await listWritableMarketplaces()).find((m) => m.id === id);
  if (!mk) throw new Error(`"${id}" is not one of your marketplaces.`);

  const { itemsFromMarketplace } = await import("@/system/items/installed");
  const installed = (await itemsFromMarketplace(id)).filter((i) => i.origin === "local");
  const { listBranchScopes } = await import("@/lib/specs/branch-scope");
  const branches = Object.entries(await listBranchScopes())
    .filter(([, s]) => s.kind === "marketplace-item" && s.marketplaceId === id)
    .map(([b]) => b);
  if (installed.length || branches.length) {
    const why = [
      ...(installed.length ? [`installed items come from it (${installed.map((i) => i.id).sort().join(", ")}) — uninstall or move them`] : []),
      ...(branches.length ? [`feature branches are coupled to it (${branches.sort().join(", ")}) — promote or discard them`] : []),
    ];
    throw new Error(`${mk.label} cannot be removed: ${why.join("; ")}.`);
  }

  await fs.rm(mk.root, { recursive: true, force: true });
  const { removeRemoteConfigsForFilesystem } = await import("@/lib/gitops/remote-config");
  const remotes = removeRemoteConfigsForFilesystem(id);
  logger().info(COMPONENT, "marketplace deleted", { id, remoteConfigsRemoved: remotes });
}
