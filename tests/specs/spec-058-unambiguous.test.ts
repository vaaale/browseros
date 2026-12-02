// `058` names ONE spec (059 FR-026, SC-008).
//
//   npm run test:unit -- tests/specs/spec-058-unambiguous.test.ts
//
// For a while it named two. 057 wrote forward-references to "058" meaning
// app-owned conversations — the spec it had deliberately stopped short of —
// while `core-platform/058-spawn-helper` took the number for real, and ~48
// references plus `e2e/058-spawn-helper.spec.ts` came to mean the process
// helper by it. A reader hitting "spec 058" in `chats-dir.ts` and then in
// `mcp/stdio-transport.ts` had no way to know they were different documents.
//
// The surviving rule: a comment may say 058 (the spawn helper) and it may say
// conversation, but not both — that pairing is exactly the collision.
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const ROOT = join(__dirname, "../..");
const ROOTS = ["src", "tests", "e2e"];

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return name === "node_modules" || name === ".tmp" ? [] : sourceFiles(full);
    return /\.(ts|tsx|mjs|cjs)$/.test(name) ? [full] : [];
  });
}

test("no line names 058 and a conversation in the same breath", () => {
  const offenders: string[] = [];
  for (const root of ROOTS) {
    for (const file of sourceFiles(join(ROOT, root))) {
      const rel = relative(ROOT, file);
      // The spawn helper's own spec files are allowed to say both: its tests
      // legitimately mention conversations while being about 058.
      // …and this file, which necessarily names both to forbid the pairing.
      if (rel.includes("058-spawn-helper") || rel.endsWith("spec-058-unambiguous.test.ts")) continue;
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, i) => {
          if (!/(?<!FR-)(?<!\w)058(?!\d)/.test(line)) return;
          if (!/conversation/i.test(line)) return;
          offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
  }
  expect(offenders, `058 is the spawn helper; app-owned conversations are 059:\n${offenders.join("\n")}`).toEqual([]);
});

test("the app-owned-conversation modules point at 059", () => {
  // The forward-references 057 left behind, now pointing at the spec that
  // actually exists.
  for (const rel of [
    "src/os/chats-dir.ts",
    "src/lib/assistant/conversation-access.ts",
    "src/lib/assistant/conversation-location.ts",
    "src/lib/bos-plugins/item-data.ts",
  ]) {
    expect(readFileSync(join(ROOT, rel), "utf8"), `${rel} should cite 059`).toMatch(/\b059\b/);
  }
});
