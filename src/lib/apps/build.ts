import "server-only";
import * as esbuild from "esbuild";
import { promises as fs } from "fs";
import path from "path";
import { classifyFileBytes, itemSizeBudget, type ItemFiles } from "./item-files";
import { pathExists } from "@/os/path-exists";
import { writeFileAtomic } from "@/os/atomic-write";
import { resolveInContentWorkspace } from "@/lib/agent/subagents/content-workspace";

// Per-app build step. An app project (TS/TSX/CSS, multiple files, may import
// React) is bundled with esbuild into a static `dist/` that runs in the sandbox
// iframe. React (and any other BOS dependency) is "provided" — esbuild resolves
// bare imports against BOS's own node_modules via nodePaths — so apps need no
// per-app `npm install`.

const REPO = process.cwd();

// Build and dependency folders are not part of an item (and dot-folders are
// tooling state): deliberately left out of what readProjectDir reads.
const SKIP_DIRS = new Set(["node_modules", ".git", "dist", ".next"]);

/**
 * Read an agent-authored project directory into a flat item-relative files map
 * (used by the buildApp flow: the developer writes the project to a staging
 * dir, the server reads it and installs it). Every file is returned — text as
 * text, anything else as bytes (classifyFileBytes) — and nothing is skipped
 * silently: a project over ITEM_LIMITS, or holding a symlink or other
 * non-regular entry, fails naming it (055 D-3). Each file's size is checked
 * BEFORE it is read, so an oversized file is never loaded into memory.
 *
 * `dir` must lie inside a developer run's workspace (content-workspace.ts) —
 * judged by where it really leads, links and `..` included. This is the read
 * half of the contract that run is held to: what it wrote, and nothing else of
 * the server's, can become an item.
 */
export async function readProjectDir(dir: string): Promise<ItemFiles> {
  const root = await resolveInContentWorkspace(dir);
  const files: ItemFiles = {};
  const budget = itemSizeBudget();
  async function walk(abs: string, rel: string): Promise<void> {
    const entries = await fs.readdir(abs, { withFileTypes: true });
    for (const e of entries) {
      const childAbs = path.join(abs, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name) || e.name.startsWith(".")) continue;
        await walk(childAbs, childRel);
      } else if (e.isFile()) {
        const stat = await fs.stat(childAbs);
        budget.add(childRel, stat.size);
        files[childRel] = classifyFileBytes(await fs.readFile(childAbs));
      } else {
        throw new Error(
          `${childRel} is not a regular file (a symlink, socket or device) — an item can only contain files and folders`,
        );
      }
    }
  }
  await walk(root, "");
  return files;
}

const ASSET_LOADERS: Record<string, esbuild.Loader> = {
  ".png": "dataurl",
  ".jpg": "dataurl",
  ".jpeg": "dataurl",
  ".gif": "dataurl",
  ".svg": "dataurl",
  ".webp": "dataurl",
  ".woff": "dataurl",
  ".woff2": "dataurl",
};

/**
 * Bundle `<appDir>/<entry>` into `<appDir>/dist/` (bundle.js [+ bundle.css] and a
 * generated index.html shell that mounts into <div id="root">). Throws with the
 * esbuild diagnostics if the build fails, so a bad app never silently "installs".
 */
export async function buildAppDir(given: string, entry: string, name: string): Promise<void> {
  // Resolved once, so the containment check below compares like with like: the
  // entry is resolved, and an unresolved directory (`…/x/../app`) failed the
  // check against its own entry, as "outside the app directory".
  const appDir = path.resolve(given);
  const entryAbs = path.resolve(appDir, entry);
  // Keep the entry inside the app dir (no escaping the project).
  if (entryAbs !== appDir && !entryAbs.startsWith(appDir + path.sep)) {
    throw new Error(`entry "${entry}" is outside the app directory`);
  }
  const outdir = path.join(appDir, "dist");
  // `force` already makes an absent dist/ a no-op; any other failure is real.
  await fs.rm(outdir, { recursive: true, force: true });

  const result = await esbuild.build({
    entryPoints: { bundle: entryAbs },
    bundle: true,
    format: "iife",
    outdir,
    jsx: "automatic",
    nodePaths: [path.join(REPO, "node_modules")],
    minify: true,
    sourcemap: false,
    logLevel: "silent",
    loader: ASSET_LOADERS,
    define: { "process.env.NODE_ENV": '"production"' },
  });
  if (result.errors.length) {
    throw new Error(`App build failed: ${result.errors.map((e) => e.text).join("; ")}`);
  }

  const hasCss = await pathExists(path.join(outdir, "bundle.css"));
  const safeTitle = name.replace(/[<>&"]/g, "");
  const cssLink = hasCss ? '<link rel="stylesheet" href="bundle.css"/>' : "";
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"/>` +
    `<meta name="viewport" content="width=device-width, initial-scale=1"/>` +
    `<title>${safeTitle}</title>${cssLink}</head>` +
    `<body><div id="root"></div><script src="bundle.js"></script></body></html>`;
  // Atomic like every write under data/ (esbuild's own outputs are fresh inodes
  // after the rm above, so they cannot write through a DataFS hardlink).
  await writeFileAtomic(path.join(outdir, "index.html"), html);
}
