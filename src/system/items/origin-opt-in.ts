import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { readJsonFile } from "@/os/json-file";
import { writeFileAtomic } from "@/os/atomic-write";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import type { PluginUse } from "@/lib/bos-plugins/types";
import type { AppCapability } from "@/os/types";

// THE consent policy for an item's server code (057 FR-005a, Q-2; design §3.4,
// ADR-4) — method packs, plugins and services alike, one module.
//
// A plugin or a service is code that runs inside BOS's process with the access
// BOS has. A method pack's `tools` (082) are code too: executables `run_command`
// puts on PATH for every run the method governs or whose agent names it, where
// (behind the Bastion) the user's files, BOS's checkout and its tokens are in
// reach. From one of the user's own marketplaces it is their own work and needs no
// ceremony; from any other marketplace it is third-party code, and it runs only
// with an explicit opt-in recorded PER ITEM — not a global "allow" (which would
// cover every future item) and not a dismissible warning (an obstacle, not a
// decision). The Marketplace asks through its consent dialog: the install answers
// 409 `plugin-consent-required` naming the commit it asks about, and the repeated
// request carries `trust` and that commit (consent-commit.ts).
//
// Checked BEFORE anything is linked or loaded, and again by every facet that
// would run code — the plugin loader (boot, install, reload), the method pack
// registration and the service manager — all reading this one file.

/** What an item ships that is code, for the consent question. */
export interface CodeFacets {
  plugin: boolean;
  service: boolean;
  /** Its method declares `tools` (`declaresMethodTools`). */
  tools?: boolean;
}

/** Does an item from `origin` with these facets need the user's consent? */
export function requiresOriginOptIn(facets: CodeFacets, origin: "local" | "marketplace"): boolean {
  return (facets.plugin || facets.service || facets.tools === true) && origin !== "local";
}

/** Whether a method descriptor (its parsed `method.json`) declares `tools` —
 *  THE rule for the `tools` facet, read by the item scan and by the pack's
 *  registration alike, so they cannot disagree about what a pack ships. */
export function declaresMethodTools(descriptor: unknown): boolean {
  return typeof descriptor === "object" && descriptor !== null && (descriptor as { tools?: unknown }).tools != null;
}

/** The opt-ins: a JSON list of item ids. The name predates 057 (the method
 *  packs had it first) and is kept on purpose: an older BOS reads this file to
 *  decide whether a pack may register, and a renamed file would make it refuse
 *  every pack after a rollback. Beside the install links, in per-process data,
 *  so a consent given in a preview goes with that preview's install. */
function optInFile(): string {
  return path.join(dataDir(), "system", ".method-pack-opt-ins.json");
}

/** Record and revoke are read-modify-writes of one file, so they queue on one
 *  process-wide key: a revoke lost to a race would let a reinstall skip the
 *  dialog. */
const optInKey = () => `origin-opt-ins:${optInFile()}`;

async function readOptIns(): Promise<string[]> {
  // A damaged file is an error — read as "no opt-ins", the next record would
  // drop every other item's opt-in (each is a deliberate security decision).
  const parsed = await readJsonFile(optInFile(), "item consent file .method-pack-opt-ins.json");
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed) || parsed.some((id) => typeof id !== "string")) {
    throw new Error("item consent file .method-pack-opt-ins.json is damaged (not a list of item ids)");
  }
  return parsed as string[];
}

export async function hasOriginOptIn(itemId: string): Promise<boolean> {
  return (await readOptIns()).includes(itemId);
}

export async function recordOriginOptIn(itemId: string): Promise<void> {
  await enqueuePerKey(optInKey(), async () => {
    const current = await readOptIns();
    if (current.includes(itemId)) return;
    await fs.mkdir(path.dirname(optInFile()), { recursive: true });
    await writeFileAtomic(optInFile(), JSON.stringify([...current, itemId], null, 2));
  });
}

/** Forget an item's opt-in (its uninstall): a reinstall — which may bring
 *  different code — asks again. Replaces the file (writeFileAtomic), so a
 *  hardlinked data clone keeps its own copy. */
export async function revokeOriginOptIn(itemId: string): Promise<void> {
  await enqueuePerKey(optInKey(), async () => {
    const current = await readOptIns();
    if (!current.includes(itemId)) return;
    await writeFileAtomic(optInFile(), JSON.stringify(current.filter((id) => id !== itemId), null, 2));
  });
}

export interface ItemCodeRef {
  id: string;
  facets: CodeFacets;
  origin: "local" | "marketplace";
  marketplaceId?: string;
}

/** Refused for lack of consent. `code` is what the Marketplace's dialog keys on.
 *
 *  The one install question: it asks about an item's server code AND about the
 *  capabilities a third-party app declares, which it is granted only by the
 *  user's answer (035; src/system/items/capabilities.ts). An item that ships
 *  no server code but declares capabilities is asked with `ships: []`. */
export class ItemOriginRefusedError extends Error {
  readonly code = "plugin-consent-required";
  readonly itemId: string;
  readonly itemName: string;
  readonly marketplaceId?: string;
  /** What code it ships, for the consent dialog's wording: server code (a
   *  plugin, a service) and a method's executable tools. */
  readonly ships: ("plugin" | "service" | "tools")[];
  /** What its plugin declares it uses (065 C-2) — for the dialog's "It also …"
   *  sentence. Read from the item's manifest by the install that asks; `[]`
   *  from every other check, which asks nothing. */
  readonly uses: PluginUse[];
  /** The capabilities its app declares, which "Trust and install" grants. Only
   *  the install asks for them; `[]` from every other check. */
  readonly capabilities: AppCapability[];
  /** The commit of the marketplace's repository the question describes — set
   *  by the install, which asks it; the trusted repeat names it back, and
   *  consents to that commit only (consent-commit.ts). */
  constructor(
    item: ItemCodeRef,
    itemName?: string,
    uses: readonly PluginUse[] = [],
    capabilities: readonly AppCapability[] = [],
    readonly commit?: string,
  ) {
    const what = [item.facets.plugin ? "a plugin" : "", item.facets.service ? "a service" : "", item.facets.tools ? "executable tools" : ""]
      .filter(Boolean)
      .join(" and ");
    const from = item.marketplaceId ? `the marketplace "${item.marketplaceId}"` : "a marketplace";
    const name = itemName ?? item.id;
    const asks = capabilities.length ? `its app asks for these capabilities: ${capabilities.join(", ")}` : "";
    super(
      what
        ? `"${name}" comes from ${from} and ships ${what} — code that runs inside BOS${asks ? `, and ${asks}` : ""}. ` +
            `It runs only with your consent for this item; install it from the Marketplace to give it.`
        : `"${name}" comes from ${from}, and ${asks}. ` +
            `They are granted only with your consent for this item; install it from the Marketplace to give it.`,
    );
    this.name = "ItemOriginRefusedError";
    this.itemId = item.id;
    this.itemName = name;
    this.marketplaceId = item.marketplaceId;
    this.ships = [
      ...(item.facets.plugin ? (["plugin"] as const) : []),
      ...(item.facets.service ? (["service"] as const) : []),
      ...(item.facets.tools ? (["tools"] as const) : []),
    ];
    this.uses = [...uses];
    this.capabilities = [...capabilities];
  }
}

/** Throw unless this item's code may run here. */
export async function assertMayRunItemCode(item: ItemCodeRef, itemName?: string): Promise<void> {
  if (requiresOriginOptIn(item.facets, item.origin) && !(await hasOriginOptIn(item.id))) {
    throw new ItemOriginRefusedError(item, itemName);
  }
}

/** The one-time pass's marker, beside the opt-ins. */
function grandfatherMarker(): string {
  return path.join(dataDir(), "system", ".plugin-opt-ins-grandfathered");
}

/** Q-1: record consent ONCE for every marketplace item installed before 057 —
 *  nothing could record one then, so without this the upgrade would stop every
 *  marketplace plugin and service the user had. Run at boot after the link
 *  migrations (src/lib/boot/steps.ts). The marker is written only after every
 *  record succeeded, so a failed pass is retried on the next boot; once it is
 *  there, an item installed later gets its consent from the install dialog
 *  only. Returns the items it recorded. */
export async function grandfatherInstalledOptIns(): Promise<{ id: string; method: boolean }[]> {
  const { pathExists } = await import("@/os/path-exists");
  if (await pathExists(grandfatherMarker())) return [];
  const { listInstalledItems } = await import("./installed");
  const items = (await listInstalledItems()).filter((i) => !i.broken && requiresOriginOptIn(i.facets, i.origin));
  for (const item of items) await recordOriginOptIn(item.id);
  await fs.mkdir(path.dirname(grandfatherMarker()), { recursive: true });
  await writeFileAtomic(grandfatherMarker(), new Date().toISOString());
  return items.map((i) => ({ id: i.id, method: i.facets.method }));
}

/** An update would replace the code of items the user consented to (057
 *  Q-10): the item update (src/system/items/update.ts) asks first, listing
 *  them — the Marketplace's sync through the same dialog as an install, moving
 *  only when repeated with `trust` and the question's `commit`, and then only
 *  to that commit. `marketplaceId` names the repository being
 *  updated. */
export class ItemCodeChangeConsentError extends Error {
  readonly code = "plugin-consent-required";
  constructor(
    readonly marketplaceId: string,
    /** `addsUses`: what the update adds to the item's plugin declarations
     *  (065 C-2) — the dialog says so. */
    readonly items: { itemId: string; itemName: string; addsUses: PluginUse[] }[],
    /** The commit the update would move to — what the question describes, and
     *  the only one the trusted repeat consents to (consent-commit.ts). */
    readonly commit: string,
  ) {
    super(
      `Updating "${marketplaceId}" would change server code that runs inside BOS, for ${items.map((i) => `"${i.itemName}"`).join(", ")}. ` +
        `It updates only with your consent.`,
    );
    this.name = "ItemCodeChangeConsentError";
  }
}
