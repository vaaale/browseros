// REPRODUCTION: spec-kit's own agents are missing from Settings → Agents.
//
// `architect`, `architect-reviewer` and `ui-designer` moved out of seed/agents/
// and into the spec-kit PACK when method packs landed (ecac56173). The pack
// asks for them to be visible:
//
//   seed/method-packs/spec-kit/method.json
//     "agents": ["build-studio","architect","architect-reviewer","ui-designer",…]
//     "agentVisibility": "picker"
//
// and agentRoots() does include pack roots in the picker. Yet on the live
// deployment `GET /api/subagents` returns 11 agents, every one of them
// `source: "This deployment"`, and not one pack agent.
//
// TWO FUNCTIONS REGISTER THE BUILT-IN PACK, AND ONLY ONE REGISTERS ITS AGENTS:
//
//   registerBuiltinPack()   registerMethod() + registerPackAgentRoot()
//                           — called from src/instrumentation.ts, once, at boot
//   ensureBuiltinMethod()   registerMethod() only
//                           — the REPAIR path, called by routes precisely
//                             because (api/workflows/route.ts's own comment)
//                             they "get separate module instances under Next"
//
// So an instance that did not run instrumentation resolves the spec-kit METHOD
// perfectly and has no idea the pack ships agents. /api/subagents calls neither,
// which is why the picker is missing them. Unit tests never run instrumentation
// either — so this file reproduces the deployment's condition by construction.
//
//   npm run test:unit -- tests/agent/pack-agents-in-picker.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { useTestDataDir } from "../services/_test-env";
import { __resetPackAgentRootsForTest } from "../../src/lib/agent/subagents/roots";
import { __resetMethodsForTest } from "../../src/lib/specs/method/registry";

/** The pack's four process agents, as they sit on disk today. */
const SPEC_KIT_AGENTS = ["architect", "architect-reviewer", "devil-s-advocate", "ui-designer"];

/** A module instance with NOTHING registered — exactly what a route handler
 *  that did not run instrumentation starts from. */
function coldInstance(): void {
  __resetMethodsForTest();
  __resetPackAgentRootsForTest();
}

test("the agent picker lists the built-in pack's agents", async () => {
  const { cleanup } = useTestDataDir("pack-agents-picker");
  try {
    coldInstance();
    const { GET } = await import("../../src/app/api/subagents/route");
    const body = (await (await GET()).json()) as { subAgents: { id: string; sourceRoot?: string }[] };
    const ids = body.subAgents.map((a) => a.id);

    for (const id of SPEC_KIT_AGENTS) {
      expect(ids, `${id} ships with spec-kit and must be visible in Settings → Agents`).toContain(id);
    }
  } finally {
    cleanup();
  }
});

test("and attributes them to the pack, not to this deployment", async () => {
  const { cleanup } = useTestDataDir("pack-agents-picker-source");
  try {
    coldInstance();
    const { GET } = await import("../../src/app/api/subagents/route");
    const body = (await (await GET()).json()) as { subAgents: { id: string; sourceRoot?: string; packId?: string }[] };
    const architect = body.subAgents.find((a) => a.id === "architect");

    // The label is what the picker groups by: an agent the user cannot edit
    // (it belongs to a pack) must not read as one of their own.
    expect(architect?.packId, "carries the pack it came from").toBe("spec-kit");
    expect(architect?.sourceRoot, "and is labelled by that pack, not 'This deployment'").not.toBe("This deployment");
  } finally {
    cleanup();
  }
});

test("delegation sees them too — the picker is not a second registry", async () => {
  const { cleanup } = useTestDataDir("pack-agents-delegatable");
  try {
    coldInstance();
    const { listDelegatableAgents } = await import("../../src/lib/agent/subagents/store");
    const ids = (await listDelegatableAgents()).map((a) => a.id);
    for (const id of SPEC_KIT_AGENTS) {
      expect(ids, `${id} must be delegatable from a cold instance`).toContain(id);
    }
  } finally {
    cleanup();
  }
});
