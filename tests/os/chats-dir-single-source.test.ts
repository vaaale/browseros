// Where conversations live is decided in ONE place: src/os/chats-dir.ts.
//
//   npm run test:unit -- tests/os/chats-dir-single-source.test.ts
//
// The defect: the path `/Documents/Chats/<id>.json` was written out separately
// in about a dozen modules — the conversation store, the browser's chat client,
// compaction, the memory loop, the conversation-review tool, gitops reconcile,
// self-heal, the messages route, the VFS — each with its own `const CHATS_DIR`.
// AGENTS.md §1.3: copying a path policy is never acceptable, at any count. It
// is also what any later change to conversation storage would have to find
// twelve times (see the roleplay PRD's app-owned conversations).
//
// This scans the source for the path in CODE (comments may still mention it).

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "../..");
const ALLOWED = new Set(["src/os/chats-dir.ts"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" || name === "node_modules" ? [] : sourceFiles(full);
    return /\.(ts|tsx|mjs)$/.test(name) ? [full] : [];
  });
}

/** The file with comments removed, so documentation can keep naming the path. */
function codeOnly(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

test("no module outside src/os/chats-dir.ts spells out where conversations live", () => {
  const offenders = sourceFiles(join(ROOT, "src"))
    .map((f) => relative(ROOT, f))
    .filter((rel) => !ALLOWED.has(rel))
    .filter((rel) => /Documents\/Chats/.test(codeOnly(readFileSync(join(ROOT, rel), "utf8"))));
  expect(offenders).toEqual([]);
});
