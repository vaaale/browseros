import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { writeFileAtomic } from "@/os/atomic-write";
import { readJsonFile } from "@/os/json-file";
import { itemConfigDir } from "./installed";
import { APP_CAPABILITIES, type AppCapability } from "@/os/types";

/**
 * BOS SDK capability grants, stored as BOS-owned state (035).
 *
 *   dataDir()/system/config/<item-id>/capabilities.json
 *
 * They deliberately do NOT live in the item's `app.json`. That file belongs to
 * whoever authored the item, and for a marketplace item it sits in a read-only
 * clone — so a permission grant held there could silently widen itself on the
 * next `git pull`. A grant is something BOS gives, not something an item claims.
 *
 * What an app's `app.json` lists under `capabilities` is what it ASKS for. An
 * install decides what of it is granted, once (`planInstallGrants` /
 * `applyInstallGrants`): the user's own app is granted what it asks for; an app
 * from any other marketplace is granted it only when the user confirmed the
 * install's consent question, which lists it. After that only the user changes
 * them (Settings → Apps). A read never writes a grant — it once did ("pre-035
 * migration"), which granted every app from every marketplace whatever it
 * declared the first time BOS listed it (tests/apps/install-grants.test.ts).
 *
 * The uninstall removes them, with the item's consent: a reinstall, which may
 * bring different code, is decided again.
 */

const FILE = "capabilities.json";

const capabilitiesPath = (id: string, root?: string) => path.join(itemConfigDir(id, root), FILE);

/** The item's grants. `undefined` ONLY when it has no grants file (never
 *  granted); a file that cannot be read or is not a grants record THROWS,
 *  naming it — read as "never granted", an install would decide the grants
 *  again and write over the user's own. */
export async function readCapabilities(id: string, root?: string): Promise<AppCapability[] | undefined> {
  const label = `the grants file ${capabilitiesPath(id, root)}`;
  const raw = await readJsonFile(capabilitiesPath(id, root), label);
  if (raw === undefined) return undefined;
  const capabilities = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { capabilities?: unknown }).capabilities : undefined;
  if (!Array.isArray(capabilities)) throw new Error(`${label} is damaged (no "capabilities" list)`);
  return capabilities as AppCapability[];
}

export async function writeCapabilities(id: string, capabilities: AppCapability[], root?: string): Promise<void> {
  await fs.mkdir(itemConfigDir(id, root), { recursive: true });
  await writeFileAtomic(capabilitiesPath(id, root), JSON.stringify({ capabilities }, null, 2) + "\n");
}

/** Forget the item's grants (its uninstall). Only the grants file: the rest of
 *  `system/config/<id>/` is the user's settings, which survive an uninstall.
 *  An unlink, so a hardlinked data clone keeps its own copy. */
export async function removeCapabilities(id: string): Promise<void> {
  await fs.rm(capabilitiesPath(id), { force: true });
}

/** The capabilities an app's manifest asks for — the known ones; anything else
 *  in the list names nothing BOS could grant. */
export function declaredCapabilities(manifest: { capabilities?: unknown } | undefined): AppCapability[] {
  const listed = manifest?.capabilities;
  if (!Array.isArray(listed)) return [];
  const known = new Set<string>(APP_CAPABILITIES);
  return [...new Set(listed.filter((c): c is AppCapability => typeof c === "string" && known.has(c)))];
}

/** What an install of an app decides about its grants. */
export interface InstallGrantPlan {
  id: string;
  /** What the app's manifest asks for. */
  declared: AppCapability[];
  /** Where the item comes from (`deriveItemOrigin`): "local" is the user's own. */
  origin: "local" | "marketplace";
  /** Whether this install decides the grants at all. A fresh install does —
   *  a grants file already there is a previous install's, not this one's — and
   *  so does an update of an app that has none yet. An update of an app the
   *  user has grants for keeps them. */
  decides: boolean;
  /** The data root the item is installed in (a feature branch's clone); this
   *  process's own when absent. */
  root?: string;
}

export async function planInstallGrants(input: { id: string; declared: AppCapability[]; origin: "local" | "marketplace"; fresh: boolean; root?: string }): Promise<InstallGrantPlan> {
  const decides = input.fresh || (await readCapabilities(input.id, input.root)) === undefined;
  return { id: input.id, declared: input.declared, origin: input.origin, decides, ...(input.root ? { root: input.root } : {}) };
}

/** Must the install ask the user first? A third-party app is granted what it
 *  asks for only by the user's confirmation — the one install consent question
 *  (ItemOriginRefusedError, 409 `plugin-consent-required`), which lists it. */
export function grantsNeedConsent(plan: InstallGrantPlan): boolean {
  return plan.decides && plan.origin !== "local" && plan.declared.length > 0;
}

/** Write what the install decided: the user's own app gets what it declares;
 *  a third-party app gets it only when the user `confirmed` the question that
 *  listed it, and nothing otherwise. */
export async function applyInstallGrants(plan: InstallGrantPlan, confirmed: boolean): Promise<void> {
  if (!plan.decides) return;
  await writeCapabilities(plan.id, plan.origin === "local" || confirmed ? plan.declared : [], plan.root);
}
