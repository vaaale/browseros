// Nothing in BOS still states or implements the old allow-list reading, or the
// removed knowledge-base capability (072 SC-001, FR-003).
//
//   npm run test:unit -- tests/agent/no-old-allowlist-rule.test.ts
//
// The old rule survived for months as one sentence in a file header
// ("The invariant everywhere: an UNSET or EMPTY allowlist means 'all'") and in
// the grids' `isImplicitAll`. A rule a comment still teaches gets
// re-implemented by the next reader. `docs/plans/` is excluded: design records
// describe the old state on purpose.

import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(__dirname, "..", "..");
const SCAN = ["src", "docs", "seed", "AGENTS.md"];
const SKIP_DIRS = new Set(["node_modules", ".next", "graphify-out", "plans"]);
const TEXT = /\.(ts|tsx|mjs|js|md|json)$/;

const FORBIDDEN: { what: string; re: RegExp }[] = [
  { what: "the old per-field reading", re: /\bemptyReading\b/ },
  { what: "the grids' implicit-all state", re: /\bisImplicitAll\b/ },
  { what: "the knowledge-base permission field", re: /\bkbs\b/ },
  { what: "the knowledge-base catalog", re: /\bkb-catalog\b|\blistKnowledgeBases\b|\bbuildKbIndexBlock\b/ },
  { what: "the old rule in prose", re: /\b(unset|empty|absent|missing)\b[^.\n]{0,40}\bmeans?\b[^.\n]{0,6}["'*]?\ball\b/i },
];

function* files(path: string): Generator<string> {
  const st = statSync(path);
  if (st.isFile()) {
    if (TEXT.test(path)) yield path;
    return;
  }
  for (const name of readdirSync(path)) {
    if (SKIP_DIRS.has(name)) continue;
    yield* files(join(path, name));
  }
}

test("no source, doc or seed file states the old rule or the knowledge-base capability", () => {
  const hits: string[] = [];
  for (const top of SCAN) {
    for (const file of files(join(ROOT, top))) {
      const lines = readFileSync(file, "utf8").split("\n");
      lines.forEach((line, i) => {
        for (const f of FORBIDDEN) if (f.re.test(line)) hits.push(`${relative(ROOT, file)}:${i + 1} — ${f.what}: ${line.trim().slice(0, 120)}`);
      });
    }
  }
  expect(hits, hits.join("\n")).toEqual([]);
});
