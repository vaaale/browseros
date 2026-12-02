// The `runAll()` suites under src/**/__tests__/ actually run.
//
//   npm run test:unit -- tests/legacy-runall-suites.test.ts
//
// Nine test files beside their modules export a `runAll()` instead of being
// Playwright specs, and playwright.unit.config.ts says so plainly: "no runner
// was ever wired to them". A test nobody runs passes forever, and asserts
// whatever the code did when it was written — one of them pinned a swallowed
// error ("loader error should degrade to empty state") as the intended
// behaviour. Each is run here, as one test per suite.

import "./services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { useTestDataDir } from "./services/_test-env";

const SUITES: Record<string, () => Promise<{ runAll: () => Promise<void> | void }>> = {
  "scratchpad handlers": () => import("../src/lib/agent/scratchpad/__tests__/handlers.test"),
  "scratchpad replay": () => import("../src/lib/agent/scratchpad/__tests__/replay.test"),
  "tool state": () => import("../src/lib/agent/__tests__/tool-state.test"),
  "surface agents": () => import("../src/lib/assistant/client/__tests__/surface-agents.test"),
  "agent loop": () => import("../src/lib/assistant/__tests__/agent-loop.test"),
  "delegation timeout": () => import("../src/lib/assistant/__tests__/delegation-timeout.test"),
  "inner loop": () => import("../src/lib/assistant/__tests__/inner-loop.test"),
  "drive adapter": () => import("../src/lib/integrations/__tests__/drive-adapter.test"),
  "oauth delta scope": () => import("../src/lib/integrations/__tests__/oauth-delta-scope.test"),
};

for (const [name, load] of Object.entries(SUITES)) {
  test(`runAll suite: ${name}`, async () => {
    // Two suites set BOS_E2E_SCRIPTED at import and never reset it; a worker
    // is shared across test files, so restore it rather than leak it.
    const previous = process.env.BOS_E2E_SCRIPTED;
    // Every data path sandboxed: an agent loop selects its hooks (057), which
    // reads plugins.json — never the developer's real data dir.
    const env = useTestDataDir(`runall-${name.replace(/\W+/g, "-")}`);
    try {
      const { runAll } = await load();
      await runAll();
    } finally {
      await env.cleanup();
      if (previous === undefined) delete process.env.BOS_E2E_SCRIPTED;
      else process.env.BOS_E2E_SCRIPTED = previous;
    }
  });
}

// A suite added later must be added above — or it would never run again.
const WIRED = [
  "src/lib/agent/scratchpad/__tests__/handlers.test.ts",
  "src/lib/agent/scratchpad/__tests__/replay.test.ts",
  "src/lib/agent/__tests__/tool-state.test.ts",
  "src/lib/assistant/client/__tests__/surface-agents.test.ts",
  "src/lib/assistant/__tests__/agent-loop.test.ts",
  "src/lib/assistant/__tests__/delegation-timeout.test.ts",
  "src/lib/assistant/__tests__/inner-loop.test.ts",
  "src/lib/integrations/__tests__/drive-adapter.test.ts",
  "src/lib/integrations/__tests__/oauth-delta-scope.test.ts",
];

test("every runAll() suite under src/ is wired into this file", () => {
  const root = join(__dirname, "..");
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const full = join(dir, n);
      return statSync(full).isDirectory() ? (n === "node_modules" ? [] : walk(full)) : [full];
    });
  const suites = walk(join(root, "src"))
    .filter((f) => /\.test\.ts$/.test(f) && /export (async )?function runAll\b/.test(readFileSync(f, "utf8")))
    .map((f) => relative(root, f))
    .sort();
  expect(suites).toEqual([...WIRED].sort());
});
