// A review that finds a real defect has nowhere to put it.
//
// Mode 1's only output is `submit_review_report` → markdown under
// /Documents/BOS Improvements/, and (conversation-review.ts:21) "nothing in BOS
// reads [those] programmatically". So the scheduled reviewer can diagnose a
// genuine BOS defect perfectly and the outcome is a file nobody opens. It holds
// no `skill_patch`, no agent-prompt write, and no `self_heal_request`.
//
// The fix is to ESCALATE rather than to let a reviewer edit: BOS already has
// exactly one "something is wrong, change it" pipeline, with intake, dedupe,
// cost caps, scope classification, TDD-required fixes and user approval of an
// exact before/after edit. A second path where a review patches prompts
// directly is the parallel-mechanism failure this codebase is most burned by —
// and a reviewer that edits is no longer an independent pass.
//
// Granting the tool exposes it in BOTH of the agent's modes, so the second test
// closes the bypass that opens: `self_heal_request` lets the CALLER name the
// conversation (`input.conversationId ?? ctx.conversationId`), which means a
// Mode-2 run — whose own conversation is marked self-heal-origin — could open a
// case about itself simply by naming a different conversation. A re-entrancy
// guard the model can switch off by filling in a field is not a guard.
//
//   npm run test:unit -- tests/self-heal/reviewer-escalation.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { readFileSync } from "fs";
import { useSelfHealTestRoot } from "./_test-env";
import { useTestDataDir } from "../services/_test-env";
import { selfHealTools } from "../../src/lib/assistant/tools/server/self-heal";
import { listCases } from "../../src/lib/self-heal/store";
import * as intake from "../../src/lib/self-heal/intake";
import type { ToolContext } from "../../src/lib/assistant/tools";

/* eslint-disable @typescript-eslint/no-require-imports */
function agentStore(): typeof import("../../src/lib/agent/subagents/store") {
  const id = require.resolve("../../src/lib/agent/subagents/store");
  delete require.cache[id];
  return require(id) as typeof import("../../src/lib/agent/subagents/store");
}

test("the reviewer can open a healing case — a finding has somewhere to go", async () => {
  const { dir, cleanup } = useTestDataDir("reviewer-escalation-tools");
  try {
    await agentStore().listSubAgents();
    const src = readFileSync(join(dir, "agents", "conversation-reviewer", "AGENT.md"), "utf8");
    expect(src, "a review with no escalation path produces an unread markdown file").toContain("self_heal_request");

    // And the lesson from the architect-reviewer defect fixed in this same
    // branch: a tool that appears ONLY in the frontmatter does not get used.
    // That agent held app_spec_read the whole time, was told by find_tools that
    // it held it, and still called file_read — because its prompt body named
    // file_read and never named app_spec_read. Granting a capability without
    // instructing its use is granting nothing.
    const body = src.slice(src.indexOf("\n---", src.indexOf("---") + 3) + 4);
    for (const id of ["conversation_query", "conversation_event", "self_heal_request"]) {
      expect(body, `the prompt must tell the reviewer when to use ${id}, not just allow it`).toContain(id);
    }
  } finally {
    cleanup();
  }
});

test("a Mode-2 run cannot open a case by naming someone else's conversation", async () => {
  const root = useSelfHealTestRoot("reviewer-escalation-reentrancy");
  try {
    root.writeConfig({ enabled: true, "triggers.explicit": true });
    const { saveConversationMessages } = await import("../../src/lib/assistant/conversation-store");
    const { markSelfHealConversation } = await import("../../src/lib/self-heal/reentrancy");
    await saveConversationMessages("c-self-heal-diag-0001", "conversation-reviewer", [{ id: "m", role: "user", content: "diagnose" }]);
    await markSelfHealConversation("c-self-heal-diag-0001", { role: "diagnostician", caseId: "0001" });

    const tool = selfHealTools().self_heal_request;
    const ctx = { conversationId: "c-self-heal-diag-0001", runId: "r", agentId: "conversation-reviewer" } as unknown as ToolContext;
    const raw = await tool.execute!(
      // The bypass: the RUN is self-heal-origin, but the argument names an
      // innocent conversation.
      { description: "the architect-reviewer web-searches BOS internals", conversationId: "c-ordinary-user-chat" },
      ctx,
    );
    const out = typeof raw === "string" ? raw : raw.text;

    expect(out).toMatch(/cannot report problems about itself|self-heal/i);
    expect(await listCases(), "no case may be created from inside a self-heal run").toEqual([]);
  } finally {
    await root.cleanup();
  }
});

// The `diagnose` seam MUST be stubbed here. Opening a case launches Phase A,
// which runs the Diagnostician fire-and-forget (ADR-1/R4) — so with the default
// hook this test started a REAL Diagnostician run (a model call, AGENTS.md §3)
// that outlived the test. Its awaits are not on the store's promise chain, so
// `cleanup`'s drain could not wait for them: ~100 ms later, with BOS_DATA_DIR
// already pointing at the next test's root, it wrote `diagnosing` onto case
// 0001 THERE (case ids restart per root). Whichever self-heal test ran next in
// the worker then read a status it never set:
//
//   stopped-state.test.ts › Stop (FR-034) › kills the run, records `stopped`…
//     Expected: "bs-pipeline"   Received: "diagnosing"
//
// Deterministic with one worker:
//   npm run test:unit -- tests/self-heal/reviewer-escalation.test.ts tests/self-heal/stopped-state.test.ts --workers=1
test("an ordinary run still opens a case normally", async () => {
  const root = useSelfHealTestRoot("reviewer-escalation-ok");
  const handedToDiagnosis: string[] = [];
  intake._setSpineAgentHooksForTests({
    diagnose: async (caseId) => {
      handedToDiagnosis.push(caseId);
      return { ok: false };
    },
  });
  try {
    root.writeConfig({ enabled: true, "triggers.explicit": true });
    const tool = selfHealTools().self_heal_request;
    const ctx = { conversationId: "c-ordinary", runId: "r", agentId: "conversation-reviewer" } as unknown as ToolContext;
    const raw = await tool.execute!({ description: "bos_app_launch drops its file parameter" }, ctx);
    const out = typeof raw === "string" ? raw : raw.text;

    expect(out).toMatch(/Created case/i);
    const cases = await listCases();
    expect(cases).toHaveLength(1);
    // …and the case went on to diagnosis, which is what "normally" means.
    await expect.poll(() => handedToDiagnosis).toEqual([cases[0].id]);
  } finally {
    intake._setSpineAgentHooksForTests(null);
    await root.cleanup();
  }
});
