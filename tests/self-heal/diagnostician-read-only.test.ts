// The Diagnostician can call only what its job needs: read, report, escalate.
//
// Reproduction: `seed/agents/conversation-reviewer/AGENT.md` — the
// Conversation Reviewer, run headless as self-heal's Diagnostician — granted
//
//     file_write, file_edit, file_patch, agent_delegate, dev_delegate,
//     app_spec_create, memory_save, scratchpad_write, …
//
// while its own prompt says "read-only except for their one report file …
// `agent_delegate`/`dev_delegate` are deliberately absent from your tools" and
// the self-healing spec says it never writes code and never delegates. A
// prompt is not a permission: the run's gate is the agent's `tools` list, so a
// failure signature crafted into a tool error could steer it into writing the
// user's files or delegating a source change.
//
// The seed is fixed, AND an installed copy is fixed: `applySeedAgent` never
// refreshes a copy that reads as edited — and the self-heal / Mode-1 tool
// backfills rewrite this very file, so on a long-lived install it reads as
// edited. A one-shot, marker-guarded revocation takes the grants back there.
//
// Asserted on the run's GATE (`gateFor`), which is what decides the tools a
// Diagnostician run may call.
//
//   npm run test:unit -- tests/self-heal/diagnostician-read-only.test.ts
import "../services/_stub-server-only";
import { test, expect } from "@playwright/test";
import { join } from "path";
import { readFileSync, rmSync, writeFileSync } from "fs";
import { useTestDataDir } from "../services/_test-env";
import { freshModule } from "../services/_fresh-module";
import { gateFor } from "../../src/lib/assistant/gate";

const AGENT_STORE = "../../src/lib/agent/subagents/store";
function agentStore(): typeof import("../../src/lib/agent/subagents/store") {
  return freshModule(require.resolve(AGENT_STORE));
}

const DENIED = [
  "file_write",
  "file_edit",
  "file_patch",
  "agent_delegate",
  "dev_delegate",
  "app_spec_create",
  "memory_save",
  "scratchpad_write",
  "scratchpad_edit",
  "scratchpad_delete",
  "bos_app_launch",
  "web_view",
];
const NEEDED = ["submit_review_report", "submit_diagnostics_report", "self_heal_request", "conversation_query", "bos_source_read", "file_read"];

test("the seeded Diagnostician's gate holds its report tools and none that write or delegate", async () => {
  const { cleanup } = useTestDataDir("diagnostician-gate-fresh");
  try {
    await agentStore().listSubAgents();
    const gate = await gateFor("conversation-reviewer");
    for (const id of DENIED) expect(gate.allow.has(id) || gate.deferred.has(id), `granted ${id}`).toBe(false);
    for (const id of NEEDED) expect(gate.allow.has(id), `missing ${id}`).toBe(true);
  } finally {
    await cleanup();
  }
});

test("an installed copy carrying the old grants loses them — once, and the rest of its list stays", async () => {
  const { dir, cleanup } = useTestDataDir("diagnostician-gate-installed");
  try {
    await agentStore().listSubAgents();
    // A long-lived install: the old grants, plus one the user added — and,
    // because the backfills rewrote it, a copy the seed will not refresh.
    const file = join(dir, "agents", "conversation-reviewer", "AGENT.md");
    const old = readFileSync(file, "utf8").replace(/^tools: \[(.*)\]$/m, (_m, ids: string) => `tools: [${ids}, ${DENIED.join(", ")}, fixture_user_tool]`);
    writeFileSync(file, old);
    // …written before this change, so the revocation has not run there yet.
    rmSync(join(dir, "agents", "conversation-reviewer", ".reviewer-write-tools-revoked"), { force: true });

    await agentStore().listSubAgents();
    const gate = await gateFor("conversation-reviewer");
    for (const id of DENIED) expect(gate.allow.has(id), `still granted ${id}`).toBe(false);
    for (const id of NEEDED) expect(gate.allow.has(id), `lost ${id}`).toBe(true);
    expect(gate.allow.has("fixture_user_tool"), "a tool the user added is not BOS's to take").toBe(true);

    // Once: a user who grants one back afterwards keeps it.
    writeFileSync(file, readFileSync(file, "utf8").replace(/^tools: \[(.*)\]$/m, (_m, ids: string) => `tools: [${ids}, memory_save]`));
    await agentStore().listSubAgents();
    expect((await gateFor("conversation-reviewer")).allow.has("memory_save")).toBe(true);
  } finally {
    await cleanup();
  }
});
