import "server-only";
import { promises as fs } from "fs";
import path from "path";
import { dataDir } from "@/os/data-dir";
import { listInstalledItems, getInstalledItem, itemLinkPath, itemProvenanceKey, RESERVED_ITEM_IDS } from "@/system/items/installed";
import type { InstalledItem } from "@/system/items/installed";
import { applyInstallGrants, declaredCapabilities, planInstallGrants, readCapabilities, writeCapabilities } from "@/system/items/capabilities";
import { writeFileAtomic } from "@/os/atomic-write";
import { pathExists } from "@/os/path-exists";
import { isSafeItemId } from "@/os/item-id";
import { parseJsonOrUndefined } from "@/lib/safe-parse";
import { checkPluginManifest } from "@/lib/bos-plugins/manifest";
import { readJsonFile } from "@/os/json-file";
import { commitAll } from "@/lib/gitfs/store";
import { buildAppDir } from "@/lib/apps/build";
import { assertWithinItemLimits, itemFileText, type ItemFiles } from "@/lib/apps/item-files";
import { itemWriteTarget } from "@/lib/devharness/branch-data-root";
import { marketplaceOfItem } from "@/lib/marketplace/writable";
import { logger } from "@/lib/logging/server-logger";
import { createAppSymlink, removeAppSymlink } from "@/system/marketplace/install/symlinkManager";
import { getItemAppIcon, setLocalItemAppIcon } from "@/lib/marketplace/item-manifest";
import type { AppManifest, AppCapability, AppEventHandlerDeclaration, AppFileHandlerDeclaration, EventEmitDeclaration } from "@/os/types";
import { readDeclarations } from "@/lib/associations/declarations";
import type { ServiceManifest } from "@/core/service/types";

// Installed apps are the `app/` facet of an ITEM (user-specs/002-service-daemons):
// a self-contained folder — `items/<id>/` in one of the user's own marketplaces
// (`dataDir()/user-marketplaces/<m>/`, 071) for an item the user owns, or an item in a marketplace clone — that may bundle any mix of
// app/, services/, plugin/, hooks/, config/, spec/, doc/. "Installed" means the
// item's ONE link `dataDir()/system/<id>` exists (035-install-by-symlink); the
// desktop discovers apps through the shared installed-item scan
// (src/system/items/installed.ts), and /apps/<id>/ serves through the link.
// There is NO central registry and no separate apps repo: uninstall removes the
// link (reinstalling is a Marketplace action); purge deletes an owned item's
// folder from the marketplace it lives in.

const MANIFEST = "app.json";

export type AppStatus = "installed" | "uninstalled";

export interface InstalledApp {
  id: string;
  name: string;
  icon: string;
  createdAt: number;
  /** Item app directory, relative to the item link — e.g. /<id>/app. */
  dir: string;
  /**
   * "installed" apps appear on the desktop (the system/<id> item link exists
   * and resolves). Uninstall removes the link and is final (035) — an owned
   * item's files stay in its marketplace's items/<id>/; purgeItem (src/system/items/uninstall.ts) removes them.
   */
  status: AppStatus;
  /** For built projects: the source entry (e.g. "src/main.tsx") esbuild bundles into dist/. Absent for plain static apps. */
  entry?: string;
  /** BOS SDK capability grants for this app. Absent/empty = plain sandboxed iframe, no BOS API access. */
  capabilities?: AppCapability[];
  /** Provenance (028): "marketplace" apps are untrusted → opaque-origin sandbox. Absent = "local". */
  origin?: "local" | "marketplace";
  /** For marketplace apps: the source marketplace id. */
  marketplaceId?: string;
  /**
   * URL override for plugin-served apps. When set, the app opens at this URL
   * instead of the default /apps/<id>/ path. Used by voiceEngine / integration
   * plugins that serve their app via /api/plugin/<id>/app.
   */
  appUrl?: string;
  /** 034-event-notification-system: UI event handlers declared in app.json. */
  eventHandlers?: AppEventHandlerDeclaration[];
  /** 034-event-notification-system: granted event-namespace prefixes. */
  eventNamespaces?: string[];
  /** 036-file-type-handlers: file types this app can render/edit, from app.json. */
  fileHandlers?: AppFileHandlerDeclaration[];
  /** 086: event types this app emits, and whether it takes opens while running. */
  emits?: EventEmitDeclaration[];
  opensInRunningWindow?: boolean;
}

/** Installed items live as one symlink each under dataDir()/system/ (035). */
const sysAppRoot = () => path.join(dataDir(), "system");
/** Where an item the USER authors is written — `items/<id>` inside one of their
 *  own marketplaces (071), the same shape as any marketplace clone (034). The
 *  marketplace's root is the ONE git repo root every writer commits at — never
 *  the item dir, or git init would create a disconnected repo inside it. */
const authoredItemDir = (id: string, marketplaceRoot: string) => path.join(marketplaceRoot, "items", id);
/** Where an item's app facet is written — inside their own marketplace. */
const authoredAppDir = (id: string, marketplaceRoot: string) => path.join(authoredItemDir(id, marketplaceRoot), "app");
/**
 * Where an INSTALLED app is read from: through its item symlink, so a
 * marketplace-sourced app resolves into that marketplace's clone rather than
 * being expected in one of the user's own marketplaces (035 FR-002).
 */
const itemAppDir = (id: string) => path.join(itemLinkPath(id), "app");
const linkPath = (id: string) => path.join(sysAppRoot(), id);

function slugify(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || `app-${Date.now().toString(36)}`;
}

function toDisplayName(id: string): string {
  return id.split(/[-_]/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");
}

// Choose an appropriate lucide icon name from the app name/spec keywords.
const ICON_RULES: [RegExp, string][] = [
  [/timer|pomodoro|stopwatch/, "Timer"],
  [/clock|time|alarm/, "Clock"],
  [/calc|math/, "Calculator"],
  [/todo|task|checklist/, "ListTodo"],
  [/note|memo|scratch/, "StickyNote"],
  [/calendar|schedule|agenda/, "Calendar"],
  [/music|audio|sound|player/, "Music"],
  [/image|photo|gallery|paint|draw|canvas/, "Image"],
  [/mail|email|inbox/, "Mail"],
  [/chat|message|messenger/, "MessageSquare"],
  [/map|location|geo/, "Map"],
  [/game|play|arcade/, "Gamepad2"],
  [/weather|forecast|cloud/, "Cloud"],
  [/news|feed|rss|article/, "Newspaper"],
  [/doc|documentation|manual|guide|book/, "BookOpen"],
  [/code|editor|terminal|dev/, "Code2"],
  [/file|folder|explorer/, "Folder"],
  [/web|browser|site|url/, "Globe"],
  [/text|writer|word|markdown/, "FileText"],
];

export function pickIcon(name: string, spec = ""): string {
  const hay = `${name} ${spec}`.toLowerCase();
  for (const [re, icon] of ICON_RULES) if (re.test(hay)) return icon;
  return "Puzzle";
}

/** True when the item's app is installed (its system/<id> item link exists
 *  AND resolves — a dangling link, e.g. after a discarded draft, counts as
 *  not installed). */
async function isAppInstalled(id: string): Promise<boolean> {
  return pathExists(linkPath(id));
}

/** Fallback name for items that ship no app.json: their service.json name, or
 *  a prettified id. No service.json falls through; a damaged one throws,
 *  naming it — it is not read as "no name". */
async function fallbackName(id: string): Promise<string> {
  // Through the install link, wherever the item lives.
  const m = (await readJsonFile(path.join(itemLinkPath(id), "services", "service.json"), `${id}/services/service.json`)) as
    | { name?: unknown }
    | undefined;
  if (typeof m?.name === "string" && m.name.trim()) return m.name;
  return toDisplayName(id);
}

/** An item's `app/app.json`: `undefined` when there is none; THROWS, naming it,
 *  when it exists but is damaged. The one reader for the manifest — a damaged
 *  manifest is never "metadata-less" (055 D-5): that let a broken item list
 *  under a guessed name, and a capability grant be decided against "declares
 *  nothing". */
export async function readAppManifest(appDir: string, id: string): Promise<Partial<InstalledApp> | undefined> {
  const label = `${id}/app/${MANIFEST}`;
  const m = await readJsonFile(path.join(appDir, MANIFEST), label);
  if (m === undefined) return undefined;
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error(`${label} is damaged (not an object)`);
  return m as Partial<InstalledApp>;
}

/**
 * An installed app's icon, resolved from the SAME record the install path
 * applies: the item's catalog entry (`marketplace.json` → `items[].app.icon`),
 * which marketplace/client.ts reads to call `installItemApp({ icon })`.
 *
 * This is the fix for "the icon reverts to the default after every restart".
 * An install persists NOTHING (035 FR-001/FR-009) — `installItemApp` writes no
 * file by design, because a marketplace item's content belongs to its (possibly
 * read-only, git-tracked) clone. So the icon it applied only ever existed in
 * the install response, and the next boot read `app/app.json` instead, where
 * `installItem()` had baked in a GUESS (`pickIcon`) at build time. The two
 * records disagreed, and the one the desktop read was the wrong one. Deriving
 * it here, rather than persisting a copy at install time, keeps one record per
 * concept — the same rule that makes provenance derived rather than stored.
 *
 * The item's own `app.json` remains the fallback (an item whose catalog declares
 * no icon), and `pickIcon(name)` the last resort for an item that declares none
 * anywhere.
 */
async function resolveIcon(
  id: string,
  marketplaceId: string | undefined,
  manifest: Partial<InstalledApp>,
  name: string,
): Promise<string> {
  const published = await getItemAppIcon({ id, marketplaceId });
  if (published) return published;
  if (typeof manifest.icon === "string" && manifest.icon.trim()) return manifest.icon;
  return pickIcon(name);
}

/** The app's grants without reading the rest of its record — what its page
 *  route asks on every load. [] when it was never granted anything. A read
 *  never grants: what the app's manifest declares is decided by its install
 *  (src/system/items/capabilities.ts). */
export async function readAppGrants(id: string): Promise<AppCapability[]> {
  return (await readCapabilities(id)) ?? [];
}

export async function readApp(id: string, knownItem?: InstalledItem | null): Promise<InstalledApp | null> {
  const item = knownItem ?? (await getInstalledItem(id));
  const appDir = itemAppDir(id);
  // The app facet exists if the item ships a servable UI: a manifest, a static
  // index.html, or a built dist/.
  const hasManifest = await pathExists(path.join(appDir, MANIFEST));
  const hasHtml = hasManifest
    || (await pathExists(path.join(appDir, "index.html")))
    || (await pathExists(path.join(appDir, "dist", "index.html")));
  if (!hasHtml) return null;

  const m: Partial<InstalledApp> = hasManifest ? ((await readAppManifest(appDir, id)) ?? {}) : {};
  const d = readDeclarations(m as Record<string, unknown>, `${id}/app/${MANIFEST}`);
  const declared = {
    ...(d.eventHandlers.length ? { eventHandlers: d.eventHandlers } : {}),
    ...(d.fileHandlers.length ? { fileHandlers: d.fileHandlers } : {}),
    ...(d.emits.length ? { emits: d.emits } : {}),
    ...(d.opensInRunningWindow ? { opensInRunningWindow: true } : {}),
  };
  const name = typeof m.name === "string" && m.name.trim() ? m.name : await fallbackName(id);
  // Provenance is DERIVED from where the install symlink resolves (035 FR-009),
  // never read back from a file the marketplace controls. Resolved once — the
  // icon lookup has to consult the SAME marketplace the record reports, or the
  // two disagree for an item whose link is gone.
  const marketplaceId = item ? item.marketplaceId : (typeof m.marketplaceId === "string" ? m.marketplaceId : undefined);
  return {
    id,
    name,
    icon: await resolveIcon(id, marketplaceId, m, name),
    createdAt: typeof m.createdAt === "number" ? m.createdAt : 0,
    dir: `/${id}/app`,
    status: (await isAppInstalled(id)) ? "installed" : "uninstalled",
    entry: typeof m.entry === "string" ? m.entry : undefined,
    capabilities: await readCapabilities(id),
    origin: item ? item.origin : (m.origin === "marketplace" ? "marketplace" : undefined),
    marketplaceId,
    appUrl: typeof m.appUrl === "string" ? m.appUrl : undefined,
    eventNamespaces: Array.isArray(m.eventNamespaces) ? (m.eventNamespaces as string[]) : undefined,
    // What the app declares, judged by the one reader (086): an invalid
    // declaration fails the read naming the file and field — it is not dropped.
    ...declared,
  };
}

/** Where, under `/api/plugin/<id>`, the item's plugin serves its app — the
 *  "plugin-served" runtime, declared by app.json's `appUrl` — e.g. `/app`; or
 *  undefined when it serves none. An `appUrl` that is the plugin's whole root,
 *  or another item's, declares none: the answer is the prefix of the app's own
 *  files and must not cover the plugin's other routes. */
export async function pluginServedAppPath(id: string): Promise<string | undefined> {
  const m = await readAppManifest(itemAppDir(id), id);
  const base = `/api/plugin/${id}/`;
  if (typeof m?.appUrl !== "string" || !m.appUrl.startsWith(base)) return undefined;
  const rest = m.appUrl.slice(base.length).replace(/\/+$/, "");
  return rest ? `/${rest}` : undefined;
}

/**
 * The capabilities the item's own `app.json` DECLARES — what the app ASKS for,
 * as opposed to `readApp().capabilities`, which is what BOS has GRANTED
 * (`system/config/<id>/capabilities.json`).
 *
 * Needed by declaration-gated capabilities (040-assistant-broker-capability,
 * ADR-6): `assistant` is grantable only to an app whose manifest requests it, so
 * the grant route has to be able to read the request separately from the grant.
 * Returns [] for an item with no manifest; a DAMAGED manifest throws — a guard
 * read must not fail open (design-heuristics), or a grant would be decided
 * against "declares nothing".
 */
export async function readDeclaredCapabilities(id: string): Promise<AppCapability[]> {
  return declaredCapabilities(await readAppManifest(itemAppDir(id), id));
}

/** Run `fn` for every item, leaving out (and logging, with the cause) any item
 *  it fails for. Deliberate containment: one damaged or unbuildable item must
 *  never empty the dock or Settings → Apps — the same way a broken item link is
 *  already left out of the listings. */
async function settleEachItem<I extends { id: string }, T>(items: I[], fn: (item: I) => Promise<T>, what: string): Promise<T[]> {
  const results = await Promise.allSettled(items.map(fn));
  const settled: T[] = [];
  results.forEach((r, idx) => {
    if (r.status === "fulfilled") settled.push(r.value);
    else logger().error("apps.store", `${what} failed for item ${items[idx].id} — left out of the listing`, r.reason);
  });
  return settled;
}

/** Every installed app-carrying item. */
async function readAll(): Promise<InstalledApp[]> {
  // The ONE shared installed-item scan (035 FR-007): an item is an installed app
  // when it carries an app/ facet. Never scan a marketplace here — "present in my
  // marketplace" and "installed" are different questions, and conflating them is
  // the misconception this whole change removes.
  const items = (await listInstalledItems()).filter((i) => i.facets.app && !i.broken);
  const apps = await settleEachItem(items, (i) => readApp(i.id, i), "reading the app");
  return apps.filter((a): a is InstalledApp => a !== null).sort((a, b) => a.createdAt - b.createdAt);
}

/** What `app.json` actually holds: the app record minus the fields that are
 *  DERIVED at read time — `dir` and `status`, plus `icon`, which is optional
 *  here precisely because a guessed one must never be persisted (see
 *  installItem). */
type AppManifestFile = Omit<InstalledApp, "dir" | "status" | "icon"> & { icon?: string };

async function writeManifest(app: AppManifestFile, marketplaceRoot: string): Promise<void> {
  // Only ever called for apps the user authored (installItem).
  await writeFileAtomic(path.join(authoredAppDir(app.id, marketplaceRoot), MANIFEST), JSON.stringify(app, null, 2));
}

/** Convert an installed app into an OS app manifest (rendered as an iframe). */
export function toManifest(app: InstalledApp): AppManifest {
  return {
    id: app.id,
    name: app.name,
    icon: app.icon,
    defaultWidth: 1000,
    defaultHeight: 700,
    builtin: false,
    kind: "iframe",
    url: app.appUrl ?? `/apps/${app.id}`,
    source: app.dir,
    capabilities: app.capabilities,
    origin: app.origin ?? "local",
    marketplaceId: app.marketplaceId,
    eventHandlers: app.eventHandlers,
    eventNamespaces: app.eventNamespaces,
    fileHandlers: app.fileHandlers,
    emits: app.emits,
    opensInRunningWindow: app.opensInRunningWindow,
  };
}

export async function listInstalledApps(): Promise<InstalledApp[]> {
  return readAll();
}

/** Build an app's dist/ if it has an entry point but hasn't been built yet. */
async function ensureBuilt(app: InstalledApp): Promise<void> {
  if (!app.entry) return;
  const appDir = itemAppDir(app.id);
  if (!(await pathExists(path.join(appDir, "dist", "index.html")))) {
    await buildAppDir(appDir, app.entry, app.name);
  }
}

/** Manifests for the desktop — only currently-installed apps (broken item
 *  symlinks are skipped). */
export async function listInstalledManifests(): Promise<AppManifest[]> {
  const items = (await listInstalledItems()).filter((i) => i.facets.app && !i.broken);
  const apps = await settleEachItem(items, (i) => readApp(i.id, i), "reading the app");
  const installed = apps.filter((a): a is InstalledApp => a !== null && a.status === "installed");
  const built = await settleEachItem(installed, async (app) => (await ensureBuilt(app), app), "building the app");
  return built.sort((a, b) => a.createdAt - b.createdAt).map(toManifest);
}

/** Refuse an item file path that could land outside the item directory:
 *  absolute, or holding a `..` segment (055 FR-013). The JSON install route
 *  passed its `files` keys straight to path.join(itemDir, rel). */
function assertItemRelativePath(rel: string): void {
  const escapes = !rel || path.isAbsolute(rel) || /^[a-zA-Z]:/.test(rel) || rel.split(/[\\/]/).some((seg) => seg === "..");
  if (escapes) throw new Error(`file path "${rel}" leaves the item — item files must be relative paths inside it`);
}

/** True when `files` (item-root-relative paths, e.g. "app/index.html",
 *  "services/service.json") contain at least one facet the shared installed-item
 *  scanner (`src/system/items/installed.ts`) recognizes, OR an app build `entry`
 *  is supplied (which produces an app facet). Mirrors `readFacets()` there. */
function filesHaveARecognizedFacet(files: ItemFiles, entry?: string): boolean {
  if (entry) return true;
  const keys = Object.keys(files);
  return (
    !!files["app/index.html"] ||
    !!files["app/app.json"] ||
    !!files["services/service.json"] ||
    !!files["plugin/bos-plugin.json"] ||
    keys.some((k) => k.startsWith("spec/")) ||
    // A method's own spec folder, marked by its manifest (087: `openspec/`).
    keys.some((k) => /^[^/]+\/spec-store\.json$/.test(k))
  );
}

export interface InstallItemResult {
  /** Manifest for the item's `app/` facet, if it has one. */
  app?: AppManifest;
  /** Manifest for the item's `services/` facet, if it has one — installed and
   *  auto-started the same way a Marketplace-triggered service install is,
   *  EXCEPT on a branch install, where it is validated only (`branch` set). */
  service?: ServiceManifest;
  /** Set when the item landed in a FEATURE BRANCH's data clone rather than in
   *  this process's own root. The item is then NOT installed here: there is no
   *  `system/<id>` symlink in this root, so `/apps/<id>/` cannot serve it and
   *  the desktop must not register or launch it. Callers surface "build the
   *  preview to run it" instead of opening a window that cannot load. */
  branch?: string;
}

/**
 * Install an ITEM from a set of files (the assistant's buildApp / POST
 * /api/apps, /api/apps/build). `files` keys are paths relative to the ITEM
 * ROOT — e.g. "app/index.html", "app/src/main.tsx", "services/service.json",
 * "services/index.js", "config/default.json" — mirroring the on-disk item
 * layout exactly (user-specs/002-service-daemons): an item may bundle any mix
 * of app/, services/, plugin/, hooks/, spec/, config/. The files become that
 * mix of facets under `items/<id>/` in one of the user's marketplaces —
 * committed to that GitFS repo — and the
 * item is installed by ONE symlink at dataDir()/system/<id> (035-install-by-
 * symlink), which the shared scanner then reads to discover every facet.
 *
 * At least one recognized facet (or a build `entry`, which implies an app
 * facet) is required — this is not app-only: a services-only item (a
 * background daemon with no UI) is a fully valid install.
 */
export async function installItem(
  input: {
    name: string;
    icon?: string;
    /** Item-root-relative paths — see the facet examples above. Text or bytes
     *  (055 D-3): bytes are written unchanged. */
    files: ItemFiles;
    /** Built project: source entry relative to the app facet (e.g. "src/main.tsx") esbuild bundles into app/dist/. Only meaningful when the item has an app facet. */
    entry?: string;
    /** The BOS SDK capabilities the app facet declares (its app.json's
     *  `capabilities`). The user's own app is granted them at its install;
     *  absent, what its own app.json declares. */
    capabilities?: AppCapability[];
    /** Provenance (028): "marketplace" → opaque-origin sandbox (app facet only). */
    origin?: "local" | "marketplace";
    marketplaceId?: string;
    /** Explicit item id (marketplace installs use the item's id); default slugified name. */
    id?: string;
  },
  opts?: {
    draft?: boolean;
    /** The active `bos/*` feature branch this install belongs to. On base its
     *  content is redirected into that branch's data clone, so the user can
     *  keep working in base and switch to the preview only to test. */
    branch?: string;
    /** The marketplace the caller MEANS (071) — refused, never redirected,
     *  when the branch writes into another one. */
    marketplaceId?: string;
  },
): Promise<InstallItemResult> {
  // Refused before anything is written: a path that leaves the item, and an
  // item over the limits — the same limits readProjectDir applies while
  // reading, one policy for every caller (app_build, app_install, specs).
  for (const rel of Object.keys(input.files)) assertItemRelativePath(rel);
  assertWithinItemLimits(input.files);
  if (!filesHaveARecognizedFacet(input.files, input.entry)) {
    throw new Error(
      "Provide at least one recognized facet: app/index.html (or entry, for a built app), services/service.json, plugin/bos-plugin.json, or spec/*.",
    );
  }
  const id = input.id ?? slugify(input.name);
  if (!isSafeItemId(id)) {
    throw new Error(`Invalid item id "${id}": must contain only letters, digits, '.', '_', '-', and not be "." or "..".`);
  }
  // WHICH of the user's marketplaces, and under which data root (071). A draft
  // install belongs to a feature branch, whose scope names the marketplace —
  // the one the Supervisor couples (020): it mounts it as a worktree on that
  // branch inside the branch's data clone, and promotes/discards it with the
  // branch's code and specs. `dataRoot` is that clone when this is base, and
  // this process's own root inside a preview (already the branch's clone) or
  // with no Supervisor. So the user stays in BASE for the whole job and only
  // switches to the preview at the end, to test the built candidate.
  //
  // The same call refuses an id that already lives in ANOTHER of the user's
  // marketplaces (FR-011), before anything is written.
  //
  // Every path below derives from `dataRoot` and the marketplace's root rather
  // than dataDir() — item content, the install symlink, seeded config and
  // bundled assets alike — so an install cannot half-land, with content on the
  // branch and its symlink in the live directory.
  const { dataRoot, marketplace } = await itemWriteTarget(id, opts?.draft ? opts.branch : undefined, opts?.marketplaceId);
  const targetsBranch = dataRoot !== dataDir();
  const root = marketplace.root;
  // Write through the item's REAL location (<marketplace>/items/<id>/), never
  // through itemAppDir()/itemLinkPath() — those resolve via dataDir()/system/<id>,
  // which for a BRAND-NEW id doesn't exist yet. Writing there first creates a
  // real directory instead of following a (nonexistent) symlink, and the later
  // createAppSymlink() then fails trying to `rm` a non-empty real directory to
  // replace it — this was a real, live bug for any never-before-installed id.
  const itemDir = authoredItemDir(id, root);
  // Both checks below duplicate what createAppSymlink()/installItemLink() would
  // catch a few lines further down — deliberately, because by then the files
  // are already written and committed. Every caller that WRITES an item
  // (app_install, app_build, createItemSpec) goes through THIS function — a
  // marketplace install writes nothing (it links the clone and calls
  // installItemApp) — so this
  // is the one place that can refuse BEFORE any write, instead of leaving an
  // orphaned, git-committed directory behind that a later failed symlink
  // creation can never clean up (purgeItem() itself refuses on a marketplace-
  // origin mismatch, so such an orphan was otherwise permanent).
  if (RESERVED_ITEM_IDS.has(id)) {
    throw new Error(`"${id}" is a reserved item id — dataDir()/system/${id}/ is used by BOS itself.`);
  }
  // And an id another source's method holds (installItemLink's own check, here
  // before anything is written — see above).
  const { assertItemIdIsNoOtherMethod } = await import("@/lib/specs/method/install");
  await assertItemIdIsNoOtherMethod(id);
  // A service facet's id MUST equal the item id. Checked HERE, from the input
  // map, before anything is written or committed — it used to be checked only
  // after `commitAll`, so a mismatch left a committed, promotable item
  // directory behind with no symlink and no registered service. That orphan is
  // exactly what this preflight exists to prevent, and it happened for real:
  // staged content authored for item `workflows` was installed under the id
  // `workflow-manager`, the commit landed and was promoted, and the install
  // then failed on the id mismatch — leaving a second marketplace entry that
  // could never be installed. The rest of the manifest (schema, entry file)
  // still validates later, since that needs the files on disk.
  const serviceJson = input.files["services/service.json"];
  if (serviceJson) {
    let declaredId: unknown;
    try {
      declaredId = (JSON.parse(itemFileText("services/service.json", serviceJson)) as { id?: unknown }).id;
    } catch (err) {
      throw new Error(`services/service.json is not valid JSON: ${(err as Error).message}`);
    }
    if (declaredId !== id) {
      throw new Error(
        `service.json id "${String(declaredId)}" does not match item id "${id}". ` +
          `A service facet is installed under its item's id — either install this content under id "${String(declaredId)}", ` +
          `or change services/service.json's id to "${id}" (which also changes the service's config and the id its app calls).`,
      );
    }
  }
  // The same preflight for a plugin facet (057 S8): its manifest must name this
  // item, or the committed item could never load — the orphan the service check
  // above exists to prevent.
  const pluginJson = input.files["plugin/bos-plugin.json"];
  if (pluginJson) {
    const declared = parseJsonOrUndefined(itemFileText("plugin/bos-plugin.json", pluginJson));
    if (!declared || typeof declared !== "object") throw new Error(`plugin/bos-plugin.json is not a JSON object`);
    // The one reader's rules (065 D-5) — the id, and the `uses` declarations —
    // so what fails the load fails the install, before anything is written.
    checkPluginManifest(declared, id, "plugin/bos-plugin.json");
  }
  // The app's own manifest is the author's declaration — file handlers, event
  // handlers, a plugin-served `appUrl`, the capabilities it asks for — and the
  // record below is merged INTO it, so it must be one. It used to be replaced
  // wholesale, which dropped every declaration and silently "repaired" a
  // damaged file.
  const appJson = input.files["app/app.json"];
  let authoredApp: Partial<InstalledApp> = {};
  if (appJson) {
    const declared = parseJsonOrUndefined(itemFileText("app/app.json", appJson));
    if (!declared || typeof declared !== "object" || Array.isArray(declared)) throw new Error(`app/app.json is not a JSON object`);
    authoredApp = declared as Partial<InstalledApp>;
  } else {
    // A rebuild sends source files, not app/app.json — the author's file is
    // already on disk (086 FR-002; the Agentic Text Editor lost its file
    // handlers to exactly this). It is what the record is merged INTO, and its
    // createdAt is the app's dock position, not something an update resets.
    authoredApp = (await readAppManifest(path.join(itemDir, "app"), id)) ?? {};
  }
  // What it declares is judged now, before a single file is written (086 FR-009).
  readDeclarations(authoredApp as Record<string, unknown>, "app/app.json");
  const existing = await getInstalledItem(id, dataRoot);
  if (existing) {
    // Compared by PROVENANCE, not absolute path: a branch install targets the
    // branch clone, whose inherited system/<id> symlink still points into base,
    // so an absolute comparison rejected every update to an already-installed
    // item (see itemProvenanceKey).
    const roots = [dataRoot, dataDir()];
    if (itemProvenanceKey(existing.itemPath, roots) !== itemProvenanceKey(itemDir, roots)) {
      throw new Error(`"${id}" is already installed from a different source (${existing.itemPath}). Uninstall it first if you want to install this one instead.`);
    }
  }

  for (const [rel, content] of Object.entries(input.files)) {
    await writeFileAtomic(path.join(itemDir, rel), content);
  }

  const hasApp = !!input.files["app/index.html"] || !!input.files["app/app.json"] || !!input.entry;
  const hasService = !!input.files["services/service.json"];

  // Built project: bundle the source entry into app/dist/ (served instead of the raw files).
  if (input.entry) {
    await buildAppDir(path.join(itemDir, "app"), input.entry, input.name);
  }

  let app: InstalledApp | undefined;
  if (hasApp) {
    // What the installer was told wins; what it was not told, the author's
    // app.json keeps.
    const told = { entry: input.entry, capabilities: input.capabilities, origin: input.origin, marketplaceId: input.marketplaceId };
    const record: AppManifestFile = {
      ...authoredApp,
      id,
      name: input.name,
      // DECLARED icons only. `app.json` used to get `input.icon || pickIcon(name)`,
      // which made a guess indistinguishable from a declaration and then let it
      // permanently shadow the icon the item's catalog entry declares — the
      // reported "icon resets to the default on every restart". A guess belongs
      // at read time (resolveIcon), where it costs nothing and shadows nothing.
      ...(input.icon ? { icon: input.icon } : {}),
      createdAt: authoredApp.createdAt || Date.now(),
      ...Object.fromEntries(Object.entries(told).filter(([, v]) => v !== undefined)),
    };
    await writeManifest(record, root);
    // The catalog entry is what the desktop resolves an icon from, so an
    // explicit icon has to reach it too — otherwise rebuilding an item could
    // never change its icon. A one-field merge into an EXISTING entry only
    // (034 FR-003); a brand-new item has no entry yet and reconcileLocalManifest
    // seeds it from the app.json just written.
    if (input.icon) await setLocalItemAppIcon(root, id, input.icon);
    app = { ...record, icon: input.icon || pickIcon(input.name), dir: `/${id}/app`, status: "installed" };
  }

  await commitAll(root, `install item ${id}${opts?.draft ? " (draft)" : ""}`);
  await createAppSymlink(itemDir, id, dataRoot);

  // Its plugin runs now, in this process, exactly as the next boot would run it
  // (057 FR-005) — unless the item belongs to a feature branch, whose preview
  // boots it. An item that was already installed is an UPDATE: its new code is
  // reloaded, and a failure is recorded on the item, which stays installed (a
  // typo must not uninstall a working item). A FRESH install whose plugin
  // cannot load is not installed: the link comes back out; the committed files
  // stay, as the user's own item, so a fixed rebuild with the same id installs.
  if (input.files["plugin/bos-plugin.json"] && !targetsBranch) {
    const { loadItemPlugin, reloadItemPlugin } = await import("@/lib/bos-plugins/loader");
    if (existing) {
      await reloadItemPlugin(id);
    } else {
      try {
        await loadItemPlugin(id);
      } catch (err) {
        await removeAppSymlink(id);
        throw err;
      }
    }
  }

  // Its grants, decided now — not on a later read (035). The user's own app is
  // granted what it declares; an update keeps the grants the user set.
  if (app) {
    await applyInstallGrants(await planInstallGrants({ id, declared: declaredCapabilities(app), origin: "local", fresh: !existing, root: dataRoot }), false);
  }

  let service: ServiceManifest | undefined;
  if (hasService) {
    // Reuses the exact same validate/register/auto-start flow a Marketplace
    // service install goes through. installItemLink() inside is idempotent, so
    // re-symlinking here (already done via createAppSymlink above) is harmless.
    if (targetsBranch) {
      // Validate the manifest so a broken service still fails the install
      // immediately, but do NOT register or start it in THIS process: the
      // content belongs to a feature branch, and it is that branch's PREVIEW
      // that must run it. The preview's own boot does exactly that
      // (instrumentation.ts's startAll over its own data root), so registering
      // it here would run a preview's service inside base, against a registry
      // and ports that base is live-serving from.
      const { readServiceManifest, validateManifest } = await import("@/core/service/manifestValidator");
      const servicesDir = path.join(itemDir, "services");
      const manifest = await readServiceManifest(servicesDir);
      if (manifest.id !== id) {
        throw new Error(`service.json id "${manifest.id}" does not match item id "${id}"`);
      }
      const result = await validateManifest(manifest, servicesDir);
      if (!result.valid) {
        throw new Error(`Invalid service manifest for "${id}": ${result.errors.join("; ")}`);
      }
      service = manifest;
      logger().info("apps.store", "service validated but not started: belongs to a feature branch, its preview will start it", { id, branch: opts?.branch });
    } else {
      const { installService } = await import("@/system/marketplace/install/serviceInstaller");
      service = await installService(itemDir, id);
    }
  }

  return { app: app ? toManifest(app) : undefined, service, ...(targetsBranch ? { branch: opts?.branch } : {}) };
}

/**
 * Register the app facet of an ALREADY-INSTALLED item and return its manifest.
 *
 * Writes nothing and creates no symlink (035 FR-001/FR-009): the caller has
 * already linked the item at `dataDir()/system/<id>`, wherever it actually lives,
 * and `app.json` belongs to whoever authored the item. Provenance is derived from
 * the link, so there is nothing for BOS to persist.
 *
 * An earlier revision wrote `app.json` into the user's own marketplace and
 * linked THERE — which both created content in the user's own marketplace for
 * someone else's app, and collided with the correct link pointing at the
 * marketplace clone.
 */
export async function installItemApp(
  id: string,
  meta?: { name?: string; icon?: string; origin?: "local" | "marketplace"; marketplaceId?: string; appUrl?: string },
): Promise<AppManifest> {
  const isPluginServed = !!meta?.appUrl;
  if (!isPluginServed) {
    const appDir = itemAppDir(id);
    if (!(await pathExists(path.join(appDir, "index.html"))) && !(await pathExists(path.join(appDir, "dist", "index.html")))) {
      throw new Error(`Item "${id}" has no app/index.html to install.`);
    }
  }
  const existing = await readApp(id);
  const app: InstalledApp = {
    id,
    name: meta?.name ?? existing?.name ?? toDisplayName(id),
    icon: meta?.icon ?? existing?.icon ?? pickIcon(meta?.name ?? id),
    createdAt: existing?.createdAt || Date.now(),
    dir: `/${id}/app`,
    status: "installed",
    entry: existing?.entry,
    capabilities: existing?.capabilities,
    origin: meta?.origin === "marketplace" ? "marketplace" : existing?.origin,
    marketplaceId: meta?.marketplaceId ?? existing?.marketplaceId,
    appUrl: meta?.appUrl ?? existing?.appUrl,
  };
  // No write, no symlink — see the note above.
  return toManifest(app);
}

/**
 * Update the capability grants for an installed app.
 *
 * Grants are BOS-owned state at `system/config/<id>/capabilities.json` (035),
 * never the item's `app.json`. A grant is something BOS gives, not something an
 * item claims — and for a marketplace item `app.json` sits in a read-only clone
 * where a grant could silently widen itself on the next `git pull`. Storing them
 * BOS-side also means this works identically for marketplace and authored apps.
 */
export async function setAppCapabilities(id: string, capabilities: AppCapability[]): Promise<AppManifest | undefined> {
  const app = await readApp(id);
  if (!app) return undefined;
  await writeCapabilities(id, capabilities);
  return toManifest({ ...app, capabilities });
}

/** Permanently delete the user's own (authored) item's folder and commit the
 *  deletion — the purge's one step of its own, run by purgeItem
 *  (src/system/items/uninstall.ts) after the item was uninstalled. */
export async function deleteAuthoredItem(id: string): Promise<void> {
  // The marketplace it lives in — derived, since an id names one item across
  // the user's marketplaces (071). Absent everywhere is a no-op: there is
  // nothing to purge.
  const marketplace = await marketplaceOfItem(id);
  if (!marketplace) return;
  await fs.rm(authoredItemDir(id, marketplace.root), { recursive: true, force: true });
  await commitAll(marketplace.root, `purge app ${id}`);
}
