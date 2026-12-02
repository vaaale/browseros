#!/usr/bin/env node
// 092 — an app of spec-kit · BOS is upstream's project of numbered features.
//
// Before 092 an app under spec-kit was ONE spec: `items/<id>/spec/` was its only
// unit (087). Since 092 an app is a project — `items/<id>/specs/NNN-feature/`,
// upstream's layout — and BOS reads a spec folder that holds `spec.md` directly
// as one spec, so an unmigrated app would never get a second feature. This
// moves each such app's spec to its first feature:
//
//   items/<id>/spec/<everything>   → items/<id>/specs/001-<id>/<everything>
//   items/<id>/spec/spec-store.json → items/<id>/specs/spec-store.json
//
// with an empty manifest (`{}`) written there when the app had none: a spec
// folder other than `spec/` is found by its manifest (087), and an unbound app
// stays unbound — it follows the user's default, as creation leaves one.
//
// Which apps: in every checkout of each of the user's marketplaces, an item
// whose spec folder is `spec/` (no other folder holds a manifest), holding
// `spec.md`, bound to spec-kit (`spec-kit`, `spec-kit-bos`, `spec-kit-bos:*`) —
// or unbound, when the data dir's default method is unset, `spec-kit` or
// `spec-kit-bos`. An app holding `specs/` as well is refused, naming it.
//
// Which checkouts: canonical `data/user-marketplaces/<m>` (its default branch),
// and each data clone's `user-marketplaces/<m>` (a worktree on that clone's
// branch), including linked registrations. Each is committed in its own
// checkout so a branch and base hold the same rename and merge. The commit
// takes the moved paths and any corresponding catalog path updates only.
//
// The Supervisor runs this at startup (tools/supervisor/lib/data-migrations.mjs);
// a human runs
//
//     node tools/migrate/092-speckit-apps.mjs [canonicalData] [clonesDir]
//
// when BOS is run without one (its boot refuses an unmigrated app and names this
// command). Plain Node, no BOS imports. Idempotent: a migrated app has no
// `spec/spec.md`.
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";
import { listWritableMarketplaces } from "../supervisor/lib/marketplaces.mjs";

const exec = promisify(execFile);
const MANIFEST = "spec-store.json";
const FLAVOR = "spec-kit-bos";
const MESSAGE = "BrowserOS: apps become spec-kit projects (specs/001-<app>/)";

async function readJson(file) {
  let raw;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return undefined;
    throw err;
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`092 migration: ${file} is not valid JSON (${err.message}); fix it by hand, then run the migration again.`, { cause: err });
  }
}

async function entries(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return [];
    throw err;
  }
}

async function exists(p) {
  try {
    await fs.lstat(p);
    return true;
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return false;
    throw err;
  }
}

/** The user's default method in this data dir (Settings → Build Studio). */
async function defaultMethod(dataDir) {
  const config = await readJson(path.join(dataDir, "config", "build-studio.json"));
  const v = config?.defaultMethod;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

const isSpeckit = (b) => b === "spec-kit" || b === FLAVOR || b.startsWith(`${FLAVOR}:`);

/** Every checkout of the user's marketplaces: canonical data's, and each data clone's. */
async function checkouts(canonicalData, clonesDir) {
  const dataDirs = [canonicalData];
  if (clonesDir) {
    for (const e of await entries(path.join(clonesDir, "bos"))) {
      if (e.isDirectory() && !e.name.endsWith(".provisioning")) dataDirs.push(path.join(clonesDir, "bos", e.name));
    }
  }
  const out = [];
  for (const data of dataDirs) {
    for (const { root, isRepo } of await listWritableMarketplaces(data)) {
      out.push({ data, root, git: isRepo });
    }
  }
  return out;
}

/** Whether `item` is an app this migration moves, under `fallback` (the default method). */
async function eligible(item, fallback) {
  const spec = path.join(item, "spec");
  if (!(await exists(path.join(spec, "spec.md")))) return false;
  // 087's rule: a folder holding a manifest decides, `spec/` among them wins.
  for (const e of await entries(item)) {
    if (e.isDirectory() && e.name !== "spec" && (await exists(path.join(item, e.name, MANIFEST)))) return false;
  }
  const manifest = await readJson(path.join(spec, MANIFEST));
  const binding = manifest?.workflow ?? manifest?.method;
  const speckit = typeof binding === "string" ? isSpeckit(binding) : fallback === undefined || isSpeckit(fallback);
  if (!speckit) return false;
  if (await exists(path.join(item, "specs"))) {
    throw new Error(`092 migration: ${item} holds both spec/ and specs/ — move its specs into one by hand, then run the migration again.`);
  }
  return true;
}

async function tracked(repo, rel) {
  const { stdout } = await exec("git", ["ls-files", "--", rel], { cwd: repo });
  return stdout.trim().length > 0;
}

async function writeJsonAtomic(file, value) {
  const tmp = `${file}.092-${process.pid}`;
  await fs.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
  try {
    await fs.rename(tmp, file);
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

async function updatedCatalog(file, moved) {
  const catalog = await readJson(file);
  if (catalog === undefined) return undefined;
  if (!Array.isArray(catalog?.items)) throw new Error(`092 migration: ${file} must contain an items array.`);
  let changed = false;
  for (const item of catalog.items) {
    if (!moved.has(item?.id) || typeof item.spec?.path !== "string") continue;
    const oldPath = path.posix.join("items", item.id, "spec");
    if (path.posix.normalize(item.spec.path).replace(/\/$/, "") !== oldPath) continue;
    item.spec.path = `${oldPath}s`;
    changed = true;
  }
  return changed ? catalog : undefined;
}

/** Move one app in `root`; the paths the commit takes. */
async function moveApp(root, id, git) {
  const from = path.join("items", id, "spec");
  const featureRel = path.join("items", id, "specs", `001-${id}`);
  await fs.mkdir(path.join(root, "items", id, "specs"), { recursive: true });
  if (git && (await tracked(root, from))) await exec("git", ["mv", "--", from, featureRel], { cwd: root });
  else await fs.rename(path.join(root, from), path.join(root, featureRel));
  const manifestRel = path.join("items", id, "specs", MANIFEST);
  const moved = path.join(root, featureRel, MANIFEST);
  if (await exists(moved)) {
    if (git && (await tracked(root, path.join(featureRel, MANIFEST)))) await exec("git", ["mv", "--", path.join(featureRel, MANIFEST), manifestRel], { cwd: root });
    else await fs.rename(moved, path.join(root, manifestRel));
  } else {
    await writeJsonAtomic(path.join(root, manifestRel), {});
    if (git) await exec("git", ["add", "--", manifestRel], { cwd: root });
  }
  return [from, path.join("items", id, "specs")];
}

export async function migrateSpeckitApps({ canonicalData, clonesDir, log = () => {} }) {
  let changed = false;
  for (const { data, root, git } of await checkouts(canonicalData, clonesDir)) {
    const fallback = await defaultMethod(data);
    const moved = new Set();
    for (const e of await entries(path.join(root, "items"))) {
      if (e.isDirectory() && (await eligible(path.join(root, "items", e.name), fallback))) moved.add(e.name);
    }
    if (!moved.size) continue;
    const catalogPath = path.join(root, "marketplace.json");
    const catalog = await updatedCatalog(catalogPath, moved);
    const paths = [];
    for (const id of moved) paths.push(...(await moveApp(root, id, git)));
    if (catalog) {
      await writeJsonAtomic(catalogPath, catalog);
      paths.push("marketplace.json");
    }
    if (git) {
      await exec("git", ["-c", "user.name=BrowserOS", "-c", "user.email=bos@local", "commit", "-q", "-m", MESSAGE, "--", ...paths], { cwd: root });
    }
    log(`092: ${root}: ${[...moved].join(", ")} — each app's spec is now its first feature, specs/001-<app>/`);
    changed = true;
  }
  return { changed };
}

/** For BOS's boot: an app in this data dir's marketplaces still on the one-spec layout — its path, or undefined. */
export async function findUnmigratedSpeckitApp(dataDir) {
  const fallback = await defaultMethod(dataDir);
  for (const { root } of await listWritableMarketplaces(dataDir)) {
    const items = path.join(root, "items");
    for (const e of await entries(items)) {
      if (e.isDirectory() && (await eligible(path.join(items, e.name), fallback))) return path.join(items, e.name);
    }
  }
  return undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [canonicalData = path.join(process.cwd(), "data"), clonesDir] = process.argv.slice(2);
  migrateSpeckitApps({ canonicalData, clonesDir, log: (m) => console.log(m) })
    .then(({ changed }) => console.log(changed ? "092: done." : "092: nothing to migrate."))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
