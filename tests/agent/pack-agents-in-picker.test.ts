// BOS's design roles are in Settings → Agents, and delegatable, from any module instance.
//
//   npm run test:unit -- tests/agent/pack-agents-in-picker.test.ts
//
// HISTORY. `architect`, `architect-reviewer` and `ui-designer` once moved out of
// seed/agents/ into the spec-kit PACK (ecac56173), which made them reachable only
// through the pack's agent root — and a route instance that had not run
// instrumentation registered the pack's METHOD without its agents, so the picker
// and delegation lost them (registerBuiltinPackAgents is that fix).
//
// 089 moved them back to core: they serve every method, not spec-kit's alone, so
// they are BOS's own seeded agents now. This file keeps the original guard — a
// cold instance (no instrumentation) still lists and delegates to them — and adds
// that they are no longer attributed to a pack.
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";

const ROLE_AGENTS = ["architect", "architect-reviewer", "ui-designer"];

/** A module instance with NOTHING registered — exactly what a route handler
 *  that did not run instrumentation starts from. */
function coldInstance(): void {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
}

test("the agent picker lists BOS's design roles, from a cold instance", async () => {
  const { cleanup } = useTestDataDir("role-agents-picker");
  try {
    coldInstance();
    const { GET } = await import("../../src/app/api/subagents/route");
    const body = (await (await GET()).json()) as { subAgents: { id: string }[] };
    const ids = body.subAgents.map((a) => a.id);
    for (const id of ROLE_AGENTS) expect(ids, `${id} must be visible in Settings → Agents`).toContain(id);
    expect(ids, "the Devil's Advocate is retired (089)").not.toContain("devil-s-advocate");
  } finally {
    await cleanup();
  }
});

test("and as BOS's own, not a pack's", async () => {
  const { cleanup } = useTestDataDir("role-agents-picker-source");
  try {
    coldInstance();
    const { GET } = await import("../../src/app/api/subagents/route");
    const body = (await (await GET()).json()) as { subAgents: { id: string; packId?: string }[] };
    for (const id of ROLE_AGENTS) {
      expect(body.subAgents.find((a) => a.id === id)?.packId, `${id} belongs to no pack`).toBeUndefined();
    }
  } finally {
    await cleanup();
  }
});

test("delegation sees them too — the picker is not a second registry", async () => {
  const { cleanup } = useTestDataDir("role-agents-delegatable");
  try {
    coldInstance();
    const { listDelegatableAgents } = await import("../../src/lib/agent/subagents/store");
    const ids = (await listDelegatableAgents()).map((a) => a.id);
    for (const id of ROLE_AGENTS) expect(ids, `${id} must be delegatable from a cold instance`).toContain(id);
  } finally {
    await cleanup();
  }
});
