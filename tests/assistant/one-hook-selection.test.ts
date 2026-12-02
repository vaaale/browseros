// Hooks are composed in ONE place, every agent loop BOS starts gets them, and
// the built-in plugins are listed once (spec 057 FR-006, fact 8; design §3.3,
// §3.6, §8 row 14).
//
//   npm run test:unit -- tests/assistant/one-hook-selection.test.ts
//
// Before 057 only startAssistantRun composed hooks (start-run.ts); the inner
// loop and the headless runner passed none, which is why delegations and
// headless runs had no hooks at all — not by any decision, by omission. And the
// list of built-in plugins was written four times and had drifted: two routes
// imported compaction and memory but not self-heal.
//
// Structural on purpose — these are the "one mechanism" rules (AGENTS.md
// §1.3). What the selection DOES is tested behaviourally in
// run-hook-selection.test.ts and builtin-hook-reach.test.ts.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

const SRC = join(__dirname, "..", "..", "src");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "__tests__" ? [] : sourceFiles(p);
    return /\.(ts|tsx)$/.test(name) ? [p] : [];
  });
}

const rel = (file: string) => relative(SRC, file).split("\\").join("/");

/** Every call of `fn(` in `text` (not its definition), with its argument text. */
function calls(text: string, fn: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`(?<!function )\\b${fn}\\(`, "g");
  for (let m = re.exec(text); m; m = re.exec(text)) {
    let depth = 1;
    let i = m.index + m[0].length;
    for (; i < text.length && depth > 0; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
    }
    out.push(text.slice(m.index + m[0].length, i - 1));
  }
  return out;
}

test("composeHooks is called in src/lib/assistant/run-hooks.ts only", () => {
  const callers = sourceFiles(SRC)
    .filter((file) => calls(readFileSync(file, "utf8"), "composeHooks").length > 0)
    .map(rel);
  expect(callers).toEqual(["lib/assistant/run-hooks.ts"]);
});

test("every agent loop BOS starts is handed its hooks", () => {
  const loopsWithoutHooks = sourceFiles(SRC).flatMap((file) =>
    calls(readFileSync(file, "utf8"), "runAgentLoop")
      .filter((args) => !/\bhooks\b/.test(args))
      .map(() => rel(file)),
  );
  expect(loopsWithoutHooks).toEqual([]);
});

test("the built-in plugins are imported by src/plugins/builtins.ts only", () => {
  const importers = sourceFiles(SRC)
    .filter((file) => /plugins\/(compaction|memory|self-heal)\/init["']/.test(readFileSync(file, "utf8")))
    .map(rel);
  expect(importers).toEqual(["plugins/builtins.ts"]);
});
