// A tool missing from the capabilities registry was visible to EVERY agent.
//
// visibleTools (src/lib/assistant/tools.ts) applied an agent's allowlist only
// to registry tools; anything else passed, by a rule meant for discovery and
// UI tools. But 21 real server tools had no registry entry (the inventory in
// tests/agent/tool-capability-coverage.test.ts) — git_push, git_merge,
// git_sync, skill_patch, emit_event, … — so every agent held them, granted by
// no allowlist. On production (2026-10-13) the "least-privilege" okf-ingest
// agent's FIRST call, run after run, was skill_patch; Build Studio pushed with
// git_push five times; DevOps patched skills with skill_patch.
//
// Deny by default: a tool is offered to an agent only if its allowlist grants
// it, or it is one of the named always-visible tools. git_* and skill_patch go
// to no agent (the memory loops keep their own skill_patch — they never pass
// through this gate).
//   npm run test:unit -- tests/assistant/unregistered-tools-hidden.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { assistantTools } from "../../src/lib/assistant/registry";
import { visibleTools, ALWAYS_VISIBLE_TOOLS } from "../../src/lib/assistant/tools";
import { listCapabilities } from "../../src/lib/agent/capabilities-registry";

const nothingGranted = () => ({
  allow: new Set<string>(),
  deferred: new Set<string>(),
  registryIds: new Set(listCapabilities().map((c) => c.id)),
  descriptions: {},
});

test("an agent granted NOTHING sees only the named always-visible tools", () => {
  const seen = visibleTools(assistantTools(), nothingGranted(), new Set()).map((t) => t.name).sort();
  expect(seen).toEqual([...ALWAYS_VISIBLE_TOOLS].filter((n) => n in assistantTools()).sort());
});

test("git_* and skill_patch reach no agent, whatever its allowlist says", () => {
  const tools = assistantTools();
  const leaky = Object.keys(tools).filter((n) => n.startsWith("git_") || n === "skill_patch");
  expect(leaky.length, "the tools exist — this guards their visibility, not their existence").toBeGreaterThan(0);
  const gate = { ...nothingGranted(), allow: new Set(leaky) };
  const seen = visibleTools(tools, gate, new Set()).map((t) => t.name);
  expect(seen.filter((n) => leaky.includes(n))).toEqual([]);
});
