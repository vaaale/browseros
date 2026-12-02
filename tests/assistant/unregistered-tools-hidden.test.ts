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
// it, or it is one of the named discovery tools. git_* go to no agent.
//
// skill_patch is no longer among them. It was registered when skill_write_file
// landed beside it (the skill WRITE surface), so it is now GRANTABLE — which is
// not the same as granted: no seeded agent's allowlist names it, and the test
// below pins that an agent given nothing still sees neither write tool. What
// kept okf-ingest from calling it was never the missing registry entry (that
// only made it undiscoverable to agents that DID hold it) — it is this gate.
// The memory loops keep their own skill_patch op and never pass through here.
//   npm run test:unit -- tests/assistant/unregistered-tools-hidden.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { assistantTools } from "../../src/lib/assistant/registry";
import { visibleTools, DISCOVERY_TOOLS } from "../../src/lib/assistant/tools";
import { listCapabilities } from "../../src/lib/agent/capabilities-registry";

const nothingGranted = () => ({
  allow: new Set<string>(),
  deferred: new Set<string>(),
  registryIds: new Set(listCapabilities().map((c) => c.id)),
  descriptions: {},
});

test("an agent granted NOTHING sees only the named discovery tools", () => {
  const seen = visibleTools(assistantTools(), nothingGranted(), new Set()).map((t) => t.name).sort();
  expect(seen).toEqual([...DISCOVERY_TOOLS].filter((n) => n in assistantTools()).sort());
});

test("git_* reaches no agent, whatever its allowlist says", () => {
  const tools = assistantTools();
  const leaky = Object.keys(tools).filter((n) => n.startsWith("git_"));
  expect(leaky.length, "the tools exist — this guards their visibility, not their existence").toBeGreaterThan(0);
  const gate = { ...nothingGranted(), allow: new Set(leaky) };
  const seen = visibleTools(tools, gate, new Set()).map((t) => t.name);
  expect(seen.filter((n) => leaky.includes(n))).toEqual([]);
});

test("the skill WRITE tools are offered only to an agent whose allowlist names them", () => {
  const tools = assistantTools();
  const writeTools = ["skill_write_file", "skill_patch"];
  for (const n of writeTools) expect(tools[n], `${n} exists`).toBeTruthy();

  // Granted nothing: neither is offered, registry entry or not.
  const ungranted = visibleTools(tools, nothingGranted(), new Set()).map((t) => t.name);
  expect(writeTools.filter((n) => ungranted.includes(n))).toEqual([]);

  // Granted explicitly: both arrive. Before they were registered, filterAllowed
  // dropped them from the allowlist that asked for them — granted, instructed,
  // and unreachable.
  const granted = visibleTools(tools, { ...nothingGranted(), allow: new Set(writeTools) }, new Set()).map((t) => t.name);
  expect(writeTools.filter((n) => granted.includes(n)).sort()).toEqual([...writeTools].sort());
});
