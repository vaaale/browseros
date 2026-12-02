import "server-only";
import { mkdirSync, promises as fs } from "node:fs";
import path from "node:path";
import { dataDir } from "@/os/data-dir";

// The content workspace: where `contentOnly` developer runs write, and the ONLY
// place app_build reads a project from.
//
// One module owns both halves because they are one contract. A run is told
// "your working directory is X, never write outside it" (claude-runner.ts), and
// app_build then installs what the run reports. When app_build accepted any
// path, that contract was one-sided: the run was confined, the reader was not,
// so any directory the BOS process could read could be installed as an item,
// committed to the user's marketplace repository and pushed to its remote.

/** The root every `contentOnly` run's directory lives under. */
export function contentWorkspaceRoot(): string {
  return path.join(dataDir(), "harness", "content");
}

/** Where a `contentOnly` run works: its own directory under `dataDir()`, never
 *  BOS's checkout. Exported so the "outside the source tree" property is pinned
 *  rather than assumed — that property is the whole point, and when it was
 *  absent the symptom appeared somewhere else entirely (a blocked build of an
 *  unrelated preview branch).
 *
 *  Created here, not by the CLI: spawning with a cwd that does not exist fails
 *  with a bare ENOENT that names nothing useful. Kept after the run — it holds
 *  whatever the agent produced, which is usually the item being installed. */
export function contentOnlyWorkDir(runId: string): string {
  const dir = path.join(contentWorkspaceRoot(), runId.replace(/[^a-zA-Z0-9._-]/g, "-"));
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * `dir`, resolved through every link, when it lies inside a run's workspace —
 * otherwise an error naming the workspace.
 *
 * Resolved with `realpath`, not `path.resolve`: `..` segments and a link inside
 * the workspace that points out of it both have to be judged by where they
 * actually lead. The workspace root itself is refused too — it holds every
 * run's output, and a project is one run's.
 */
export async function resolveInContentWorkspace(dir: string): Promise<string> {
  const root = contentWorkspaceRoot();
  const refuse = () =>
    new Error(
      `"${dir}" is not inside a developer run's workspace (${root}). app_build reads only what a contentOnly ` +
        `developer run wrote in its own working directory — pass the absolute path that run reported.`,
    );
  let rootReal: string;
  try {
    rootReal = await fs.realpath(root);
  } catch (err) {
    // No workspace yet: no run has written anything, so nothing can be inside it.
    if ((err as NodeJS.ErrnoException).code === "ENOENT") throw refuse();
    throw err;
  }
  const real = await fs.realpath(dir);
  const rel = path.relative(rootReal, real);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw refuse();
  return real;
}
