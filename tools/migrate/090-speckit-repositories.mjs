#!/usr/bin/env node
// 090 — registered repositories on spec-kit's EARLIER layout keep it.
//
// Before 090, a repository registered under spec-kit kept its store at
// `<repo>/specs/` (spec-store.json there), with units in Project folders under
// it — BOS's layout, not upstream's. 090 makes `spec-kit` upstream's own
// (v1.4.5): the store is the repository root and `specs/NNN-…/` its section,
// beside `.specify/`. Read that way, an old repository lists nothing. Its
// earlier pipeline lives on as the flavor `spec-kit-bos`, so such a repository
// is bound to it by name — the exact phases and layout it had. To move it to
// vanilla, the user re-adds it (085's refusal says the same for a rebind).
//
// Which stores: every spec-store link under a specs root whose target is a
// folder named `specs` directly in a git repository, whose manifest says
// `kind: "arbitrary"`, and whose binding is spec-kit by its bare id — or none,
// when the user's default method is spec-kit (unset, or "spec-kit"), as it was
// when the repository was registered.
//
// The manifest is committed in the repository (registration commits it), so the
// one-line change is committed too, alone. The Supervisor runs this at startup
// (tools/supervisor/lib/data-migrations.mjs); a human runs
//
//     node tools/migrate/090-speckit-repositories.mjs [canonicalData] [clonesDir]
//
// when BOS is run without one (its boot refuses the old layout and names this
// command). Plain Node, no BOS imports. Idempotent: a pinned store is skipped.
import { promises as fs } from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

const exec = promisify(execFile);
const MANIFEST = "spec-store.json";
const FLAVOR = "spec-kit-bos";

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
    throw new Error(`090 migration: ${file} is not valid JSON (${err.message}); fix it by hand, then run the migration again.`, { cause: err });
  }
}

async function entries(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === "ENOENT") return [];
    throw err;
  }
}

async function isGitRepo(dir) {
  try {
    await fs.stat(path.join(dir, ".git"));
    return true;
  } catch (err) {
    if (err?.code === "ENOENT") return false;
    throw err;
  }
}

/** The user's default method in this data dir (Settings → Build Studio). */
async function defaultMethod(dataDir) {
  const config = await readJson(path.join(dataDir, "config", "build-studio.json"));
  const v = config?.defaultMethod;
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Every specs root to look in: canonical data's, and each data clone's. */
async function specsRoots(canonicalData, clonesDir) {
  const roots = [{ specs: path.join(canonicalData, "specs"), data: canonicalData }];
  if (clonesDir) {
    for (const e of await entries(path.join(clonesDir, "bos"))) {
      if (e.isDirectory() && !e.name.endsWith(".provisioning")) {
        const data = path.join(clonesDir, "bos", e.name);
        roots.push({ specs: path.join(data, "specs"), data });
      }
    }
  }
  return roots;
}

export async function migrateSpeckitRepositories({ canonicalData, clonesDir, log = () => {} }) {
  const seen = new Set();
  let changed = false;
  for (const { specs, data } of await specsRoots(canonicalData, clonesDir)) {
    const fallback = await defaultMethod(data);
    for (const e of await entries(specs)) {
      let target;
      try {
        target = await fs.realpath(path.join(specs, e.name));
      } catch (err) {
        // A dangling link is a store BOS already cannot open; not this migration's.
        if (err?.code === "ENOENT") continue;
        throw err;
      }
      if (seen.has(target) || path.basename(target) !== "specs") continue;
      seen.add(target);
      const repo = path.dirname(target);
      if (!(await isGitRepo(repo))) continue;
      const file = path.join(target, MANIFEST);
      const manifest = await readJson(file);
      if (!manifest || manifest.kind !== "arbitrary") continue;
      const binding = manifest.workflow ?? manifest.method;
      const spec = binding === "spec-kit" || (binding === undefined && (fallback === undefined || fallback === "spec-kit"));
      if (!spec) continue;
      const rest = { ...manifest };
      delete rest.method;
      await fs.writeFile(file, JSON.stringify({ ...rest, workflow: FLAVOR }, null, 2) + "\n", "utf8");
      const rel = path.relative(repo, file);
      await exec("git", ["add", "--", rel], { cwd: repo });
      await exec("git", ["-c", "user.name=BrowserOS", "-c", "user.email=bos@local", "commit", "-q", "-m", "BrowserOS: keep spec-kit's earlier layout (spec-kit · BOS)", "--", rel], { cwd: repo });
      log(`090: ${e.name} (${repo}) keeps spec-kit's earlier layout: bound to ${FLAVOR}`);
      changed = true;
    }
  }
  return { changed };
}

/** For BOS's boot: a store still on the earlier layout, unmigrated — its path, or undefined. */
export async function findUnmigratedSpeckitRepository(specs, dataDir) {
  const fallback = await defaultMethod(dataDir);
  for (const e of await entries(specs)) {
    let target;
    try {
      target = await fs.realpath(path.join(specs, e.name));
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      throw err;
    }
    if (path.basename(target) !== "specs" || !(await isGitRepo(path.dirname(target)))) continue;
    const manifest = await readJson(path.join(target, MANIFEST));
    if (!manifest || manifest.kind !== "arbitrary") continue;
    const binding = manifest.workflow ?? manifest.method;
    if (binding === "spec-kit" || (binding === undefined && (fallback === undefined || fallback === "spec-kit"))) return target;
  }
  return undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const [canonicalData = path.join(process.cwd(), "data"), clonesDir] = process.argv.slice(2);
  migrateSpeckitRepositories({ canonicalData, clonesDir, log: (m) => console.log(m) })
    .then(({ changed }) => console.log(changed ? "090: done." : "090: nothing to migrate."))
    .catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
}
