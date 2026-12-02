// The repo's own lint rules catch the defect shapes they exist for.
//
//   npm run test:unit -- tests/config/lint-rules.test.ts
//
// Each rule here was added after the same defect was found repeatedly by hand:
//
//  - `bos-lint/no-module-scope-data-path`: `const FILE = path.join(dataDir(), "x.json")`
//    at module level binds whichever data directory was current when the module
//    was first imported. Documented in design-heuristics.md as "found twice",
//    it was then found seven more times — one of them made a unit test write
//    into the developer's real data/voice-config.json.
//
// Driven through ESLint with the repo's eslint.config.mjs, on snippets linted as
// if they lived in src/, so a rule that is defined but not wired in fails here.

import { test, expect } from "@playwright/test";
import { execFile } from "child_process";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");

/** ESLint in its own process, exactly as `npm run lint` runs it — loading it
 *  inside the unit-test runner trips over the runner's module transforms. */
function ruleIds(code: string, file = "src/lib/lint-probe/probe.ts"): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_OPTIONS; // the unit runner's react-server condition is not lint's
    const child = execFile(
      path.join(ROOT, "node_modules", ".bin", "eslint"),
      ["--stdin", "--stdin-filename", path.join(ROOT, file), "--format", "json"],
      { cwd: ROOT, env, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        // Exit code 1 just means "problems found"; anything else is a real failure.
        if (err && (err as { code?: number }).code !== 1) return reject(new Error(`eslint failed: ${stderr || err.message}`));
        const [result] = JSON.parse(stdout) as { messages: { ruleId: string | null; message: string }[] }[];
        resolve(result.messages.map((m) => m.ruleId ?? m.message));
      },
    );
    child.stdin!.end(code);
  });
}

test.describe("bos-lint/no-module-scope-data-path", () => {
  test("a data path computed at module load is an error", async () => {
    const ids = await ruleIds(`
      import path from "path";
      import { dataDir } from "@/os/data-dir";
      export const FILE = path.join(dataDir(), "x.json");
    `);
    expect(ids).toContain("bos-lint/no-module-scope-data-path");
  });

  test("the bare root captured at module load is an error, for every root", async () => {
    for (const fn of ["dataDir", "canonicalDataDir", "specsRoot", "dataClonesDir", "cloneSource"]) {
      const ids = await ruleIds(`
        import { ${fn} } from "@/os/data-dir";
        const ROOT = ${fn}();
        export default ROOT;
      `);
      expect(ids, fn).toContain("bos-lint/no-module-scope-data-path");
    }
  });

  test("resolving it per call is fine", async () => {
    const ids = await ruleIds(`
      import path from "path";
      import { dataDir } from "@/os/data-dir";
      const file = () => path.join(dataDir(), "x.json");
      export function read() { return path.join(dataDir(), "y.json") + file(); }
    `);
    expect(ids).not.toContain("bos-lint/no-module-scope-data-path");
  });
});

// `catch { return {} }` — a catch clause that never binds the error — was the
// shape of most of the data-loss defects fixed alongside this rule (the
// settings store, the voice config, the conversation store, …): it cannot have
// inspected the failure, so "nothing saved" and "could not read" came back as
// the same answer. The `.catch(() => x)` form was already an error; the
// statement form only was when the block was EMPTY.
test.describe("no-restricted-syntax: parameterless catch clause", () => {
  test("a catch that never binds the error is an error, whatever its body", async () => {
    const ids = await ruleIds(`
      export async function read(f: () => Promise<string>): Promise<string> {
        try { return await f(); } catch { return "{}"; }
      }
    `);
    expect(ids).toContain("no-restricted-syntax");
  });

  test("a catch that binds the error and decides about it is fine", async () => {
    const ids = await ruleIds(`
      export async function read(f: () => Promise<string>): Promise<string> {
        try { return await f(); } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") return "{}";
          throw err;
        }
      }
    `);
    expect(ids).not.toContain("no-restricted-syntax");
  });
});

// The files 055 cleaned up leave the lint BASELINE (055 D-5, FR-008, SC-004).
// BASELINE switches the swallow rule OFF for the files that already violated it
// when the rule landed — they are unprotected. These five were cleaned of every
// swallowing catch, so from now on the rule must apply to them: a `catch {}`
// probe linted AS each of them is reported.
test.describe("no-restricted-syntax applies to the files 055 cleaned up", () => {
  const CLEANED = [
    "src/lib/apps/build.ts",
    "src/lib/apps/store.ts",
    "src/lib/iframe-sdk/index.ts",
    "src/plugins/self-heal/index.ts",
    "src/components/apps/settings/AppsTab.tsx",
  ];
  for (const file of CLEANED) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(
        `export async function probe(f: () => Promise<void>): Promise<void> { try { await f(); } catch {} }\n`,
        file,
      );
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});

// The files spec 056 rewrote leave the lint BASELINE (design §3.9): llm.ts lost
// its bare JSON catches with the one tool loop, agent-loop.ts's tool-argument
// parse uses parseJsonOrUndefined, and ProviderSettings.tsx's load shows its
// failure instead of `.catch(() => {})`. From now on the rule applies to them.
test.describe("no-restricted-syntax applies to the files 056 rewrote", () => {
  const CLEANED = ["src/lib/agent/llm.ts", "src/lib/assistant/agent-loop.ts", "src/components/apps/ProviderSettings.tsx"];
  for (const file of CLEANED) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(
        `export async function probe(f: () => Promise<void>): Promise<void> { try { await f(); } catch {} }\n`,
        file,
      );
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});

// The files spec 057 touches leave the lint BASELINE (FR-023; design §3.12):
// each was cleaned of every swallowing catch in the change that touched it.
// From then on the rule applies to it.
test.describe("no-restricted-syntax applies to the files 057 cleaned up", () => {
  const CLEANED = [
    "src/lib/scheduler/lock.ts",
    "src/system/items/installed.ts",
    "src/lib/specs/item-stores.ts",
    "src/core/service/ServiceManager.ts",
    "src/lib/assistant/tools/server/delegate-common.ts",
    "src/app/apps/[...slug]/route.ts",
    "src/components/apps/IframeApp.tsx",
    "src/app/api/apps/[id]/capabilities/route.ts",
    "src/lib/logging/services/logging-service.ts",
    "src/lib/logging/sinks/file-log-sink.ts",
    "src/app/api/logs/route.ts",
    "src/system/marketplace/install/bundledAssets.ts",
    "src/lib/agent/subagents/store.ts",
    "src/system/marketplace/install/symlinkManager.ts",
    "src/lib/assistant/gate.ts",
    "src/components/apps/settings/AssistantTab.tsx",
    "src/components/apps/settings/assistant/AgentDetails.tsx",
  ];
  for (const file of CLEANED) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(
        `export async function probe(f: () => Promise<void>): Promise<void> { try { await f(); } catch {} }\n`,
        file,
      );
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});

// The file spec 065 touches leaves the lint BASELINE: memory search's two bare
// catches (an episode read, the Episodes listing) took every failure for
// "absent"; they now expect ENOENT only. From now on the rule applies to it.
test.describe("no-restricted-syntax applies to the files 065 cleaned up", () => {
  for (const file of ["src/lib/agent/memory/search.ts"]) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(
        `export async function probe(f: () => Promise<void>): Promise<void> { try { await f(); } catch {} }\n`,
        file,
      );
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});

// The files the spec-store branch fix touched leave the lint BASELINE (AGENTS.md
// §1.2: a file is taken off it when it is touched, its sites fixed in that
// change): the specs route, the spec server tools, and Build Studio's history
// dialog, whose two loads read every failure as "Could not load" with no cause.
test.describe("no-restricted-syntax applies to the files the spec-store branch fix touched", () => {
  for (const file of ["src/app/api/specs/route.ts", "src/lib/assistant/tools/server/specs.ts", "src/apps/build-studio/HistoryDialog.tsx"]) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(
        `export async function probe(f: () => Promise<void>): Promise<void> { try { await f(); } catch {} }\n`,
        file,
      );
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});

// The e2e rig is infrastructure, not a test: it provisions the instance every
// e2e run trusts, and tears it down. It sat outside the rule's `files`, so its
// swallows went unflagged — health polls that took "refused" and "broken" for
// the same "not yet", a kill fallback that could not tell "already gone" from
// "not allowed" (found by 057 T037, beside a log handle it never closed).
test.describe("no-restricted-syntax applies to the e2e rig", () => {
  for (const file of ["e2e/rig/rig.mjs", "e2e/rig/env.mjs", "e2e/rig/cli.mjs"]) {
    test(`a swallowing catch in ${file} is reported`, async () => {
      const ids = await ruleIds(`export async function probe(f) { try { await f(); } catch {} }\n`, file);
      expect(ids).toContain("no-restricted-syntax");
    });
  }
});
