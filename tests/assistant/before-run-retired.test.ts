// `beforeRun` is deleted, not deprecated (060 FR-012, ADR-6; design §8 row 8).
//
//   npm run test:unit -- tests/assistant/before-run-retired.test.ts
//
// It and `injectContext` answer the same need — put something in front of the
// model that is not in the transcript — and BOS is allowed exactly one
// mechanism per concept (AGENTS.md §1.3). Keeping both would leave the worse
// one as the obvious choice, because it is the one that has been there longer:
//
//   - `beforeRun` hands over the WHOLE array and trusts what comes back, so a
//     hook can silently drop a tool result and malform the request;
//   - it offers no way to say WHERE, so "the last thing the model reads" is
//     not expressible;
//   - it runs once per RUN, so a multi-step run's later turns see stale
//     context;
//   - its result becomes the array the loop works from, so "never persisted"
//     was a property of the caller's care, not of the design.
//
// A deprecation path would have preserved all four. It has no implementer in
// BOS and no item plugin ships one (they are 057-era), so there is nothing to
// migrate — which is exactly why this is the moment to remove it. See
// tests/assistant/context-injections.test.ts for what replaced it.

import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { HOOK_CLASSES, HOOK_POINTS } from "../../src/lib/assistant/hooks";

const ROOT = join(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === ".tmp" || name === "node_modules" ? [] : sourceFiles(p);
    return /\.(ts|tsx|md)$/.test(name) ? [p] : [];
  });
}

test("it is not a hook point, and has no class", () => {
  expect([...HOOK_POINTS]).not.toContain("beforeRun");
  expect(Object.keys(HOOK_CLASSES)).not.toContain("beforeRun");
  // The replacement is there in its place, as a contributor.
  expect([...HOOK_POINTS]).toContain("injectContext");
  expect(HOOK_CLASSES.injectContext).toBe("contributor");
});

test("no CODE references it, and no doc offers it as a hook", () => {
  // Comments are stripped, like tests/gitops/bare-cache-path.test.ts and
  // tests/os/chats-dir-single-source.test.ts: recording WHY a thing was
  // removed necessarily names the removed thing, and prose that says "this is
  // gone" is the opposite of a leftover. What must not survive is a live
  // reference — a hook declared, composed, bound or called.
  //
  // Markdown is checked whole, because a doc has no such distinction: a page
  // that still lists `beforeRun` is telling an author to write one. The one
  // page that records the retirement is named here.
  const docsRecordingTheRemoval = new Set(["docs/dev/plugins/plugin-pipeline.md"]);
  const offenders: string[] = [];
  for (const root of ["src", "tests", "e2e", "docs", "seed"]) {
    for (const file of sourceFiles(join(ROOT, root))) {
      const rel = relative(ROOT, file).split("\\").join("/");
      if (rel === "tests/assistant/before-run-retired.test.ts" || docsRecordingTheRemoval.has(rel)) continue;
      const raw = readFileSync(file, "utf8");
      const text = rel.endsWith(".md")
        ? raw
        : raw.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
      text.split("\n").forEach((line, i) => {
        if (/\bbeforeRun\b/.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim()}`);
      });
    }
  }
  expect(offenders, "beforeRun is retired (060 FR-012) — use injectContext").toEqual([]);
});

test("afterRun stays — it is a different concept", () => {
  // Symmetry of NAME is not symmetry of purpose: afterRun observes and may
  // amend the final response, which nothing else does. Retiring it for tidiness
  // would be deleting a mechanism that has a user.
  expect([...HOOK_POINTS]).toContain("afterRun");
  expect(HOOK_CLASSES.afterRun).toBe("contributor");
});
