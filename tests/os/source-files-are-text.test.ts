// Source files contain no raw NUL bytes.
//
//   npm run test:unit -- tests/os/source-files-are-text.test.ts
//
// Five modules used a literal NUL character as a separator inside a string,
// template or regex literal (`cleaned.join("␀")`) instead of the escape
// "\u0000". The runtime value is identical, but git, grep and editors then
// treat the file as BINARY: `git diff` shows "Binary files differ", review
// sees nothing, and a search for any symbol in the file finds nothing — which
// is how this was found. Write the escape.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "../..");
const SKIP = new Set(["node_modules", ".git", ".next", "data", "graphify-out", "test-results", "bos-worktrees", "bos-data-clones", "specs"]);

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (SKIP.has(name) || name.startsWith(".tmp")) return [];
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return files(full);
    return /\.(ts|tsx|mjs|js|cjs|md|json)$/.test(name) ? [full] : [];
  });
}

test("no source file contains a raw NUL byte", () => {
  const offenders = ["src", "tests", "tools", "e2e", "seed", "docs"]
    .flatMap((d) => files(join(ROOT, d)))
    .filter((f) => readFileSync(f).includes(0))
    .map((f) => relative(ROOT, f));
  expect(offenders).toEqual([]);
});
