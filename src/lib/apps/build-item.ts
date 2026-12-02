import "server-only";
import { installItem, type InstallItemResult } from "./store";
import { readProjectDir } from "./build";

// Build + install an ITEM project a developer sub-agent authored into its
// workspace (app_build). The staging directory root IS the item root — its
// top-level layout is app/, services/, config/, etc., matching the on-disk item
// layout exactly (user-specs/002-service-daemons). Any app facet's entry is
// bundled with esbuild, a service facet is validated (and, off a branch,
// installed and started), and the whole item is installed as a draft, so it
// lands on the conversation's active feature branch and promotes with it.
//
// ONE implementation behind both the route (POST /api/apps/build) and the
// server tool (app_build) — 071 made app_build a server tool so a headless run
// (self-heal) can reach it, and the logic must not fork between the two.

export interface BuildItemInput {
  name: string;
  /** The project directory — inside a developer run's workspace (readProjectDir). */
  dir: string;
  entry?: string;
  icon?: string;
  /** The existing item's id, when rebuilding it. */
  id?: string;
}

export async function buildItemFromDir(input: BuildItemInput, branch: string | undefined): Promise<InstallItemResult> {
  const name = input.name.trim();
  const dir = input.dir.trim();
  if (!name) throw new Error("name is required");
  if (!dir) throw new Error("dir (the project staging directory) is required");
  if (!branch) throw new Error("Building an app needs an active feature branch — call dev_branch_request to set one up, then retry.");

  const files = await readProjectDir(dir);
  if (Object.keys(files).length === 0) throw new Error(`no readable project files found in ${dir}`);

  // Resolve the app build entry (relative to the app/ facet): explicit, else
  // the conventional app/src/main.{tsx,ts}. Absent entirely when the staged
  // item has no app facet at all (e.g. a services-only item).
  const entry =
    input.entry?.trim() || (files["app/src/main.tsx"] ? "src/main.tsx" : files["app/src/main.ts"] ? "src/main.ts" : undefined);
  // App-facet source files are inputs to the build; the build generates the
  // served index.html, so drop any hand-written one to avoid confusion.
  if (entry) delete files["app/index.html"];

  // Declared icons only — a rebuild that says nothing about the icon must leave
  // the item's own icon alone, not overwrite it with a keyword guess.
  const icon = input.icon?.trim() || undefined;
  // Explicit id (from app_list) for rebuilding an already-installed item — its
  // id is fixed at creation and does not track a later rename of its display
  // name, so falling back to slugify(name) would silently create a second,
  // separate, never-installed item instead of updating it.
  const id = input.id?.trim() || undefined;
  return installItem({ name, icon, files, entry, id }, { draft: true, branch });
}
