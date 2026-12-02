import "server-only";
import { itemSpecFolder } from "@/system/items/spec-folder";
import { execFile as exec } from "@/lib/process";
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import { dataDir } from "@/os/data-dir";
import { writeFileAtomic } from "@/os/atomic-write";
import { commitAll } from "@/lib/gitfs/store";
import { ITEM_STORE_PREFIX } from "@/lib/specs/item-stores";
import { installItemApp, readAppManifest } from "@/lib/apps/store";
import { logger } from "@/lib/logging/server-logger";
import { classifyFileBytes, type ItemFiles } from "@/lib/apps/item-files";
import { parseFrontmatter, asString } from "@/lib/agent/subagents/markdown";
import { installService } from "@/system/marketplace/install/serviceInstaller";
import type { AppManifest } from "@/os/types";
import { parseJson, readJsonFile } from "@/os/json-file";
import { pathExists } from "@/os/path-exists";
import { isSafeItemId } from "@/os/item-id";
import { CONFIGURED_REMOTE_PROTOCOLS } from "@/lib/gitops/remote-policy";
import { listWritableMarketplaces, WRITABLE_DIR } from "./writable";
import { escapingLinks } from "./clone-links";
import { isPathInside } from "@/os/path-jail";
import { readPluginManifestAt } from "@/lib/bos-plugins/manifest";
import { updateHostedItems } from "@/system/items/update";
import { canAdvanceToConsent, commitAt, consentedCommit, type ConsentAnswer } from "@/system/items/consent-commit";
import { enqueuePerKey } from "@/lib/agent/write-queue";
import { noItemUpdate, type ItemUpdateResult } from "@/system/items/update-summary";
import { declaredItemName, titleCaseItemId } from "@/lib/marketplace/item-manifest";
import {
  validateManifest,
  validateMarketplaceUrl,
  relPathOk,
  type MarketplaceManifest,
  type MarketplaceItem,
  type MarketplaceItemApp,
  type MarketplaceItemSpec,
  type RegisteredMarketplace,
} from "./schema";

// Marketplace client (028): register remote git repos, sync them, and either
// ADOPT a spec (fork into the user spec store) or install/run an app. Untrusted
// input — every git URL is allowlisted and every marketplace.json validated
// before use, and git runs via execFile (no shell) so a hostile URL can't inject
// a command.

const COMPONENT = "marketplace";

// Two kinds of source share this module and one id namespace (071 FR-012):
//   - the user's OWN marketplaces, `user-marketplaces/<id>/` (writable.ts) —
//     same manifest shape, same install ops, no git clone involved here;
//   - REGISTERED marketplaces, read-only clones at `marketplace/<id>/`.
// `sourceOf()` says which an id is; every install* function downstream
// (adoptSpec/installSkill/installMarketplaceItem) goes through it and
// readManifest, and works against either unmodified.

const clonesDir = () => path.join(dataDir(), "marketplace");
const configFile = () => path.join(dataDir(), "config", "marketplaces.json");
/** A registered (read-only) marketplace's clone. Only ever called with an id
 *  that is a safe path segment: a catalog's validated id at add time, or one
 *  that passed `sourceOf`. */
const cloneDir = (id: string) => path.join(clonesDir(), id);

function withCloneOperation<T>(id: string, operation: () => Promise<T>): Promise<T> {
  return enqueuePerKey(`marketplace:${dataDir()}:${id}`, operation);
}

/**
 * Where marketplace `id` lives, and whether it is one of the user's own — THE
 * gate for every op that names a marketplace by id (remove, sync, adopt, every
 * install). The id comes from a request body and becomes a path segment
 * (`marketplace/<id>`), and `path.join` collapses `..` rather than jailing it:
 * unchecked, `remove` of `../vfs` deleted the VFS and `sync` ran git in any
 * repository the path named. So an id that is not a safe item id is refused
 * before any path is built, and one that is neither the user's own marketplace
 * nor registered in `marketplaces.json` is refused too — a clone directory
 * nobody registered is not a marketplace.
 */
async function sourceOf(id: string): Promise<{ root: string; writable: boolean }> {
  if (!isSafeItemId(id)) throw new Error(`Refused marketplace id "${id}": not a valid marketplace id.`);
  const own = (await listWritableMarketplaces()).find((m) => m.id === id);
  if (own) return { root: own.root, writable: true };
  if (!(await readConfig()).some((m) => m.id === id)) throw new Error(`Marketplace "${id}" is not registered.`);
  return { root: cloneDir(id), writable: false };
}
const MANIFEST = "marketplace.json";

// Claude plugin format constants (US-6).
const CLAUDE_SKILLS_INDEX = "skills_index.json";
const CLAUDE_PLUGIN_JSON = path.join(".claude-plugin", "plugin.json");
// Anthropic agent-skills format: .claude-plugin/marketplace.json with plugins[].skills[] paths.
const ANTHROPIC_MARKETPLACE_JSON = path.join(".claude-plugin", "marketplace.json");

async function isClaudePlugin(dir: string): Promise<boolean> {
  return pathExists(path.join(dir, CLAUDE_SKILLS_INDEX));
}

async function isAnthropicPlugin(dir: string): Promise<boolean> {
  return pathExists(path.join(dir, ANTHROPIC_MARKETPLACE_JSON));
}

/** Extract a single-line field value from YAML frontmatter (--- ... ---).
 *  Surrounding quotes are stripped — YAML `description: "Foo."` means Foo. */
function extractFrontmatter(content: string, field: string): string | undefined {
  const fm = content.match(/^---\n([\s\S]*?)\n---/)?.[1];
  if (!fm) return undefined;
  const value = fm.match(new RegExp(`^${field}:\\s*(.+)$`, "m"))?.[1]?.trim();
  return value?.replace(/^(["'])(.*)\1$/, "$2");
}

/** Write a catalog BOS converted from a Claude-format repository into its
 *  clone — after the ONE validation every catalog passes (`validateManifest`):
 *  converted is not trusted, and an id or path it carries becomes a path
 *  segment exactly as a native catalog's does. Atomically, like every write
 *  under data/: the clone's files may be hardlinked into a DataFS clone. */
async function writeConvertedCatalog(dir: string, converted: MarketplaceManifest, from: string): Promise<MarketplaceManifest> {
  let manifest: MarketplaceManifest;
  try {
    manifest = validateManifest(converted);
  } catch (err) {
    throw new Error(`The catalog converted from ${from} is not valid: ${(err as Error).message}`, { cause: err });
  }
  await writeFileAtomic(path.join(dir, MANIFEST), JSON.stringify(manifest, null, 2));
  return manifest;
}

/** Read the Claude skills_index.json + plugin.json and write a synthesized marketplace.json. */
async function convertClaudePlugin(dir: string): Promise<MarketplaceManifest> {
  const indexRaw = await fs.readFile(path.join(dir, CLAUDE_SKILLS_INDEX), "utf8");
  const indexParsed = parseJson(indexRaw, CLAUDE_SKILLS_INDEX) as Record<string, unknown>;
  // skills_index.json is { version, generated, skills: [...] }, not a bare array.
  const index = (Array.isArray(indexParsed.skills) ? indexParsed.skills : Array.isArray(indexParsed) ? indexParsed : []) as Array<Record<string, unknown>>;

  // Optional: a repo without one is converted without it. One that exists but
  // is damaged is an error naming the file.
  const pluginJson = path.join(dir, CLAUDE_PLUGIN_JSON);
  const pluginMeta = ((await readJsonFile(pluginJson, `plugin manifest ${pluginJson}`)) ?? {}) as Record<string, unknown>;

  const rawId = typeof pluginMeta.name === "string" ? pluginMeta.name : "claude-plugin";
  const id = rawId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const name = titleCaseItemId(rawId);
  const version = typeof pluginMeta.version === "string" ? pluginMeta.version : "0.0.0";

  const items: MarketplaceManifest["items"] = index
    .filter((entry) => typeof entry.name === "string")
    .map((entry) => {
      const skillName = entry.name as string;
      return {
        id: skillName,
        name: titleCaseItemId(skillName),
        description: typeof entry.description === "string" ? entry.description : "",
        tags: Array.isArray(entry.tags)
          ? (entry.tags as unknown[]).filter((t): t is string => typeof t === "string")
          : undefined,
        skill: {
          path: `skills/${skillName}`,
          version: typeof entry.version === "string" ? entry.version : "0.0.0",
        },
      };
    });

  const manifest = await writeConvertedCatalog(dir, { id, name, version, items }, CLAUDE_SKILLS_INDEX);
  logger().debug(COMPONENT, "synthesized marketplace.json from Claude plugin", { id, skills: items.length });
  return manifest;
}

/**
 * Anthropic / Claude Code plugin-marketplace format: .claude-plugin/
 * marketplace.json with { name, metadata?: { version }, plugins: [...] }.
 * A plugin entry may list its skills explicitly (`skills: ["./skills/name"]`),
 * but in that format `skills` is OPTIONAL — omitted means "auto-discover every
 * <source>/skills/<name>/SKILL.md" (the common case: obra/superpowers ships 15
 * skills and no `skills` array). Versions live on the plugin entry when there
 * is no top-level metadata. Flattens all plugins' skills, reads each SKILL.md
 * for its description, and writes a synthesized marketplace.json.
 */
async function convertAnthropicPlugin(dir: string): Promise<MarketplaceManifest> {
  const raw = await fs.readFile(path.join(dir, ANTHROPIC_MARKETPLACE_JSON), "utf8");
  const meta = parseJson(raw, ANTHROPIC_MARKETPLACE_JSON) as Record<string, unknown>;

  const rawId = typeof meta.name === "string" ? meta.name : "anthropic-skills";
  const id = rawId.replace(/[^a-zA-Z0-9._-]/g, "-");
  const name = titleCaseItemId(rawId);
  const metaObj = meta.metadata && typeof meta.metadata === "object" ? meta.metadata as Record<string, unknown> : {};
  const plugins = Array.isArray(meta.plugins) ? (meta.plugins as Array<Record<string, unknown>>) : [];
  const firstPluginVersion = plugins.map((p) => p.version).find((v) => typeof v === "string") as string | undefined;
  const version = typeof metaObj.version === "string" ? metaObj.version : firstPluginVersion ?? "0.0.0";

  // Flatten skill paths from all plugins, dedup by id.
  const seen = new Set<string>();
  const skillPaths: Array<{ id: string; relPath: string; version: string }> = [];
  const push = (relPath: string, skillVersion: string) => {
    const skillId = path.basename(relPath);
    if (seen.has(skillId)) return;
    seen.add(skillId);
    skillPaths.push({ id: skillId, relPath, version: skillVersion });
  };
  for (const plugin of plugins) {
    const pluginVersion = typeof plugin.version === "string" ? plugin.version : version;

    if (Array.isArray(plugin.skills)) {
      // Explicit list — the publisher curated it, so it is authoritative even
      // when more skill folders exist on disk.
      for (const ref of plugin.skills as unknown[]) {
        if (typeof ref !== "string") continue;
        const rel = ref.replace(/^\.\//, ""); // "./skills/foo" → "skills/foo"
        // Checked BEFORE its SKILL.md is read below: an unchecked `../x` read
        // a file outside the repository into the catalog.
        if (!relPathOk(rel)) {
          throw new Error(`${ANTHROPIC_MARKETPLACE_JSON}: plugin "${String(plugin.name)}" lists the skill path "${ref}", which leaves the repository.`);
        }
        push(rel, pluginVersion);
      }
      continue;
    }

    // No `skills` array → auto-discover from <source>/skills/*/SKILL.md.
    // Only a local relative source can be scanned; an object source points at
    // another repo entirely, and a traversal source must never leave the clone.
    if (typeof plugin.source !== "string") {
      if (plugin.source != null)
        logger().debug(COMPONENT, "skipping plugin with non-local source", { plugin: plugin.name });
      continue;
    }
    const rel = plugin.source.replace(/^\.\//, "").replace(/\/+$/, ""); // "./" → "", "./plugins/x/" → "plugins/x"
    if (rel !== "" && !relPathOk(rel)) {
      logger().warn(COMPONENT, "skipping plugin with unsafe source path", { plugin: plugin.name, source: plugin.source });
      continue;
    }
    const skillsRoot = rel ? `${rel}/skills` : "skills";
    let entries: Dirent[];
    try {
      entries = await fs.readdir(path.join(dir, skillsRoot), { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue; // plugin ships no skills — fine
      throw err;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!(await pathExists(path.join(dir, skillsRoot, entry.name, "SKILL.md")))) continue;
      push(`${skillsRoot}/${entry.name}`, pluginVersion);
    }
  }

  const items: MarketplaceManifest["items"] = await Promise.all(
    skillPaths.map(async ({ id: skillId, relPath, version: skillVersion }) => {
      let description = "";
      try {
        const skillMd = await fs.readFile(path.join(dir, relPath, "SKILL.md"), "utf8");
        description = extractFrontmatter(skillMd, "description") ?? "";
      } catch (err) {
        // A skill without a SKILL.md just has no description.
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
      return {
        id: skillId,
        name: titleCaseItemId(skillId),
        description,
        skill: { path: relPath, version: skillVersion },
      };
    }),
  );

  const manifest = await writeConvertedCatalog(dir, { id, name, version, items }, ANTHROPIC_MARKETPLACE_JSON);
  logger().debug(COMPONENT, "synthesized marketplace.json from Anthropic skills plugin", { id, skills: items.length });
  return manifest;
}

async function git(args: string[], cwd?: string, allowProtocols?: string): Promise<void> {
  await gitOut(args, cwd, allowProtocols);
}

/** GIT_ALLOW_PROTOCOL overrides every `protocol.*.allow` in git config, so a
 *  marketplace's remote can never run `ext::` or a remote helper, whatever
 *  validateMarketplaceUrl let through (defence in depth; the same set BOS's
 *  other git runs use, src/lib/gitops/remote-policy.ts). */
async function gitOut(args: string[], cwd?: string, allowProtocols = CONFIGURED_REMOTE_PROTOCOLS): Promise<string> {
  const { stdout } = await exec("git", args, {
    cwd,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, GIT_ALLOW_PROTOCOL: allowProtocols },
  });
  return String(stdout);
}

/** The registered marketplaces; none when the file does not exist yet. A
 *  damaged file throws — every writer here is load → change → write, so
 *  reading it as "none registered" would replace the whole list. */
async function readConfig(): Promise<RegisteredMarketplace[]> {
  const parsed = await readJsonFile(configFile());
  if (parsed === undefined) return [];
  if (!Array.isArray(parsed)) throw new Error(`${configFile()} is damaged: expected a list of marketplaces`);
  return parsed as RegisteredMarketplace[];
}

async function writeConfig(list: RegisteredMarketplace[]): Promise<void> {
  await writeFileAtomic(configFile(), JSON.stringify(list, null, 2));
}

/**
 * Scan a marketplace's items/ (one of the user's own) and infer an item entry per directory — a
 * `services/service.json` makes it a `services` entry, an `app/index.html` an
 * `app` entry (the same item can be both, e.g. the Terminal reference item), a
 * non-empty `spec/` a `spec` entry. This preserves auto-discovery: dropping a
 * folder into items/ makes it installable without editing the manifest.
 *
 * Inference is INTENTIONALLY limited to what disk can tell us. Curated fields
 * (tags, icons, hand-written descriptions, non-standard entrypoints like
 * `items/x/app/dist`, and plugin facets such as voiceEngine) exist only in the
 * manifest and MUST survive — see reconcileLocalManifest (034 FR-003).
 */
/** A JSON file met while scanning a marketplace of the user's, or null when it is absent. One
 *  that cannot be read or parsed (a half-written app.json) must not abort the
 *  whole catalog, so it is also null — but logged, naming the file. */
async function readScannedJson(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    return ((await readJsonFile(filePath)) as Record<string, unknown> | undefined) ?? null;
  } catch (err) {
    logger().warn(COMPONENT, `skipping ${filePath} while scanning a marketplace: ${(err as Error).message}`);
    return null;
  }
}

/** A directory's entries, or none when it does not exist. */
async function readdirIfExists(dir: string): Promise<Dirent[]> {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw err;
  }
}

/** Whether an entry still offers anything installable. The schema requires at
 *  least one facet, so an entry that has lost them all describes nothing and is
 *  the only case in which a declared entry may be pruned. */
function hasAnyFacet(item: MarketplaceItem): boolean {
  // `method` belongs here: 045 FR-012a made it an INSTALLABLE facet — the
  // Marketplace's Install button is gated on `item.method` — so an entry
  // carrying only a method describes something real.
  //
  // Omitting it did exactly what the comment above warns about. A method-ONLY
  // pack (the first one being OpenSpec; BMAD survived because it also declares
  // an `integration`) was judged to describe nothing, PRUNED from the user's own
  // repo, and then re-added as a stub synthesised from the disk scan — losing
  // its name, description, tags and the whole `method` block, and COMMITTED.
  // The scanner does not emit `method`, which is precisely why its silence must
  // not be treated as evidence that a declared entry is stale.
  return Boolean(item.app || item.spec || item.skill || item.serverPlugin || item.services || item.integration || item.voiceEngine || item.method);
}

/**
 * Top-level `skills/<name>/` folders in the user's own marketplace, as catalog
 * items carrying a `skill` facet — the same shape the Claude/Anthropic
 * synthesizers emit (see synthesizeFromClaudePlugin above).
 *
 * 034 (marketplace parity) says the user's marketplace has the same layout as any
 * marketplace clone, and a CLONE's skills are catalogued. The local scan only
 * ever walked `items/`, so skills sitting in its `skills/` existed on
 * disk, were git-tracked, and were completely invisible in the Marketplace —
 * they could never be installed from it. Items and skills are siblings in the
 * repo layout, so both are scanned.
 */
async function scanLocalSkills(marketplaceRoot: string, existingIds: Set<string>): Promise<MarketplaceItem[]> {
  const root = path.join(marketplaceRoot, "skills");
  const entries = await readdirIfExists(root);
  const items: MarketplaceItem[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    // A skill folder IS its SKILL.md — anything else is not installable, so
    // advertising it would be a false offer (same rule as `gone()` below).
    const skillFile = path.join(root, id, "SKILL.md");
    if (!(await pathExists(skillFile))) continue;
    // The flat `items` array is keyed by id; an item of the same name wins,
    // since it is the richer facet set. Skipping is loud rather than silent
    // because the collision means the repo has two things claiming one id.
    if (existingIds.has(id)) {
      logger().warn(COMPONENT, "skipping local skill: id already taken by an item", { id });
      continue;
    }

    let name = titleCaseItemId(id);
    let description = "";
    let version = "0.0.0";
    try {
      const raw = await fs.readFile(skillFile, "utf8");
      const { meta } = parseFrontmatter(raw);
      if (asString(meta.name)) name = asString(meta.name) as string;
      if (asString(meta.description)) description = asString(meta.description) as string;
      // parseFrontmatter flattens to string values and does not descend into a
      // nested `metadata:` block, which is where these skills carry their
      // version — so read it off the front-matter text directly rather than
      // pretending the parser nests. Top-level `version:` wins if present.
      const top = asString(meta.version);
      const nested = /^\s*version:\s*["']?([^"'\s]+)/m.exec(raw.split(/^---$/m)[1] ?? "");
      const v = top || nested?.[1];
      if (v) version = v;
    } catch (err) {
      // Malformed front-matter still leaves an installable skill folder, so it
      // is catalogued with derived defaults rather than dropped — but say so.
      logger().warn(COMPONENT, "local skill front-matter unreadable; using derived name", { id, err: String(err) });
    }

    items.push({ id, name, description, skill: { path: path.posix.join("skills", id), version } });
  }
  return items;
}

async function scanLocalItems(marketplaceRoot: string): Promise<MarketplaceItem[]> {
  const root = path.join(marketplaceRoot, "items");
  const entries = await readdirIfExists(root);
  const items: MarketplaceItem[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const id = entry.name;
    const itemDir = path.join(root, id);

    const name = (await declaredItemName(itemDir)) ?? titleCaseItemId(id);
    let description = "";
    let version = "0.0.0";

    let services: MarketplaceItem["services"];
    const serviceManifestPath = path.join(itemDir, "services", "service.json");
    // Malformed service.json → no services entry (logged); app/spec are still considered below.
    const serviceManifest = await readScannedJson(serviceManifestPath);
    if (serviceManifest) {
      if (typeof serviceManifest.description === "string") description = serviceManifest.description;
      if (typeof serviceManifest.version === "string") version = serviceManifest.version;
      services = { entrypoint: path.posix.join("items", id), version };
    }

    // Local items install with origin "local" (same-origin iframe), so an
    // app/ facet is always exposable — no opaque-origin caveats apply here.
    //
    // Two shapes count as an app. `app/index.html` is a plain iframe app. But an
    // `app/app.json` with no index.html is a PLUGIN-SERVED app: BOS registered
    // the app and it is served from /api/plugin/<id>/app, so the item directory
    // legitimately holds only the manifest. Keying on index.html alone made such
    // an item invisible in its own marketplace even while installed and running.
    let app: MarketplaceItemApp | undefined;
    const appManifest = await readScannedJson(path.join(itemDir, "app", "app.json"));
    const hasIndexHtml = await pathExists(path.join(itemDir, "app", "index.html"));
    if (appManifest || hasIndexHtml) {
      const icon = typeof appManifest?.icon === "string" ? appManifest.icon : undefined;
      app = {
        entrypoint: `items/${id}/app`,
        // An appUrl in the manifest means the app is served by a plugin, not from
        // files under app/.
        runtime: typeof appManifest?.appUrl === "string" ? "plugin-served" : "iframe",
        version,
        ...(icon ? { icon } : {}),
      };
    }

    let spec: MarketplaceItemSpec | undefined;
    // `spec/`, or the item's method's own folder (087).
    const specFolder = await itemSpecFolder(itemDir);
    if ((await readdirIfExists(path.join(itemDir, specFolder))).length > 0) {
      spec = { path: `items/${id}/${specFolder}`, version };
    }

    // A plugin/ facet makes an item real even with nothing else in it (an engine
    // or integration with no UI of its own). The scan does NOT decide which KIND
    // of plugin it is — voiceEngine vs integration vs serverPlugin is a curated
    // claim in the manifest, not something to infer from a directory. Recognising
    // the shape is enough to keep such an item from being pruned as unrecognised.
    const hasPlugin = await pathExists(path.join(itemDir, "plugin", "bos-plugin.json"));

    if (!services && !app && !spec && !hasPlugin) continue; // not a recognised item shape

    items.push({ id, name, description, app, spec, services });
  }

  return items;
}

/**
 * Reconcile one of the user's marketplaces' marketplace.json against its items/ and return it.
 *
 * MERGE, never regenerate (034 FR-003). A scan cannot reproduce curated
 * metadata — tags, icons, hand-written descriptions, non-standard entrypoints
 * (`items/lunar-lander/app/dist`), or plugin facets (`runtime: "plugin-served"`,
 * `voiceEngine.engineId`). Regenerating would strip a curated marketplace to a
 * skeleton and commit that, which is exactly what must not happen when the user
 * adds a real published marketplace as one of their own.
 *
 * Writes + commits ONLY when something actually changed, so reading the catalog
 * never dirties a repo the user may be tracking against a remote (034 FR-004).
 */
/** The facet keys an entry can carry. Listed once so "fill in what appeared"
 *  and the per-facet liveness checks above cannot drift apart. */
const FACET_KEYS = ["app", "spec", "services", "skill", "serverPlugin", "voiceEngine"] as const;

/** The manifest an own marketplace starts with — at "Create new", and when
 *  reconciliation finds none. ONE definition: a second copy once lacked
 *  `version`, so every new empty marketplace was listed with an error and no
 *  items. Named after the id the user gave it — not `<username>-marketplace`
 *  (034's single-marketplace default), which would give two such marketplaces
 *  one manifest id (071). */
export function emptyOwnManifest(marketplaceId: string): MarketplaceManifest {
  return { id: marketplaceId, name: marketplaceId, version: "1.0.0", description: "My own apps, services and plugins.", items: [] };
}

async function reconcileLocalManifest(root: string, marketplaceId: string): Promise<MarketplaceManifest> {
  const manifestPath = path.join(root, MANIFEST);

  let existing: MarketplaceManifest | null = null;
  let raw: string | null = null;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  if (raw !== null) {
    // A malformed manifest is the user's curated content — surface it, never
    // silently overwrite it.
    try {
      existing = validateManifest(JSON.parse(raw));
    } catch (err) {
      throw new Error(
        `${manifestPath} is not a valid marketplace manifest: ${(err as Error).message}. ` +
        `Fix or delete the file — BOS will not overwrite it.`,
      );
    }
  }

  const scannedItems = await scanLocalItems(root);
  // Skills are siblings of items in the repo layout, so both feed the manifest.
  const scanned = [...scannedItems, ...(await scanLocalSkills(root, new Set(scannedItems.map((i) => i.id))))];

  // Repair entrypoints left behind by the pre-034 flat layout. A manifest
  // written before items/ existed declares `terminal/app`; the directory now
  // lives at `items/terminal/app`, so the declared path resolves to nothing and
  // installing from the local marketplace fails. Rewriting it is completing the
  // move (the same job as re-pointing the installed-state symlinks), not
  // overriding curation — it only ever fires when the declared path is absent
  // AND the items/-prefixed one exists.
  const repairPath = async (rel: string): Promise<string> => {
    if (rel.startsWith("items/")) return rel;
    if (await pathExists(path.join(root, rel))) return rel;
    const prefixed = path.posix.join("items", rel);
    return (await pathExists(path.join(root, prefixed))) ? prefixed : rel;
  };
  // A facet whose files are gone is a false advertisement: the catalog offers an
  // app (or spec, or service) that cannot be installed. Dropping it is the same
  // judgement as pruning an item whose directory is gone — the manifest describes
  // what is in the repo, and a declaration is not curation once it stops being
  // true. Only ever fires when the declared path is absent AFTER repair, so a
  // non-standard-but-real entrypoint is untouched.
  const gone = async (rel: string): Promise<boolean> => !(await pathExists(path.join(root, rel)));

  const repairItem = async (item: MarketplaceItem): Promise<MarketplaceItem> => {
    const next: MarketplaceItem = { ...item };
    if (next.app) {
      // Every app facet has an app/ directory: files for an iframe app, or just
      // app.json for a plugin-served one (that manifest is what makes it an app).
      const entrypoint = await repairPath(next.app.entrypoint);
      if (await gone(entrypoint)) delete next.app; else next.app = { ...next.app, entrypoint };
    }
    if (next.spec) {
      const p = await repairPath(next.spec.path);
      if (await gone(p)) delete next.spec; else next.spec = { ...next.spec, path: p };
    }
    if (next.services) {
      const entrypoint = await repairPath(next.services.entrypoint);
      if (await gone(entrypoint)) delete next.services; else next.services = { ...next.services, entrypoint };
    }
    if (next.skill) {
      const p = await repairPath(next.skill.path);
      if (await gone(p)) delete next.skill; else next.skill = { ...next.skill, path: p };
    }
    if (next.serverPlugin) {
      const entrypoint = await repairPath(next.serverPlugin.entrypoint);
      if (await gone(entrypoint)) delete next.serverPlugin; else next.serverPlugin = { ...next.serverPlugin, entrypoint };
    }
    if (next.voiceEngine) {
      const entrypoint = await repairPath(next.voiceEngine.entrypoint);
      if (await gone(entrypoint)) delete next.voiceEngine; else next.voiceEngine = { ...next.voiceEngine, entrypoint };
    }
    return next;
  };

  const base: MarketplaceManifest = existing ?? emptyOwnManifest(marketplaceId);

  // Keep declared entries in their existing order, dropping only those whose
  // content is actually GONE FROM DISK. Then append newly discovered items.
  //
  // The rule used to be "keep only ids the scanner rediscovered", which made
  // curation hostage to the scanner's blind spots: the scan walks `items/` and
  // emits app/spec/services only — it deliberately does not decide plugin kind,
  // and (until scanLocalSkills) knew nothing about `skills/`. So every curated
  // entry whose content lives outside `items/<id>/` was silently deleted. That
  // is not hypothetical: on 2026-08-25 BOS committed "sync marketplace manifest
  // (21 removed)" against the user's own repo, destroying all 21 curated skill
  // entries. They stayed visible only because a separate registered clone still
  // served them, and vanished the moment that clone was unregistered.
  //
  // 034 FR-004 says this manifest is maintained by MERGE ONLY, never by
  // regeneration — so liveness is judged per declared facet (repairItem already
  // drops each facet whose path is gone) and an entry is pruned only once
  // nothing installable is left in it. A facet the scanner cannot produce is no
  // longer evidence that the entry is stale.
  const repaired = await Promise.all(base.items.map(repairItem));

  // A facet that APPEARED is as much a false catalog as one that vanished.
  // repairItem drops a declared facet whose files are gone — "a facet whose
  // files are gone is a false advertisement" — but the inverse went unhandled:
  // an item already in the manifest was never re-examined against the scan, so
  // a facet added after the entry was first written stayed uncatalogued
  // forever. The OKF Knowledge Base was catalogued while services-only; its
  // redesign added a built app/ facet, and because the entry declared no `app`
  // the item had no icon (resolved from items[].app.icon) and offered nothing
  // installable — so it vanished from the desktop on reinstall while Settings
  // still called it installed.
  //
  // Merge only (034 FR-004): an ABSENT facet is filled in from the scan, a
  // DECLARED one is left exactly as curated. Nothing else on the entry is
  // touched — the user's own name and description are theirs.
  const scannedById = new Map(scanned.map((i) => [i.id, i]));
  const withAppearedFacets = repaired.map((item) => {
    const found = scannedById.get(item.id);
    if (!found) return item;
    const next = { ...item };
    for (const facet of FACET_KEYS) {
      if (next[facet] === undefined && found[facet] !== undefined) {
        Object.assign(next, { [facet]: found[facet] });
      }
    }
    return next;
  });

  const kept = withAppearedFacets.filter(hasAnyFacet);
  const pruned = repaired.length - kept.length;
  const known = new Set(kept.map((i) => i.id));
  const added = scanned.filter((i) => !known.has(i.id));

  const merged: MarketplaceManifest = { ...base, items: [...kept, ...added] };

  // "Changed" is decided by comparing the SERIALIZED result to what is on disk.
  // Anything else over-reports: an earlier version compared inferred facet
  // shapes and committed a manifest whose only difference was a trailing
  // newline. Reading a catalog must leave a clean working tree (034 FR-004).
  const serialized = JSON.stringify(merged, null, 2) + "\n";
  const changed = raw === null || serialized !== raw;

  if (changed) {
    await fs.mkdir(root, { recursive: true });
    await writeFileAtomic(manifestPath, serialized);
    const parts = [
      added.length ? `${added.length} added` : "",
      pruned ? `${pruned} removed` : "",
    ].filter(Boolean);
    const summary = existing === null
      ? "initialise marketplace manifest"
      : parts.length
        ? `sync marketplace manifest (${parts.join(", ")})`
        : "repair marketplace manifest";
    // The manifest is written either way; an uncommitted one is picked up by
    // the next commit in that marketplace, so this is logged rather than fatal.
    await commitAll(root, summary).catch((err) =>
      logger().error(COMPONENT, "could not commit the reconciled local manifest", err, { summary }),
    );
    logger().info(COMPONENT, "local manifest reconciled", { added: added.length, pruned, created: existing === null });
  }

  return merged;
}

/**
 * Drop facets (and, once empty, whole items) whose declared path no longer
 * exists in a registered marketplace's clone — display-time filtering only,
 * NEVER written back or committed (unlike reconcileLocalManifest, BOS doesn't
 * own this repo's manifest content, so it must not rewrite someone else's
 * git history). `syncMarketplace` only fast-forwards the clone; nothing
 * guarantees the publisher's own marketplace.json edits keep pace with their
 * own item/facet deletions, so a stale entry can otherwise persist through
 * every future sync forever.
 */
async function withoutMissingFacets(manifest: MarketplaceManifest, root: string): Promise<MarketplaceManifest> {
  const exists = (rel: string) => pathExists(path.join(root, rel));
  const filterItem = async (item: MarketplaceItem): Promise<MarketplaceItem> => {
    const next: MarketplaceItem = { ...item };
    if (next.app && !(await exists(next.app.entrypoint))) delete next.app;
    if (next.spec && !(await exists(next.spec.path))) delete next.spec;
    if (next.skill && !(await exists(next.skill.path))) delete next.skill;
    if (next.serverPlugin && !(await exists(next.serverPlugin.entrypoint))) delete next.serverPlugin;
    if (next.services && !(await exists(next.services.entrypoint))) delete next.services;
    if (next.integration && !(await exists(next.integration.entrypoint))) delete next.integration;
    if (next.voiceEngine && !(await exists(next.voiceEngine.entrypoint))) delete next.voiceEngine;
    return next;
  };
  const filtered = await Promise.all(manifest.items.map(filterItem));
  return { ...manifest, items: filtered.filter(hasAnyFacet) };
}

async function readManifest(id: string): Promise<MarketplaceManifest> {
  // One of the user's marketplaces is a real marketplace repo with a real
  // on-disk manifest (034 FR-002); it is reconciled against items/ first so
  // hand-created folders are picked up, then read like any other.
  const { root, writable } = await sourceOf(id);
  if (writable) return reconcileLocalManifest(root, id);
  const raw = await fs.readFile(path.join(root, MANIFEST), "utf8");
  return withoutMissingFacets(validateManifest(parseJson(raw, `${id}/${MANIFEST}`)), root);
}

/** Register a marketplace: allowlist the URL, clone, validate the manifest, keep. */
export async function addMarketplace(url: string): Promise<RegisteredMarketplace> {
  const allowLocal = process.env.NODE_ENV !== "production";
  const safeUrl = validateMarketplaceUrl(url, { allowLocal });

  await fs.mkdir(clonesDir(), { recursive: true });
  const tmp = path.join(clonesDir(), `.tmp-${Date.now()}`);
  await fs.rm(tmp, { recursive: true, force: true });
  logger().debug(COMPONENT, "cloning marketplace", { url: safeUrl });
  try {
    // `--`: the URL is never an option. Only what the validator admitted may run.
    await git(["clone", "--depth", "1", "--", safeUrl, tmp], undefined, allowLocal ? "https:ssh:file" : "https:ssh");
    // Before anything in it is read: a link out of the repository would be
    // followed by every reader of its items (clone-links.ts).
    const leaving = await escapingLinks(tmp, "HEAD");
    if (leaving.length > 0) {
      throw new Error(
        `Refused marketplace ${safeUrl}: it holds symbolic links that lead outside the repository (${leaving.join(", ")}). ` +
        `BOS does not register a repository whose links reach the rest of the machine.`,
      );
    }

    // Prefer a native marketplace.json; fall back to Claude plugin format (US-6).
    let manifest: MarketplaceManifest;
    if (await pathExists(path.join(tmp, MANIFEST))) {
      manifest = validateManifest(parseJson(await fs.readFile(path.join(tmp, MANIFEST), "utf8"), MANIFEST));
    } else if (await isClaudePlugin(tmp)) {
      manifest = await convertClaudePlugin(tmp);
    } else if (await isAnthropicPlugin(tmp)) {
      manifest = await convertAnthropicPlugin(tmp);
    } else {
      throw new Error(
        "Repository has no marketplace.json, no skills_index.json, and no .claude-plugin/marketplace.json. " +
        "Not a recognised BOS or Claude plugin marketplace.",
      );
    }

    // Your own marketplaces ARE marketplaces, so adding one of them (or any
    // repo whose manifest id matches one) to install from would register the
    // same marketplace twice (034 FR-007). Their ids share one namespace with
    // registered ones too (071 FR-012).
    const own = (await listWritableMarketplaces()).find((m) => m.id === manifest.id || m.manifestId === manifest.id);
    if (own) {
      throw new Error(`"${manifest.id}" is already your own marketplace ${own.label} (${own.id}) — there is no need to add it to install from.`);
    }
    if ((await readConfig()).some((m) => m.id === manifest.id) || (await pathExists(cloneDir(manifest.id)))) {
      throw new Error(`Marketplace "${manifest.id}" is already registered.`);
    }
    await fs.rename(tmp, cloneDir(manifest.id));
    const entry: RegisteredMarketplace = {
      id: manifest.id,
      url: safeUrl,
      name: manifest.name,
      addedAt: new Date().toISOString(),
      lastSynced: new Date().toISOString(),
    };
    await writeConfig([...(await readConfig()), entry]);
    logger().info(COMPONENT, "marketplace registered", { id: manifest.id, items: manifest.items.length });
    return entry;
  } finally {
    await fs.rm(tmp, { recursive: true, force: true }).catch((err) =>
      logger().warn(COMPONENT, `could not remove the temporary clone ${tmp}`, { error: (err as Error).message }),
    );
  }
}

/** Unregister a marketplace and delete its clone. Adopted specs are unaffected
 *  (adoption is a fork) — this only removes the read-only source + its apps. */
export async function removeMarketplace(id: string): Promise<void> {
  return withCloneOperation(id, () => removeMarketplaceUnlocked(id));
}

async function removeMarketplaceUnlocked(id: string): Promise<void> {
  const source = await sourceOf(id);
  if (source.writable) {
    throw new Error(`"${id}" is one of your own marketplaces, not a registered one — remove it in Settings → Repositories.`);
  }

  // Installed items are symlinks INTO this clone (035), so removing it would
  // leave them all dangling. Refuse and name them — silently uninstalling
  // someone's apps is far too much collateral for one click (035 FR-012).
  const { itemsFromMarketplace } = await import("@/system/items/installed");
  const installed = await itemsFromMarketplace(id);
  if (installed.length > 0) {
    const names = installed.map((i) => i.id).sort().join(", ");
    throw new Error(
      `Cannot remove marketplace "${id}": ${installed.length} installed item(s) come from it (${names}). ` +
      `Uninstall them first.`,
    );
  }

  await writeConfig((await readConfig()).filter((m) => m.id !== id));
  // Half-done is reported, not hidden: a clone left behind blocks adding the
  // same marketplace again.
  try {
    await fs.rm(source.root, { recursive: true, force: true });
  } catch (err) {
    throw new Error(`Marketplace "${id}" was unregistered, but its clone at ${source.root} could not be deleted: ${(err as Error).message}`, { cause: err });
  }
  logger().info(COMPONENT, "marketplace removed", { id });
}

/** What a sync did to the items installed from the marketplace — the item
 *  update's own result (src/system/items/update.ts). */
export type SyncResult = ItemUpdateResult;

/** Bring a registered marketplace up to date. Installed items are symlinks into
 *  the clone, so a sync updates every item installed from it with no reinstall
 *  (035 SC-002). The sync FETCHES, then fast-forwards to `@{upstream}` inside
 *  THE item update (updateHostedItems): consent for changed item code first —
 *  ItemCodeChangeConsentError, the route's 409, unless repeated with `trust`
 *  (057 Q-10, ADR-12) — then the new code runs at once (bundled agents
 *  re-seeded, plugins reloaded, services restarted). Code changed outside BOS
 *  (a manual `git pull` in the clone) is covered per item only.
 *
 *  Nothing to do for one of the user's own marketplaces: its remote is theirs,
 *  pulled in Settings → Repositories — through the same item update
 *  (src/lib/gitops/remote-sync.ts). */
export async function syncMarketplace(id: string, opts: ConsentAnswer = {}): Promise<SyncResult> {
  const consented = consentedCommit(opts);
  return withCloneOperation(id, () => syncMarketplaceUnlocked(id, consented));
}

async function syncMarketplaceUnlocked(id: string, consented: string | undefined): Promise<SyncResult> {
  const source = await sourceOf(id);
  if (source.writable) return noItemUpdate();
  const d = source.root;
  if (!(await pathExists(d))) throw new Error(`Marketplace "${id}" is not registered.`);
  await git(["fetch", "--quiet"], d);
  const upstream = await commitAt(d, "@{upstream}");
  const target = consented && await canAdvanceToConsent(d, consented, upstream) ? consented : upstream;
  // Judged on the tree the clone would move to, before it moves.
  const leaving = await escapingLinks(d, target);
  if (leaving.length > 0) {
    throw new Error(
      `Refused to sync marketplace "${id}": its update holds symbolic links that lead outside the repository (${leaving.join(", ")}). ` +
      `The clone was not moved.`,
    );
  }
  const { items } = await updateHostedItems(d, { target, consented, source: id }, () => {
    if (consented && target !== consented) {
      throw new Error("The approved commit is no longer the update target. Sync again to review the current update.");
    }
    return git(["merge", "--ff-only", "--quiet", "--", target], d);
  });

  // Regenerate the synthesized marketplace.json for converted plugin repos (US-6).
  if (await isClaudePlugin(d)) {
    await convertClaudePlugin(d);
  } else if (await isAnthropicPlugin(d)) {
    await convertAnthropicPlugin(d);
  }
  const list = await readConfig();
  const entry = list.find((m) => m.id === id);
  if (entry) {
    entry.lastSynced = new Date().toISOString();
    await writeConfig(list);
  }
  return items;
}

export async function listRegistered(): Promise<RegisteredMarketplace[]> {
  return readConfig();
}

export interface MarketplaceCatalogEntry extends RegisteredMarketplace {
  items: MarketplaceItem[];
  error?: string;
  /** One of the user's own marketplaces (071) — the client learns it here,
   *  never from a hardcoded id (FR-004). */
  writable?: boolean;
}

/** All marketplaces with their (validated) items — for the app UI: the user's
 *  own first (071: every one under `user-marketplaces/`, none stored in
 *  marketplaces.json — the folder is the registration), then the registered
 *  ones. */
export async function listCatalog(): Promise<MarketplaceCatalogEntry[]> {
  const registered = await readConfig();
  const theirs = await Promise.all(
    registered.map(async (m) => {
      try {
        return { ...m, items: (await readManifest(m.id)).items };
      } catch (err) {
        return { ...m, items: [], error: (err as Error).message };
      }
    }),
  );

  const own = await Promise.all(
    (await listWritableMarketplaces()).map(async (mk): Promise<MarketplaceCatalogEntry> => {
      // Keyed by LOCATION (the folder id); the displayed name comes from the
      // repo's own manifest, so a marketplace that is a published one shows
      // that marketplace's name (034 FR-007).
      const entry = { id: mk.id, url: `(yours) ${WRITABLE_DIR}/${mk.id}`, name: mk.label, addedAt: "", lastSynced: null, writable: true };
      if (!mk.isRepo) return { ...entry, items: [], error: mk.error };
      try {
        const manifest = await readManifest(mk.id);
        return { ...entry, name: manifest.name || mk.label, items: manifest.items };
      } catch (err) {
        return { ...entry, items: [], error: (err as Error).message };
      }
    }),
  );
  return [...own, ...theirs];
}

/**
 * The ITEM directory to symlink for an install (035). Facet entrypoints are
 * repo-relative and may point BELOW the item root (`items/lunar-lander/app/dist`),
 * so we cannot just take an entrypoint's dirname. Prefer the conventional
 * `items/<id>`, and otherwise walk a declared entrypoint upwards to the ancestor
 * named after the item.
 */
function itemDirFor(root: string, item: MarketplaceItem): string {
  const conventional = path.join(root, "items", item.id);
  const entry = item.app?.entrypoint ?? item.services?.entrypoint ?? item.voiceEngine?.entrypoint
    ?? item.integration?.entrypoint ?? item.serverPlugin?.entrypoint ?? item.spec?.path;
  if (!entry) return conventional;

  let dir = path.join(root, entry);
  while (dir.startsWith(root) && path.basename(dir) !== item.id) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.basename(dir) === item.id ? dir : conventional;
}

function findItem(manifest: MarketplaceManifest, itemId: string): MarketplaceItem {
  const item = manifest.items.find((i) => i.id === itemId);
  if (!item) throw new Error(`Item "${itemId}" not found in marketplace "${manifest.id}".`);
  return item;
}

/** Every file under `dir`, keyed by its `/`-separated path relative to `dir`:
 *  text as text, anything else as bytes (classifyFileBytes — the same rule the
 *  item build uses; 055 D-3). `.git` is skipped. Anything that is neither a
 *  file nor a folder — a symbolic link, above all — fails naming it (`shownAs`
 *  is `dir` as the user knows it), as a build does (055 FR-015): skipping it
 *  silently adopted a spec with a hole in it, and following it copied whatever
 *  host file it named into the user's own marketplace. */
async function readSpecTree(dir: string, shownAs: string, rel = ""): Promise<ItemFiles> {
  const out: ItemFiles = {};
  for (const entry of await fs.readdir(path.join(dir, rel), { withFileTypes: true })) {
    if (entry.name === ".git") continue;
    const relPath = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(out, await readSpecTree(dir, shownAs, relPath));
    } else if (entry.isFile()) {
      out[relPath] = classifyFileBytes(await fs.readFile(path.join(dir, relPath)));
    } else {
      throw new Error(
        `${shownAs}/${relPath} is not a regular file (a symbolic link, socket or device) — an adopted spec can only contain files and folders.`,
      );
    }
  }
  return out;
}

/**
 * Adopt an item's spec (028): fork its spec folder into the user's OWN
 * marketplace as a new item — `items/<id>/spec/`, or its method's own folder
 * (087), in one of the user's marketplaces — which the user then
 * owns, with no ongoing link to the source.
 *
 * Through createItemSpec, the one path that creates an item with a spec (Build
 * Studio's "New app" and the agent's app_spec_create are the others), so it is
 * branch-gated like every other spec write and installed by the one item link.
 * It used to `fs.cp` into the root of user-specs and commit straight onto its
 * master: off-branch, and — since stores hold only Projects at their top level
 * (037) — invisible in Build Studio.
 *
 * The id is derived from the item's name and de-duplicated, so a fork never
 * collides with an installed original: one id, one install link.
 */
export async function adoptSpec(
  marketplaceId: string,
  itemId: string,
  ctx: { branch?: string },
): Promise<{ id: string; storePath: string; specPath: string }> {
  const manifest = await readManifest(marketplaceId);
  const item = findItem(manifest, itemId);
  if (!item.spec) throw new Error(`Item "${itemId}" has no adoptable spec.`);
  const root = (await sourceOf(marketplaceId)).root;
  // resolve, not join: a trailing `/` would make lstat follow a link.
  const src = path.resolve(root, item.spec.path);
  if (!(await pathExists(src))) throw new Error(`Spec folder missing in marketplace clone: ${item.spec.path}`);
  // The folder itself, and the folders above it, are judged too: a spec folder
  // that is a link — or sits below one that leads out — would read the host.
  if ((await fs.lstat(src)).isSymbolicLink()) {
    throw new Error(`${item.spec.path} is a symbolic link — an adopted spec folder must be a folder of the marketplace itself.`);
  }
  if (!isPathInside(await fs.realpath(root), await fs.realpath(src))) {
    throw new Error(`${item.spec.path} leads outside the marketplace's repository — it cannot be adopted.`);
  }

  const specFiles = await readSpecTree(src, item.spec.path);
  // The method the specs are WRITTEN IN travels with them (087): an OpenSpec
  // item's folder and its units mean nothing poured into another method's.
  const binding = specFiles["spec-store.json"];
  const bound = binding === undefined ? undefined : (parseJson(String(binding), `${item.spec.path}/spec-store.json`) as { workflow?: unknown; method?: unknown });
  const workflow = [bound?.workflow, bound?.method].find((v): v is string => typeof v === "string" && v.trim().length > 0);
  const { createItemSpec } = await import("@/lib/specs/create");
  const { id, path: specPath } = await createItemSpec({ name: item.name, specFiles, branch: ctx.branch, ...(workflow ? { workflow } : {}) });
  logger().info(COMPONENT, "spec adopted", { marketplaceId, itemId, id, branch: ctx.branch });
  return { id, storePath: `${ITEM_STORE_PREFIX}${id}`, specPath };
}

/**
 * Install a skill-facet item through the ONE item mechanism (035): the item
 * link `data/system/<itemId>` points at the skill folder itself (a skill item
 * has no `items/<id>/` directory — superpowers-style, SKILL.md sits at the
 * folder root), and `data/skills/<itemId>` is a relative symlink through it.
 * Nothing is copied, and the skill is read-only in the store.
 *
 * The previous COPY (`saveSkill` with no item link) is the exact defect this
 * replaced: "✓ installed" came from data/skills/ while uninstall-item required
 * data/system/<id>, so a skill item was green yet threw `not installed` on
 * uninstall — see tests/services/skill-symlink-install.test.ts.
 */
export async function installSkill(marketplaceId: string, itemId: string): Promise<{ skillId: string }> {
  const manifest = await readManifest(marketplaceId);
  const item = findItem(manifest, itemId);
  if (!item.skill) throw new Error(`Item "${itemId}" has no skill to install.`);

  const skillDir = path.join((await sourceOf(marketplaceId)).root, item.skill.path);
  if (!(await pathExists(skillDir))) {
    throw new Error(`Skill folder missing in marketplace clone: ${item.skill.path}`);
  }
  if (!(await pathExists(path.join(skillDir, "SKILL.md")))) {
    throw new Error(`Skill folder has no SKILL.md: ${item.skill.path}`);
  }

  const { installItemLink } = await import("@/system/marketplace/install/symlinkManager");
  const { installSkillFacetLink } = await import("@/system/marketplace/install/bundledAssets");
  await installItemLink(skillDir, item.id);
  try {
    await installSkillFacetLink(item.id);
  } catch (err) {
    // A half-installed item (link but no skill) would be green in the item
    // scan yet absent from the skill list — the two-sources-of-truth split
    // this function exists to end. Roll the link back and report why.
    const { uninstallItemLink } = await import("@/system/marketplace/install/symlinkManager");
    await uninstallItemLink(item.id);
    throw err;
  }

  logger().info(COMPONENT, "skill installed", { marketplaceId, itemId, skillId: item.id });
  return { skillId: item.id };
}

/**
 * Install a marketplace ITEM — the unit of installation. Installing is ONE
 * symlink (035): `system/<id>` → the item where its marketplace put it; every
 * facet is then read through that link. Which facets an item has comes from the
 * ONE installed-item scan (`readItemFacets`), exactly as boot reads them — so an
 * item's plugin loads at install whenever the next boot would load it, whatever
 * its catalog entry lists (057 FR-005, ADR-5). The catalog keys only decide
 * whether the item is offered at all.
 */
export async function installMarketplaceItem(
  marketplaceId: string,
  itemId: string,
  opts: ConsentAnswer & {
    /** 048 FR-006 — a method pack's selected modules. Ignored for other items. */
    modules?: string[];
  } = {},
): Promise<{ app?: AppManifest; serviceId?: string; pluginId?: string }> {
  const consented = consentedCommit(opts);
  return withCloneOperation(marketplaceId, () => installMarketplaceItemUnlocked(marketplaceId, itemId, opts.modules, consented));
}

async function installMarketplaceItemUnlocked(
  marketplaceId: string,
  itemId: string,
  modules: string[] | undefined,
  consented: string | undefined,
): Promise<{ app?: AppManifest; serviceId?: string; pluginId?: string }> {
  const manifest = await readManifest(marketplaceId);
  const item = findItem(manifest, itemId);
  // 045 FR-012: `method` counts as installable. Without it a method-only pack
  // is refused SERVER-SIDE even when the UI issues the op — the Install button
  // appears to do nothing, with the error surfacing as "has nothing
  // installable", which points at the pack rather than at this check.
  if (!item.app && !item.services && !item.serverPlugin && !item.integration && !item.voiceEngine && !item.method) {
    throw new Error(`Item "${itemId}" has nothing installable (no app, services, serverPlugin, integration, voiceEngine, or method).`);
  }
  const source = await sourceOf(marketplaceId);
  const itemDir = itemDirFor(source.root, item);
  const { readItemFacets, isItemInstalled, deriveItemOrigin } = await import("@/system/items/installed");
  const facets = await readItemFacets(itemDir);
  // A damaged app.json fails the install HERE, naming the file, before any
  // facet is installed — installItemApp reads it at the end, after the item
  // link (and any plugin/service facet) already exists, which would leave a
  // half-installed item (055 D-5).
  const appManifest = item.app ? await readAppManifest(path.join(itemDir, "app"), item.id) : undefined;

  // Consent, BEFORE anything is linked or loaded (057 FR-005a, design fact 2:
  // the pack gate used to run after the plugin had already run). Without it the
  // install is refused with ItemOriginRefusedError — the route answers 409 and
  // the Marketplace shows its consent dialog. With `trust`, the opt-in is
  // recorded NOW, before the facets: each facet's own check reads the file (the
  // loader, installMethodPack, and the service manager, whose auto-start runs
  // during this install).
  //
  // The same question carries the capabilities a third-party app asks for: it
  // is granted them only by this confirmation (035 — a grant is something BOS
  // gives, not something an item claims), so an app that ships no server code
  // but asks for capabilities is asked about too.
  const consent = await import("@/system/items/origin-opt-in");
  const codeRef = { id: item.id, facets, ...deriveItemOrigin(itemDir) };
  const wasInstalled = await isItemInstalled(item.id);
  const { planInstallGrants, grantsNeedConsent, applyInstallGrants, declaredCapabilities } = await import("@/system/items/capabilities");
  const grants = item.app ? await planInstallGrants({ id: item.id, declared: declaredCapabilities(appManifest), origin: codeRef.origin, fresh: !wasInstalled }) : undefined;
  const needsCodeConsent = consent.requiresOriginOptIn(facets, codeRef.origin) && !(await consent.hasOriginOptIn(item.id));
  const asksGrants = grants !== undefined && grantsNeedConsent(grants);
  const requiresConsent = needsCodeConsent || asksGrants;
  const current = requiresConsent || consented ? await commitAt(source.root, "HEAD") : undefined;
  const approved = consented !== undefined && consented === current;
  let recordedOptIn = false;
  if (requiresConsent && !approved) {
    // The question names what the plugin declares it uses (065 C-2), read
    // from the clone by the one reader — an invalid declaration fails here,
    // by name, before anything is linked.
    const uses = needsCodeConsent && facets.plugin ? (await readPluginManifestAt(path.join(itemDir, "plugin"), item.id)).uses : [];
    const asked = needsCodeConsent ? codeRef : { ...codeRef, facets: { plugin: false, service: false } };
    throw new consent.ItemOriginRefusedError(asked, item.name, uses, asksGrants ? grants.declared : [], current);
  }
  if (consented && !approved) {
    throw new Error("The marketplace changed since consent was requested. Install again to review the current item.");
  }
  if (needsCodeConsent) {
    await consent.recordOriginOptIn(item.id);
    recordedOptIn = true;
  }

  // The one link, before any facet: each is read through it.
  const { installItemLink } = await import("@/system/marketplace/install/symlinkManager");
  await installItemLink(itemDir, item.id);
  try {
    // The app's grants, before the app is registered: what the user's own
    // declares, or what the user just confirmed for a third-party one.
    if (grants) await applyInstallGrants(grants, approved);
    return await installLinkedFacets(marketplaceId, item, itemDir, facets, wasInstalled, modules);
  } catch (err) {
    // No consent outlives a failed install, and a FRESH install that failed is
    // not left half-installed: whatever its facets registered is undone by the
    // one uninstall. An update keeps the item installed (its failure is on the
    // item: a reload records it).
    if (!wasInstalled) {
      try {
        const { uninstallItem } = await import("@/system/items/uninstall");
        await uninstallItem(item.id);
      } catch (rollbackErr) {
        throw new Error(`${(err as Error).message} — and rolling the install back failed: ${(rollbackErr as Error).message}`, { cause: err });
      }
    }
    if (recordedOptIn) await consent.revokeOriginOptIn(item.id);
    throw err;
  }
}

/** Every facet of an item already linked at `system/<id>`. */
async function installLinkedFacets(
  marketplaceId: string,
  item: MarketplaceItem,
  itemDir: string,
  facets: { plugin: boolean },
  wasInstalled: boolean,
  modules: string[] | undefined,
): Promise<{ app?: AppManifest; serviceId?: string; pluginId?: string }> {
  const itemId = item.id;
  const source = await sourceOf(marketplaceId);

  // The plugin facet — first, so it is running by the time the app (if any) is
  // registered. An item already installed is an UPDATE: its new code is
  // reloaded, and a failure is recorded on the installed item. A FRESH install
  // whose plugin cannot load fails with the cause (and is rolled back), instead
  // of reporting success for a plugin that is not running.
  let pluginId: string | undefined;
  if (facets.plugin) {
    const { loadItemPlugin, reloadItemPlugin } = await import("@/lib/bos-plugins/loader");
    if (wasInstalled) await reloadItemPlugin(item.id);
    else await loadItemPlugin(item.id);
    pluginId = item.id;
  }

  // 045 FR-012/FR-013a: method facet. Registers descriptor + agent root +
  // template mount, and REFUSES a plugin-bearing pack from a non-local origin
  // without a per-pack opt-in. Done before the app/service facets so a refusal
  // stops the whole install rather than leaving half an item registered.
  if (item.method) {
    const { installMethodPack } = await import("@/lib/specs/method/install");
    const { getInstalledItem } = await import("@/system/items/installed");
    const installed = await getInstalledItem(itemId);
    // Previously `if (installed) { … }`, which SILENTLY did nothing when the
    // item was not linked — so the whole install reported success, the UI showed
    // a confirmation toast, and no pack was registered. A facet that cannot be
    // installed is an error, not a no-op.
    if (!installed) {
      throw new Error(
        `Installed "${itemId}" but its item link is not resolvable, so the method pack could not be registered. ` +
          `Expected a linked item directory for "${itemId}".`,
      );
    }
    const descriptor = await installMethodPack({
      itemId,
      itemPath: installed.itemPath,
      facets: { plugin: installed.facets.plugin, service: installed.facets.service },
      origin: installed.origin,
      marketplaceId: installed.marketplaceId,
    });
    // Record the selection through the one writer (075 FR-004), which reconciles
    // the pack's agent roots and any installed project runtime at once. The
    // first install used the descriptor's own defaults, because a selection is
    // validated against a descriptor that is already loaded; ids the pack no
    // longer offers are dropped and logged by the writer.
    if (modules) {
      const { setModuleSelection } = await import("@/lib/specs/method/modules");
      await setModuleSelection(descriptor.id, modules);
    }
  }

  // Service facet: registered and started through the same link.
  let serviceId: string | undefined;
  if (item.services) {
    ({ serviceId } = await installMarketplaceService(marketplaceId, itemId));
  }

  let app: AppManifest | undefined;
  if (item.app) {
    if (item.app.runtime === "plugin-served") {
      // Plugin-served apps are opened via /api/plugin/<id>/app — no file copy.
      // They're always same-origin (served by BOS) so origin is "local".
      app = await installItemApp(item.id, {
        name: item.name,
        icon: item.app.icon,
        origin: "local",
        marketplaceId,
        appUrl: `/api/plugin/${item.id}/app`,
      });
    } else {
      // Iframe app: nothing is copied (035 FR-001). The app facet is served
      // through the item link above, so the item stays where its marketplace put
      // it.
      const appEntry = path.join(source.root, item.app.entrypoint);
      if (!(await pathExists(appEntry))) {
        throw new Error(`App folder missing in marketplace clone: ${item.app.entrypoint}`);
      }
      app = await installItemApp(item.id, {
        name: item.name,
        icon: item.app.icon,
        origin: source.writable ? "local" : "marketplace",
        marketplaceId,
      });
    }
  }

  logger().info(COMPONENT, "item installed", { marketplaceId, itemId, app: !!app, serviceId, pluginId });
  return { app, serviceId, pluginId };
}

/**
 * Install a service daemon item from a marketplace (user-specs/002-service-daemons).
 * Copies the item's full directory (services/, config/, and any of spec/, doc/,
 * app/, hooks/) into `items/<id>/` in one of the user's own marketplaces —
 * then creates the dataDir()/system/ symlinks via installService(), exactly the
 * same division of labor as the other installers: this function does
 * "Step 1" (get the item onto disk somewhere durable); serviceInstaller.ts does
 * the rest (validate + symlink + register).
 */
export async function installMarketplaceService(marketplaceId: string, itemId: string): Promise<{ serviceId: string }> {
  const manifest = await readManifest(marketplaceId);
  const item = findItem(manifest, itemId);
  if (!item.services) throw new Error(`Item "${itemId}" has no services entrypoint.`);

  const src = path.join((await sourceOf(marketplaceId)).root, item.services.entrypoint);
  if (!(await pathExists(src))) throw new Error(`Service folder missing in marketplace clone: ${item.services.entrypoint}`);
  if (!(await pathExists(path.join(src, "services", "service.json")))) {
    throw new Error(`Item "${itemId}" has no services/service.json — not a service item.`);
  }

  // NOTHING is copied (035 FR-001). installService symlinks dataDir()/system/<id>
  // straight at the item where it already lives, so `git pull` on the
  // marketplace updates the installed service with no reinstall — and the user's
  // own marketplace never accumulates copies of other people's items.
  await installService(src, item.id);

  logger().info(COMPONENT, "service installed", { marketplaceId, itemId, serviceId: item.id });
  return { serviceId: item.id };
}
