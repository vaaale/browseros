// The unit suite's scratch directories: `tests/**/.tmp*/` (gitignored), where
// fixtures make their data dirs (tests/services/_test-env.ts useTestDataDir and
// its kin). Everything a test makes there must be gone when it ends: the global
// teardown fails the run on what is left (tests/test-scratch.test.ts says why —
// a dangling link left under the checkout fails `next build`).

import { chmodSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, relative } from "node:path";

/** The suite's own tests/ directory — where the real scratch dirs are. */
export const TESTS_DIR = __dirname;

/** Every `.tmp*` directory under `root`, at any depth (not entering one). */
export function scratchDirs(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.name.startsWith(".tmp")) out.push(p);
      else walk(p);
    }
  };
  walk(root);
  return out;
}

/** What is left in the scratch dirs — one path (relative to `root`) per entry. */
export function leftovers(root: string): string[] {
  return scratchDirs(root).flatMap((d) => readdirSync(d).map((n) => relative(root, join(d, n))));
}

/** Make a tree removable: a test that provokes EACCES leaves a directory it
 *  made read-only, and `rmSync` cannot empty one. Links are not followed. */
function writable(p: string): void {
  if (!lstatSync(p).isDirectory()) return;
  chmodSync(p, 0o755);
  for (const n of readdirSync(p)) writable(join(p, n));
}

/** Remove the scratch dirs. */
export function clearScratch(root: string): void {
  for (const d of scratchDirs(root)) {
    writable(d);
    rmSync(d, { recursive: true, force: true });
  }
}
