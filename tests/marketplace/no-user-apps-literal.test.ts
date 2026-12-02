// No code knows a marketplace called `user-apps` any more (071, SC-001).
//
//   npm run test:unit -- tests/marketplace/no-user-apps-literal.test.ts
//
// `data/user-apps` played five roles — the local marketplace, the trust
// boundary, the item write target, the item spec stores, the branch-coupled
// repo — each through its own hardcoded path. 071 made every writable
// marketplace a folder under `data/user-marketplaces/<id>/`, found by listing,
// and `user-apps` became an ordinary id there. A literal that survives is a
// special case that survived: a second code path for one marketplace that the
// others do not get, or a comment describing a layout that no longer exists.
//
// The only code that may still say it is the code whose job is the OLD layout:
// the migration, and the two places that run or demand it.
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = process.cwd();
const SCANNED = ["src", "tools/supervisor", "seed", "bastion/src"];

const ALLOWED: Record<string, string> = {
  "tools/migrate/071-user-marketplaces.mjs": "the migration itself",
  "tools/supervisor/lib/data-migrations.mjs": "runs the migration at Supervisor startup",
  "src/lib/boot/steps.ts": "refuses to boot on the legacy layout, naming it",
};

function* files(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "__tests__") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) yield* files(p);
    else if (/\.(ts|tsx|mjs|js|cjs|md|json|sh)$/.test(name)) yield p;
  }
}

test("nothing outside the migration names `user-apps`", () => {
  const hits: string[] = [];
  for (const dir of SCANNED) {
    for (const file of files(join(ROOT, dir))) {
      const rel = relative(ROOT, file);
      if (ALLOWED[rel]) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (line.includes("user-apps")) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
  }
  expect(hits, hits.join("\n")).toEqual([]);
});
